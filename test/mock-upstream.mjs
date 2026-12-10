/**
 * 聚盒 (juhe) — 可编程的假 LLM 上游。
 *
 * 一个零依赖的 HTTP 服务器，同时说 OpenAI 与 Anthropic 两种协议，
 * 支持 SSE 流式，并能按「模型名里包含的标记」注入真实世界故障。
 *
 * 既可以作为测试 fixture 被 import：
 *   import { startMock } from './mock-upstream.mjs';
 *   const handle = await startMock();
 *   // ... 用 handle.url 发请求，用 handle.requests 断言转发是否保真
 *   await handle.close();
 *
 * 也可以作为独立进程启动：
 *   node test/mock-upstream.mjs --port 9901
 *
 * 故障标记（写在 model 名里，对两种协议都生效）：
 *   boom       → HTTP 500 {error:{message:'mock boom'}}
 *   rate       → HTTP 429 + Retry-After: 1 {error:{message:'mock rate limited'}}
 *   badkey     → HTTP 401 {error:{message:'mock invalid api key'}}
 *   slow       → 延迟 2000ms 再响应
 *   hang       → 永不响应（客户端 abort 后清理）
 *   html       → HTTP 200 text/html `<html>502 Bad Gateway</html>`
 *   badjson    → HTTP 200 application/json `{"oops":`
 *   badstream  → stream:true 时先推 2 个 delta，然后直接断 socket
 *
 * @typedef {object} MockRequestRecord
 * @property {string} method
 * @property {string} path
 * @property {Record<string, string>} headers  小写 key
 * @property {unknown} body                     解析后的 JSON；解析失败存原始字符串；无 body 为 undefined
 * @property {number} at                        收到请求的时间戳 (Date.now())
 *
 * @typedef {object} MockHandle
 * @property {string} url
 * @property {number} port
 * @property {() => Promise<void>} close
 * @property {MockRequestRecord[]} requests
 */

import http from 'node:http';
import { pathToFileURL } from 'node:url';

const HOST = '127.0.0.1';

/** 固定的非零 usage，方便测试断言。 */
const INPUT_TOKENS = 17;
const OUTPUT_TOKENS = 9;

/** /v1/models 列出的模型；标记都覆盖到，方便 fixture 引用。 */
const MODELS = [
  'mock-echo',
  'mock-tool',
  'mock-boom',
  'mock-rate',
  'mock-badkey',
  'mock-slow',
  'mock-hang',
  'mock-html',
  'mock-badjson',
  'mock-badstream',
  'mock-echokey',
  'mock-groupdenied',
  'mock-uaonly',
  'mock-noendpoint',
  'mock-resp',
  'mock-badrequest',
  'mock-selffail',
];

/** 故障标记按「更具体的先匹配」排列。 */
const FAULTS = [
  'uaonly',
  'echokey',
  'groupdenied',
  'noendpoint',
  'badrequest',
  'badstream',
  'badjson',
  'badkey',
  'boom',
  'rate',
  'slow',
  'hang',
  'html',
];

/** 从一段文本里解析出故障标记。 */
function faultIn(text) {
  if (typeof text !== 'string') return undefined;
  for (const f of FAULTS) if (text.includes(f)) return f;
  return undefined;
}

/** 从模型名解析出故障标记。 */
function faultOf(model) {
  return faultIn(model);
}

/**
 * 故障标记也可以写在请求路径里 —— 这样连 GET /v1/models 这类
 * 「不带模型名」的探测请求也能被注入故障。
 */
function faultOfPath(url) {
  return faultIn(url || '');
}

/* ------------------------------------------------------------------ *
 * 基础工具
 * ------------------------------------------------------------------ */

function recordHeaders(req) {
  const out = {};
  for (const [k, v] of Object.entries(req.headers)) {
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : (v ?? '');
  }
  return out;
}

/** 读完整个请求体，返回 utf8 文本。 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

/** 解析 JSON；失败则原样返回字符串；空 body 返回 undefined。 */
function parseBody(raw) {
  if (raw === '') return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function sendJson(res, status, obj, extraHeaders) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, {
    'content-type': 'application/json',
    ...extraHeaders,
  });
  res.end(JSON.stringify(obj));
}

function sendError(res, status, message, extraHeaders) {
  sendJson(res, status, { error: { message } }, extraHeaders);
}

/**
 * 延迟 ms 毫秒；若客户端提前断开（req/res 任一 close）则立即返回。
 * 计时器在断开时清除，close() 时也能通过 force-close 触发的 close 事件清理。
 */
/**
 * 注册「客户端断开」监听。
 *
 * 注意：IncomingMessage 的 'close' 会在请求体读完时（complete=true）就触发，
 * 那并不代表中止；只有连接在请求完成前断掉才算。真正的「读完后 abort」
 * 由 ServerResponse 的 'close' 捕获。两处都监听以满足清理要求。
 */
function onDisconnect(req, res, cb) {
  const onReqClose = () => {
    if (!req.complete) cb();
  };
  const onResClose = () => cb();
  req.on('close', onReqClose);
  res.on('close', onResClose);
  return () => {
    req.off('close', onReqClose);
    res.off('close', onResClose);
  };
}

/**
 * 延迟 ms 毫秒；若客户端提前断开则立即返回。
 * 计时器在断开时清除，close() 时也能通过 force-close 触发的 close 事件清理。
 */
function sleep(ms, req, res) {
  return new Promise((resolve) => {
    // 注意：请求体读完后 req.destroyed 就为 true，不能用它判断中止。
    if (res.destroyed || res.writableEnded) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      off();
      resolve();
    };
    const timer = setTimeout(finish, ms);
    const off = onDisconnect(req, res, finish);
  });
}

/** 挂起直到客户端断开；不写任何响应。 */
function hang(req, res) {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      off();
      resolve();
    };
    const off = onDisconnect(req, res, finish);
  });
}

/* ------------------------------------------------------------------ *
 * 请求内容解析
 * ------------------------------------------------------------------ */

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    let out = '';
    for (const part of content) {
      if (typeof part === 'string') out += part;
      else if (part && typeof part.text === 'string') out += part.text;
    }
    return out;
  }
  return '';
}

/** 取最后一条 user 消息的纯文本。 */
function lastUserText(body) {
  const messages =
    body && typeof body === 'object' && Array.isArray(body.messages)
      ? body.messages
      : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') return textFromContent(m.content);
  }
  return '';
}

/** 从 Responses 形状的请求里取最后一条 user 文本。 */
function responsesInputText(body) {
  const input = body && typeof body === 'object' ? body.input : undefined;
  if (typeof input === 'string') return input;
  if (!Array.isArray(input)) return '';
  for (let i = input.length - 1; i >= 0; i -= 1) {
    const item = input[i];
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'message' && item.role === 'user') return textFromContent(item.content);
  }
  return '';
}

function echoText(body) {
  return `echo: ${lastUserText(body)}`;
}

/** 请求是否声明了工具调用，且模型名含 `tool`。 */
function wantsTool(body, model) {
  const hasTools =
    body && typeof body === 'object' && Array.isArray(body.tools) && body.tools.length > 0;
  return hasTools && typeof model === 'string' && model.includes('tool');
}

/** 取第一个工具名，缺省 mock_tool。 */
function firstToolName(body) {
  const tools =
    body && typeof body === 'object' && Array.isArray(body.tools) ? body.tools : [];
  const t = tools[0];
  if (!t || typeof t !== 'object') return 'mock_tool';
  if (typeof t.name === 'string') return t.name;
  const fn = t.function;
  if (fn && typeof fn === 'object' && typeof fn.name === 'string') return fn.name;
  return 'mock_tool';
}

/* ------------------------------------------------------------------ *
 * SSE 写出
 * ------------------------------------------------------------------ */

function writeSse(res, event, data, onFlush) {
  if (res.destroyed || res.writableEnded) return;
  const payload = typeof data === 'string' ? data : JSON.stringify(data);
  const text = `${event ? `event: ${event}\n` : ''}data: ${payload}\n\n`;
  if (onFlush) res.write(text, onFlush);
  else res.write(text);
}

function startSse(res) {
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
}

/* ------------------------------------------------------------------ *
 * OpenAI 协议
 * ------------------------------------------------------------------ */

function openaiResponse(model, body, tool) {
  const text = echoText(body);
  const message = {
    role: 'assistant',
    content: tool ? null : text,
  };
  if (tool) {
    message.tool_calls = [
      {
        id: 'call_mock',
        type: 'function',
        function: { name: firstToolName(body), arguments: '{"ok":true}' },
      },
    ];
  }
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message,
        finish_reason: tool ? 'tool_calls' : 'stop',
      },
    ],
    usage: {
      prompt_tokens: INPUT_TOKENS,
      completion_tokens: OUTPUT_TOKENS,
      total_tokens: INPUT_TOKENS + OUTPUT_TOKENS,
    },
  };
}

function openaiChunkBase(model) {
  return {
    id: 'chatcmpl-mock',
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model,
  };
}

function openaiStream(req, res, model, body, tool, badstream) {
  startSse(res);
  const base = openaiChunkBase(model);
  const text = echoText(body);

  if (tool) {
    const name = firstToolName(body);
    writeSse(res, undefined, {
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                index: 0,
                id: 'call_mock',
                type: 'function',
                function: { name, arguments: '' },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    });
    if (badstream) {
      writeSse(res, undefined, {
        ...base,
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [{ index: 0, function: { arguments: '{"ok":true}' } }],
            },
            finish_reason: null,
          },
        ],
      }, () => res.socket?.destroy());
      return;
    }
    writeSse(res, undefined, {
      ...base,
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [{ index: 0, function: { arguments: '{"ok":true}' } }],
          },
          finish_reason: null,
        },
      ],
    });
    writeSse(res, undefined, {
      ...base,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: {
        prompt_tokens: INPUT_TOKENS,
        completion_tokens: OUTPUT_TOKENS,
        total_tokens: INPUT_TOKENS + OUTPUT_TOKENS,
      },
    });
    writeSse(res, undefined, '[DONE]');
    res.end();
    return;
  }

  writeSse(res, undefined, {
    ...base,
    choices: [{ index: 0, delta: { role: 'assistant', content: 'echo: ' }, finish_reason: null }],
  });
  if (badstream) {
    writeSse(res, undefined, {
      ...base,
      choices: [{ index: 0, delta: { content: text.slice('echo: '.length) }, finish_reason: null }],
    }, () => res.socket?.destroy());
    return;
  }
  writeSse(res, undefined, {
    ...base,
    choices: [{ index: 0, delta: { content: text.slice('echo: '.length) }, finish_reason: null }],
  });
  writeSse(res, undefined, {
    ...base,
    choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    usage: {
      prompt_tokens: INPUT_TOKENS,
      completion_tokens: OUTPUT_TOKENS,
      total_tokens: INPUT_TOKENS + OUTPUT_TOKENS,
    },
  });
  writeSse(res, undefined, '[DONE]');
  res.end();
}

/* ------------------------------------------------------------------ *
 * Anthropic 协议
 * ------------------------------------------------------------------ */

function responsesResponse(model, body, tool) {
  const text = `echo: ${responsesInputText(body)}`;
  const output = tool
    ? [
        {
          type: 'function_call',
          call_id: 'call_mock',
          name: firstToolName(body),
          arguments: '{"ok":true}',
        },
      ]
    : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }];
  return {
    id: 'resp_mock',
    object: 'response',
    created_at: Math.floor(Date.now() / 1000),
    model,
    status: 'completed',
    output,
    usage: {
      input_tokens: INPUT_TOKENS,
      output_tokens: OUTPUT_TOKENS,
      total_tokens: INPUT_TOKENS + OUTPUT_TOKENS,
    },
  };
}

function responsesStream(req, res, model, body, tool, badstream) {
  startSse(res);
  const text = `echo: ${responsesInputText(body)}`;
  const send = (type, extra) =>
    writeSse(res, type, { type, sequence_number: 0, ...extra });

  send('response.created', {
    response: { id: 'resp_mock', model, status: 'in_progress' },
  });

  if (tool) {
    send('response.output_item.added', {
      output_index: 0,
      item: { type: 'function_call', call_id: 'call_mock', name: firstToolName(body), arguments: '' },
    });
    send('response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_0', delta: '{"ok":' });
    if (badstream) {
      writeSse(res, 'response.function_call_arguments.delta', {
        type: 'response.function_call_arguments.delta',
        output_index: 0,
        item_id: 'fc_0',
        delta: 'true}',
      }, () => res.socket?.destroy());
      return;
    }
    send('response.function_call_arguments.delta', { output_index: 0, item_id: 'fc_0', delta: 'true}' });
  } else {
    send('response.output_item.added', {
      output_index: 0,
      item: { type: 'message', role: 'assistant', content: [] },
    });
    send('response.output_text.delta', { output_index: 0, content_index: 0, delta: 'echo: ' });
    const rest = text.slice('echo: '.length);
    if (badstream) {
      writeSse(res, 'response.output_text.delta', {
        type: 'response.output_text.delta',
        output_index: 0,
        content_index: 0,
        delta: rest,
      }, () => res.socket?.destroy());
      return;
    }
    if (rest) {
      send('response.output_text.delta', { output_index: 0, content_index: 0, delta: rest });
    }
  }

  send('response.completed', {
    response: {
      id: 'resp_mock',
      model,
      status: 'completed',
      output: [],
      usage: {
        input_tokens: INPUT_TOKENS,
        output_tokens: OUTPUT_TOKENS,
        total_tokens: INPUT_TOKENS + OUTPUT_TOKENS,
      },
    },
  });
  res.end();
}

function anthropicResponse(model, body, tool) {
  const text = echoText(body);
  const content = [];
  if (tool) {
    content.push({
      type: 'tool_use',
      id: 'toolu_mock',
      name: firstToolName(body),
      input: { ok: true },
    });
  } else {
    content.push({ type: 'text', text });
  }
  return {
    id: 'msg_mock',
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: tool ? 'tool_use' : 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: INPUT_TOKENS,
      output_tokens: OUTPUT_TOKENS,
    },
  };
}

function anthropicStream(req, res, model, body, tool, badstream) {
  startSse(res);
  const text = echoText(body);

  writeSse(res, 'message_start', {
    type: 'message_start',
    message: {
      id: 'msg_mock',
      type: 'message',
      role: 'assistant',
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: INPUT_TOKENS, output_tokens: 0 },
    },
  });

  if (tool) {
    const name = firstToolName(body);
    writeSse(res, 'content_block_start', {
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 'toolu_mock', name, input: {} },
    });
    if (badstream) {
      writeSse(res, 'content_block_delta', {
        type: 'content_block_delta',
        index: 0,
        delta: { type: 'input_json_delta', partial_json: '{"ok":true}' },
      }, () => res.socket?.destroy());
      return;
    }
    writeSse(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'input_json_delta', partial_json: '{"ok":true}' },
    });
    writeSse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
    writeSse(res, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: 'tool_use', stop_sequence: null },
      usage: { output_tokens: OUTPUT_TOKENS },
    });
    writeSse(res, 'message_stop', { type: 'message_stop' });
    res.end();
    return;
  }

  writeSse(res, 'content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' },
  });
  writeSse(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: 'echo: ' },
  });
  if (badstream) {
    writeSse(res, 'content_block_delta', {
      type: 'content_block_delta',
      index: 0,
      delta: { type: 'text_delta', text: text.slice('echo: '.length) },
    }, () => res.socket?.destroy());
    return;
  }
  writeSse(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text: text.slice('echo: '.length) },
  });
  writeSse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  writeSse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: OUTPUT_TOKENS },
  });
  writeSse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

/* ------------------------------------------------------------------ *
 * 路由
 * ------------------------------------------------------------------ */

async function handle(req, res, requests) {
  const url = new URL(req.url ?? '/', `http://${HOST}`);
  const path = url.pathname;
  const method = (req.method ?? 'GET').toUpperCase();

  const raw = await readBody(req);
  requests.push({
    method,
    path,
    headers: recordHeaders(req),
    body: parseBody(raw),
    at: Date.now(),
  });

  // 故障标记优先从模型名取；没有模型名（GET /v1/models 探活、或标记写在
  // baseUrl 路径里）就退回看 URL。放在端点分发之前，所有端点都能吃到。
  const probeModel =
    (() => {
      const b = parseBody(raw);
      return b && typeof b === 'object' && typeof b.model === 'string' ? b.model : '';
    })();
  const fault = faultOf(probeModel) ?? faultOfPath(req.url);

  if (method === 'GET' && path === '/v1/models') {
    if (fault === 'echokey' || fault === 'badkey') {
      const got = req.headers['authorization'] || req.headers['x-api-key'] || '(none)';
      sendError(res, 401, `Incorrect API key provided: ${got}. You can find your key at ...`);
      return;
    }
    sendJson(res, 200, {
      object: 'list',
      data: MODELS.map((id) => ({ id, object: 'model' })),
    });
    return;
  }

  if (method !== 'POST') {
    sendError(res, 404, 'mock not found');
    return;
  }

  const body = parseBody(raw);
  const model =
    body && typeof body === 'object' && typeof body.model === 'string'
      ? body.model
      : '';
  const stream = body && typeof body === 'object' && body.stream === true;

  if (fault === 'badkey') {
    sendError(res, 401, 'mock invalid api key');
    return;
  }
  if (fault === 'rate') {
    sendError(res, 429, 'mock rate limited', { 'retry-after': '1' });
    return;
  }
  if (fault === 'uaonly') {
    // 复刻真实报文：按客户端指纹放行，只认特定 CLI 的 User-Agent
    const ua = String(req.headers['user-agent'] || '');
    if (!/claude-cli|codex|gemini-cli/i.test(ua)) {
      sendError(res, 404, 'This service only supports Codex CLI, Claude Code and Gemini CLI.');
      return;
    }
  }
  if (fault === 'groupdenied') {
    // 「本分组不支持模型 X」——本质是这个站供不了这个模型，属于路由问题而非请求问题
    sendError(
      res,
      400,
      `本分组不支持模型 ${model}，请更换分组或模型。This group does not support model ${model}; please switch group or model.`,
    );
    return;
  }
  if (fault === 'noendpoint') {
    // 「本站已停用 /v1/chat/completions，请改用 /v1/responses」——端点层面的路由问题
    sendError(
      res,
      400,
      '本站已停用 /v1/chat/completions 接口，请改用 /v1/responses（Responses API），例如 Codex CLI 或在客户端里把接口类型选为 Responses。',
    );
    return;
  }
  if (fault === 'selffail') {
    // 实测原文（xingchi，2026-12-10）：模型明明可用、同一请求稍后重试就成功，
    // 却偶发返回 400 {"error":{"message":"Upstream request failed"}}。
    // 文本里没有一个字指向请求本身 —— 原先它被当成「调用方的问题」直接回传，
    // 用户白丢一次请求，而另一个候选上游当时是好的。
    sendError(res, 400, 'Upstream request failed');
    return;
  }
  if (fault === 'badrequest') {
    // 400 = 调用方自己的问题，网关应当**原样回传**（不换站）——
    // 于是这条回显密钥的错误体会被转发给客户端，正是最需要脱敏的路径。
    const got = req.headers['authorization'] || req.headers['x-api-key'] || '(none)';
    sendError(res, 400, `Bad request. Your credential ${got} was rejected by the upstream.`);
    return;
  }
  if (fault === 'echokey') {
    // 真实世界里大量中转站/官方网关会这么干：把收到的密钥原样写进错误信息。
    // 用来验证网关不会把它转发给客户端、也不会写进日志。
    const got =
      req.headers['authorization'] ||
      req.headers['x-api-key'] ||
      '(none)';
    sendError(res, 401, `Incorrect API key provided: ${got}. You can find your key at ...`);
    return;
  }
  if (fault === 'boom') {
    sendError(res, 500, 'mock boom');
    return;
  }
  if (fault === 'html') {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<html>502 Bad Gateway</html>');
    return;
  }
  if (fault === 'badjson') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"oops":');
    return;
  }
  if (fault === 'slow') await sleep(2000, req, res);
  if (fault === 'hang') {
    await hang(req, res);
    return;
  }
  if (res.destroyed || res.writableEnded) return;

  if (path === '/v1/messages/count_tokens') {
    sendJson(res, 200, { input_tokens: INPUT_TOKENS });
    return;
  }

  const tool = wantsTool(body, model);

  if (path === '/v1/chat/completions') {
    if (stream) openaiStream(req, res, model, body, tool, fault === 'badstream');
    else sendJson(res, 200, openaiResponse(model, body, tool));
    return;
  }

  if (path === '/v1/responses') {
    if (stream) responsesStream(req, res, model, body, tool, fault === 'badstream');
    else sendJson(res, 200, responsesResponse(model, body, tool));
    return;
  }

  if (path === '/v1/messages') {
    if (stream) anthropicStream(req, res, model, body, tool, fault === 'badstream');
    else sendJson(res, 200, anthropicResponse(model, body, tool));
    return;
  }

  sendError(res, 404, 'mock not found');
}

/* ------------------------------------------------------------------ *
 * 生命周期
 * ------------------------------------------------------------------ */

/**
 * 启动假上游。
 *
 * @param {{ port?: number }} [opts]
 * @returns {Promise<MockHandle>}
 */
export async function startMock(opts = {}) {
  const requested = typeof opts.port === 'number' ? opts.port : 0;

  /** @type {MockRequestRecord[]} */
  const requests = [];
  const sockets = new Set();

  const server = http.createServer((req, res) => {
    handle(req, res, requests).catch(() => {
      if (!res.destroyed) res.destroy();
    });
  });

  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(requested, HOST);
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : requested;

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    // 断掉 keep-alive 与挂起/慢响应的连接，确保 close 不留下悬空句柄。
    server.closeAllConnections();
    await new Promise((resolve) => server.close(() => resolve()));
    for (const s of sockets) s.destroy();
    sockets.clear();
  };

  return { url: `http://${HOST}:${port}`, port, close, requests };
}

/* ------------------------------------------------------------------ *
 * CLI
 * ------------------------------------------------------------------ */

function parsePort(argv) {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') {
      const n = Number(argv[i + 1]);
      if (Number.isFinite(n)) return n;
    } else if (a.startsWith('--port=')) {
      const n = Number(a.slice('--port='.length));
      if (Number.isFinite(n)) return n;
    }
  }
  return undefined;
}

const isMain = import.meta.url === pathToFileURL(process.argv[1] ?? '').href;

if (isMain) {
  const port = parsePort(process.argv.slice(2));
  const handle = await startMock({ port: port ?? 9901 });
  console.log(`mock upstream listening on ${handle.url}`);
}
