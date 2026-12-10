<p align="center">
  <img src="./assets/icon.png" alt="聚盒" width="140" />
</p>

<h1 align="center">聚盒</h1>

<p align="center">
  多上游 LLM API 网关
</p>

<p align="center">
  <img alt="Node" src="https://img.shields.io/badge/Node-%E2%89%A522.18-3c873a?style=flat-square" />
  <img alt="Dependencies" src="https://img.shields.io/badge/dependencies-0-blue?style=flat-square" />
  <img alt="Build step" src="https://img.shields.io/badge/build-none-blueviolet?style=flat-square" />
  <img alt="API" src="https://img.shields.io/badge/API-OpenAI%20%7C%20Anthropic-555?style=flat-square" />
</p>

<p align="center">
  命令 <code>juhe</code> · 配置 <code>~/.juhe/config.json</code>
</p>

## 概览

把中转站与官方 API 汇成一个池子：统一模型别名、跨站分摊配额、自动故障转移；
对外只暴露一个端口，同时提供 OpenAI 与 Anthropic 两套 API。

| 能力 | 说明 |
| --- | --- |
| 上游聚合 | 中转站、官方 API、自建服务填进一个池子，`weight` 加权分摊，`!` 前缀标记纯兜底 |
| 模型别名 | 客户端只认别名，网关翻译成任意上游的真实模型名：`sonnet → relay-a:claude-sonnet-4` |
| 故障转移 | 只对「换个上游可能就好」的错误换站，且严格限定在首字节发给客户端之前 |
| 同端口双协议 | `/v1/messages` 与 `/v1/chat/completions` 路径不冲突，一个进程全包 |
| 三种上游协议 | `openai`（chat/completions）· `anthropic`（messages）· `responses`（Responses API） |
| 配置 | 命令行与 Web 面板共用同一份 `config.json`，改动热重载生效，不需要重启 |
| 部署 | 零依赖零构建，一条命令起服务：`juhe serve` |
| 默认监听 | `0.0.0.0:28080` 开箱即局域网可达，出厂自带鉴权 |

---

## 30 秒上手

```bash
cd juhe

# 0) 装上命令（可选，之后直接敲 juhe）
npm link        # 或者把下面所有 `node bin/juhe.mjs` 换成 `node /path/to/juhe/bin/juhe.mjs`

# 1) 初始化：默认监听 0.0.0.0:28080，
#    因为要对外，会自动发一把网关密钥并开启鉴权（不想要就 juhe init --open）
node bin/juhe.mjs init

# 2) 加两个上游：一个中转站，一个官方
node bin/juhe.mjs provider add relay-a --type openai \
    --base https://relay-a.example.com/v1 --key '${RELAY_A_KEY}' --rpm 600
node bin/juhe.mjs provider add official --type anthropic \
    --base https://api.anthropic.com --key '${ANTHROPIC_API_KEY}'

# 3) 给模型起统一别名（客户端只认这个名字）
#    @3 = 权重 3（参与加权分摊）；! 前缀 = 纯兜底，只在前面全挂时才用
node bin/juhe.mjs route set sonnet \
    'relay-a:claude-sonnet-4-20250514@3,relay-b:claude-3-7-sonnet@1,!official:claude-sonnet-4-5'

# 4) 探活确认
node bin/juhe.mjs doctor

# 5) 起服务（会把本机和局域网两种地址都打出来）
node bin/juhe.mjs serve
```

`serve` 会打印本机与局域网两种地址，直接复制：

```
  端点
    本机     http://127.0.0.1:28080
    局域网   http://10.0.0.4:28080

  Claude Code（手机 / 另一台电脑）:
    export ANTHROPIC_BASE_URL=http://10.0.0.4:28080
    export ANTHROPIC_AUTH_TOKEN=juhe_H...h1Jm
```

接到客户端：

```bash
# Claude Code / Anthropic SDK（本机）
export ANTHROPIC_BASE_URL=http://127.0.0.1:28080
export ANTHROPIC_AUTH_TOKEN=juhe_xxx
claude

# 手机 / 另一台电脑：换成服务印出来的局域网地址
export ANTHROPIC_BASE_URL=http://10.0.0.4:28080

# OpenAI SDK / Cline / Cherry Studio / 任何 OpenAI 兼容客户端
export OPENAI_BASE_URL=http://127.0.0.1:28080/v1
export OPENAI_API_KEY=juhe_xxx
```

只想本机自用（不对局域网开放）：

```bash
node bin/juhe.mjs init --force --host 127.0.0.1   # 回环地址不生成密钥，本机用不上
node bin/juhe.mjs serve --host 127.0.0.1
```

### 排查客户端报 404

客户端报 `404 未知端点 /xxx` 时，先看日志 —— **未知端点现在也会记录**：

```bash
juhe logs -v          # 面板「日志」tab 同源
```

会记下原始路径、来源 IP、客户端 key。最常见的两种原因：

1. **base URL 写到根、客户端拼 `/chat/completions`** —— 现在会自动归一，不再报错。
2. **服务没重启** —— Node 不热重载 JS 模块。改了配置不用重启（热重载），
   但**升级 juhe 之后必须 `pm2 restart juhe`**，否则跑的还是旧代码。

```bash
pm2 restart juhe && curl -s localhost:28080/health
```

### 故障转移的判错方向

原则：**只对「换个上游可能就好」的错误转移**。说不清的按可转移处理 —— 该换没换，
用户拿不到结果；不该换换了，只多花一次往返。代价不对称，所以宁可放宽。

| 上游返回 | 行为 |
| --- | --- |
| 401 / 402 / 403 / 409 / 423 / 425 / 429 / 5xx / 超时 | 换站 |
| 4xx 且文本说「这个站供不了」（不在分组、端点已停用、无可用渠道…） | 换站 |
| 4xx 且文本说「站自己挂了」（`Upstream request failed`、`系统繁忙`、`请稍后重试`…） | 换站 |
| 4xx 且文本指向请求本身（`messages` 缺失、`temperature` 越界…） | **不换站**，原样回传上游诊断 |

最后一条是有意保留的：请求写错了，换到哪儿都一样坏，立刻回传更快也更可诊断。
而且这类 4xx 会让熔断器记 `recordSuccess()` —— 上游没坏，不该惩罚它的健康度。

### 路径自适应

客户端写 base URL 的方式千奇百怪，网关自己认。以下写法全部等价，都能落到同一个端点：

```
base = http://host:28080            → /chat/completions        没有 /v1
base = http://host:28080/v1         → /v1/chat/completions     正常
base = http://host:28080/v1/        → /v1/v1/chat/completions  多一层
base = http://host:28080/openai/v1  → /openai/v1/chat/...      带自定义前缀
base = http://host:28080/anthropic  → /anthropic/v1/messages
```

匹配按**路径段尾对齐**，不是字符串后缀 —— 后者有天然歧义（`/chat/completions` 也是
`/completions` 的后缀，会让 `/v1/chat/completions` 被误判成 `/v1/completions`）。

只对已知端点做映射，不做全局猜前缀：`/chat/completion` 这类拼错的必须继续报 404，
否则会掩盖用户自己的错误。

### 端口只能从命令行改

面板的「设置」里**没有端口** —— 改端口会让当前这个页面自己失联，
而它本来就是部署期的事，不属于运行期配置。改法只有两种：

```bash
juhe serve --port 3000            # 临时
# 或改 ~/.juhe/config.json 的 port 后重启
```

监听地址（0.0.0.0 / 127.0.0.1）可以在面板里改，它会当场重绑，不必重启。

### 关于端口 28080

“8080 前面加个 2”。刻意选在 Linux 临时端口段（`32768-60999`）之下，避免与系统随机分配的
外连源端口撞车导致偶发 `EADDRINUSE`。优先级：**命令行 > 环境变量 > 配置文件**。

```bash
node bin/juhe.mjs serve --host 0.0.0.0 --port 3000
JUHE_HOST=127.0.0.1 JUHE_PORT=12345 node bin/juhe.mjs serve
```

---

## Web 面板

```bash
juhe serve
# 面板：http://127.0.0.1:28080/     （手机 / 别的电脑用服务打印的局域网地址）
```

一条命令起服务，面板挂在同一端口的根路径。上游、别名路由、网关密钥、监听设置都能在页面上改；
命令行走的是同一份 `config.json`，谁改都立即生效 —— 没有两套真相。

**可以先起服务再配置**：0 个上游也能启动，打开面板在「上游」页签里加即可。

- 五个页签（上游 / 路由 / 密钥 / 日志 / 统计）+ 设置弹窗
- 上游可逐行启停 / 编辑 / 复制 / 删除，不用进编辑器
- 新建上游填完 Base URL 点「拉取该站模型」，直接勾选该站支持的模型（拉不到也能手工敲）
- 路由页有一键聚合：同名模型散在多个中转时，点一下就把它们全部挂成一个别名
- 日志页把每个请求的候选链摊开：谁被跳过、谁拒了、为什么 —— 排查「这个模型为什么出不来」全靠它
- 路由页的「路由」列平时只显示策略；只有**一个能用的候选都没有**时才标「全部不可用」
- 路由卡片上有「测试」：对每个候选各发一次最小的真实请求，逐一回报「这个站能不能出这个模型」
- 上游密钥永不回传：只显示脱敏串（`${ENV}` 占位符原样显示，它本来就不是秘密）。
  「复制」因此不带密钥并提示重填；编辑时留空 = 保持原值，清除有单独勾选框

**登录用账号密码**，不是网关密钥 —— 两者是两套凭据：网关密钥给客户端调 API，
账号密码只管面板。初始账号 `admin`，初始密码就是 `juhe init` 打印的那把密钥
（所以不用记两个）。进面板后可在「设置 → 修改账号与密码」里改。

密码只存 scrypt 派生值 + 随机盐，配置文件和备份里都没有可用明文。
改账号/密码必须填当前密码 —— 面板可能停在别人的浏览器上。

**「统计」页签**回答两个问题：哪些模型被调得最多、哪些机器在打这个网关。
模型维度给调用/成功/失败/token；来源 IP 维度给请求数、用过哪个 key、调过哪些模型、最近活跃时间。
来源 IP 会读 `X-Forwarded-For` 第一跳，反代后面也能正确区分，
并把 `::ffff:127.0.0.1` 归一成 IPv4，避免同一台机器记成两条。

面板是单文件（`src/web/ui.html`），纯 vanilla JS + 内联 CSS，零外部资源，断网可用。
外壳 HTML 不鉴权（浏览器要先打开页面才能输入密钥），数据接口 `/api/*` 与网关共用同一套鉴权。

> `auth='none'` 时管理 API 对同网段完全开放。默认监听 `0.0.0.0`，因此 `juhe init`
> 会自动签发一把网关密钥并把 `auth` 设为 `key`。

---

## 三条决定架构的原则

整个实现围绕这三条，它们也是判断「改动是否正确」的标准。

### 1. 响应体永不重新序列化

当**入口协议 == 上游协议**时走字节透传：请求只重写 `body.model` 和鉴权头，响应逐字节 pipe。
只有协议不同才转换。

这消掉了自建网关最大的 bug 来源 —— 流式转换。Claude Code 的 `thinking` / `tool_use` /
`cache_control` / `anthropic-beta` 全部原样透传给 Anthropic 上游，不经过任何中间表示。

### 2. failover 只在「首字节发给客户端之前」

候选切换严格限定在连接失败或非 2xx 响应头阶段。一旦开始吐字就绝不重试，
否则客户端会收到重复错乱的内容。

推论：非流式请求会**先把整个响应体读进内存**再决定是否切换 —— 这样连传输中途断流
也能换站；流式请求则在确认拿到 `text/event-stream` 头的那一刻提交，之后只收尾不换站。

### 3. 观测不改流

usage 计量挂在 `tapSse` 旁路上（字节原样透传 + 旁路解析事件）。
计量失败、上游返回垃圾分片，都不会影响主通道。

---

## 核心概念：别名路由

客户端只配置一个 URL 和一个模型名，网关负责翻译成任意上游的真实模型名并做故障转移。

```
sonnet → [ relay-a:claude-sonnet-4-20250514   weight 3 ]   ← 主池，加权随机分摊
         [ relay-b:claude-3-7-sonnet-latest   weight 1 ]
         [ official:claude-sonnet-4-5        兜底 ]        ← 永不主动选中
```

| 写法 | 含义 |
| --- | --- |
| `prov:model` | 普通候选 |
| `prov:model@3` | 权重 3，权重越大越常被选中 |
| `!prov:model` | 纯兜底：永不主动选中，只在其它候选全挂后按顺序尝试 |
| `--priority` | 严格按声明顺序（默认是加权随机，天然分摊配额） |

解析顺序：**别名 → `providerId:model` 显式指定 → provider 的 `--models` 声明**。
都不中就 404，并在错误信息里列出所有可用别名。

---

## 上游协议

上游按协议声明 `type`，网关负责与客户端协议对接。三种都支持：

| `type` | 协议（官方名） | 端点 | 用在哪 |
| --- | --- | --- | --- |
| `openai` | Chat Completions API | `/v1/chat/completions` | 绝大多数中转站、OpenAI 兼容服务 |
| `anthropic` | Messages API | `/v1/messages` | Claude 官方与 Anthropic 兼容中转 |
| `responses` | Responses API | `/v1/responses` | 已停用 chat/completions、只留 Responses 的站 |

```bash
# 只认 Responses 的站
juhe provider add resp-b --type responses --base https://relay.example.com --key '${KEY_B}'
```

Responses 与 chat 不是小改，转换器处理三处根本差异：请求体（`input` 条目 + 顶层 `instructions`
vs `messages`）、工具定义（扁平 vs 嵌套 `function`）、流式事件（语义事件 vs delta 分片）。
客户端说 anthropic 时会走两跳（anthropic → chat → responses），复用已有并测过的转换器。

**同一台站上，不同模型可能走不同接口**（分组/渠道差异）—— 用 `modelEndpoints` 按模型覆盖，
不写就沿用 `type`：

```bash
juhe provider add xingchi --type openai --base https://api.xingchiapi.com/v1 \
  --key '${XINGCHI_KEY}' --model-endpoints 'gpt-6-astra=responses'
```

面板里就是模型列表每行右侧的下拉（`/v1/chat/completions` / `/v1/responses` / `/v1/messages`），
`默认` 表示沿用站级 `type`。键用 `'*'` 可覆盖该站全部模型。

> 少数中转站把 Responses 挂在别的路径上，用 `responsesPath` 覆盖，默认 `/v1/responses`。
>
> 顺带一提：`/v1/models` 探活（`juhe doctor`）对只认 Responses 的站可能不准 ——
> 那个站可能压根没有 `/v1/models`。判断「能不能用」请以路由的**测试**为准。

---

## 模型收口

网关对外只暴露一份模型清单（`GET /v1/models`），客户端的模型下拉直接读它。

- **按 id 去重** —— 同一个模型挂在多个中转上只列一条，并把全部来源塞进 `owned_by`
  （`"owned_by": "relay-a,relay-b,official"`）。客户端一眼看出这个模型背后有几个站撑着。
- **不可用的不列** —— 别名背后的候选全被停用/删除时，它就从清单里消失。
  列出来只会让用户在客户端里选到一个必然失败的模型。判定口径与路由解析一致。
  （熔断是临时状态，不据此摘除 —— 否则模型会忽隐忽现，更难排查。）
- **别名优先** —— 别名与上游声明的模型同名时只列一条别名的形态，因为请求会走别名。
- **每个 key 可限定模型** —— 密钥的 `allow` 支持 `*` 通配；不在名单里的模型直接 403。
  改白名单走 `PATCH /api/keys/:name`，**密钥值本身不变** —— 轮换权限不该让已经在用的客户端全部断掉。

一条典型的收口路径：三个中转都提供 `claude-sonnet-4` → 面板「路由」页点一下**建别名**，
把三个站全挂上（可改名、可调权重、可标兜底）→ 客户端填网关地址与 key，
模型下拉里就出现 `sonnet`，背后自动分摊与故障转移。

---

## 命令参考

```
juhe init [--host H] [--port P] [--force] [--open]

juhe provider add <id> --type openai|anthropic|responses --base <url> [--key K]
                    # 对应 Chat Completions / Messages / Responses 三种 API 协议
                    [--responses-path /v1/responses]
                    [--models m1,m2] [--rpm N] [--concurrency N]
                    [--header 'Name: Value']... [--auth-style bearer|x-api-key|none]
                    [--version 2023-06-01] [--no-stream-usage] [--note 备注]
juhe provider ls | rm <id> | enable <id> | disable <id>

juhe route set <别名> <p1:m1[,p2:m2@权重][,!p3:m3]> [--priority|--balance]
juhe route ls | rm <别名>

juhe key new <名字> [--allow '别名1,gpt-*']   # 支持 * 通配
juhe key ls | rm <名字>

juhe serve [--host 0.0.0.0] [--port 28080] [--quiet]   # 两者也可用 JUHE_HOST / JUHE_PORT
                                                       # 端口只在命令行/配置文件里改，面板不允许改
                                                       # 起服务后根路径就是 Web 面板
juhe doctor [id...]        # 全池 /v1/models 探活 + 延迟排名 + 路由可用性
juhe models                # 客户端可见的模型名
juhe stats [--days 7]      # 按上游 / 按别名的请求量、成功率、token
juhe logs [-n 50] [-f]     # 请求日志（jsonl）

juhe check                 # 校验配置
juhe config path|show
```

### 端点

| 路径 | 说明 |
| --- | --- |
| `POST /v1/messages` | Anthropic 协议（Claude Code、Anthropic SDK） |
| `POST /v1/messages/count_tokens` | 转发；若候选全是 OpenAI 协议则本地估算 |
| `POST /v1/chat/completions` `/v1/completions` `/v1/embeddings` `/v1/responses` | OpenAI 协议 |
| `GET /v1/models` | 按入口协议返回可选的模型清单（已去重，见「模型收口」）|
| `GET /` `/ui` `/panel` | Web 管理面板（外壳不鉴权，数据接口走 `/api/*` 鉴权） |
| `GET/POST/PATCH/DELETE /api/*` | 面板用的管理 API（含 `PATCH /api/keys/:name` 改白名单），与网关同一套鉴权 |
| `GET /health` | 无需鉴权，只返回计数（供监控用） |
| `GET /stats` | 需要鉴权 —— 会带出按上游聚合的用量与 `lastError` |
| `OPTIONS *` | CORS 预检 |

流式响应空闲超过 15s 会自动发 SSE 注释行保活（`:` 开头，所有解析器都会忽略），
空闲超过 180s 判定上游已死并收尾。

---

## 密钥安全

上游 401/400 的响应体经常把收到的密钥原样回显（`Incorrect API key provided: sk-…`），
而这段文本会被转发给客户端、写进日志、进到统计里。所以**所有可能离开进程的文本都要先脱敏**，
收口在日志写入点这一处：

- 回给客户端的错误体（含原样透传的 4xx）
- 落盘的 `jsonl` 日志与内存统计里的 `lastError`
- `/stats` 与面板 `/api/state`
- `juhe doctor` 的输出

脱敏分两层：**精确层**把我们知道的密钥（上游 `apiKey`、网关 key、凭据类请求头）按字面替换，
**形状层**兜住 `sk-…`、`Bearer …` 这类我们不认识的密钥。刻意不按「长随机串」模糊匹配 ——
那会误伤模型名与请求 id，把日志变得没用。

其余措施：

- 上游密钥**永不回传**：面板只给脱敏串，`${ENV}` 占位符原样给（它本来就不是秘密）
- 配置里写 `${ENV_NAME}` 占位符，落盘时保留占位符 → 配置文件可以安全入库
- `config.json` 权限 `600`；`.gitignore` 已屏蔽 `.juhe/`、`/config.json`、`.env*`、`*.pem`、`*.jsonl`
- `/health` 不鉴权但只返回计数；`/stats` 与 `/api/*` 同权限

---

## 故障转移规则

**只对「换个上游可能就好」的错误换站。**

| 上游表现 | 处理 |
| --- | --- |
| 429 / 401 / 403 / 402 / 404 / 408 / 409 / 423 / 425 / 5xx | **换站** |
| 连接失败（DNS / 拒绝 / 重置 / TLS） / 超时 | **换站** |
| HTTP 200 但 `content-type: text/html` | **换站** —— 中转站崩了或欠费，返回的是网关错误页 |
| HTTP 200 但体是坏 JSON | **换站** |
| HTTP 200 但体内是 `{error: ...}` | **换站** —— 部分中转站用 200 包错误 |
| HTTP 200 且收到了 SSE 头 | 提交，不再换站 |
| 400 / 413 / 422 等调用方错误 | **不换站**，原样回传 —— 换站也一样坏，直接回传更快更好诊断 |
| 4xx 但体内有「这个站供不了」的证据 | **换站** —— 见下表 |

**400 不换站的大原则有个例外**：报文里出现「这个站供不了你要的东西」的证据时，它本质上是
路由问题而不是请求问题，必须换站。判错方向的代价不对称 —— 该换没换 = 用户拿不到结果；
不该换却换了 = 多花一次往返。所以信号宁可放宽：

| 报文里的信号 | 例子 | 处理 |
| --- | --- | --- |
| 分组/渠道不支持某模型 | `本分组不支持模型 gpt-6-luna，请更换分组或模型` / `This group does not support model …` | 换站 |
| 提示更换分组/渠道 | `请更换分组` / `switch group` | 换站 |
| 端点已停用 / 要求换端点 | `本站已停用 /v1/chat/completions 接口，请改用 /v1/responses` | 换站 |
| 渠道不可用 | `无可用渠道` / `No available channel` | 换站 |
| 结构化错误码 | `model_not_found` / `unsupported_model` | 换站 |
| 按客户端指纹放行 | `This service only supports Codex CLI, Claude Code and Gemini CLI` | 换站，并提示给该上游设 `User-Agent` |
| 纯粹的请求错误 | `messages: field required` / `invalid temperature` | **不换站**，原样回传 |

**关于「只放行特定客户端」的站**：这条报文有两种完全不同的原因，别只想到 UA：

| 原因 | 现象 | 怎么办 |
| --- | --- | --- |
| **端点不对** | 这类客户端（Codex / Claude Code / Gemini CLI）都不走 `/v1/chat/completions` | 把该模型的接口换成 `/v1/responses` 或 `/v1/messages`（`modelEndpoints`） |
| **客户端指纹** | 站方按 `User-Agent` 判客户端 | 在该上游的 `User-Agent` 字段写一个它认的值 |

实测里 `openminds` 是第一种（换到 `/v1/responses` 后立刻 200），`xingchi` 是第二种。
网关默认透传客户端的 `User-Agent`，所以用 Claude Code 直连时它能自然通过；面板的「测试」没有
客户端 UA，才会被挡。**显式配置永远赢过透传值** —— 这一条之前是反的（配置被覆盖），已修。

另有**熔断**：单个上游连续失败达阈值（默认 3）即打开，冷却 30s 后放行一个探针，
探针成功则关闭。一次成功即重置计数 —— 健康的站不会因为偶发故障被踢出。

---

## 排查

「某个模型出不来」先看**每个候选各自怎么失败的**，别只盯最后那个 502：

```bash
juhe logs -v          # 摊开每个候选的失败原因
juhe logs -e          # 只看失败的
juhe logs -f          # 持续跟踪
juhe doctor           # 全池探活：哪些站连得上、延迟、模型列表
juhe models           # 客户端实际能选到的模型名（已去重）
```

面板的「日志」页签是同一份数据，点「⇄ n ▾」展开候选链。

想知道**某个模型在某个站上到底能不能用**，有两个入口：

**上游页** 每行的「测试」——从**该站已有的模型**里下拉选一个（选项 = 该站声明的模型
∪ 路由实际指向它的模型），发一次最小的真实请求。**不需要先建路由**，这是判断
「这个站到底行不行」最快的办法。下拉里没有想要的，点「拉取该站模型」直接从上游补一份进来。
弹窗刻意不自动关闭，换个模型或换个流式开关可以接着再试：

```
测试站点 yrx
  模型 [mock-resp ▾]  [拉取该站模型]   ☐ 用流式方式测
  [开始测试]
  ✔ yrx/mock-resp 200 4ms echo: ping
```

**路由页** 卡片的「测试」——按候选顺序逐个实测，回答「这条路由现在靠谁撑着」：

```
2/3 个候选可用
  ✔ chat-a/mock-echo        200  4ms   echo: ping
  ✔ resp-b/mock-resp        200  2ms   echo: ping
  ✖ denied-c/mock-groupdenied 400 2ms  本分组不支持模型 mock-groupdenied，请更换分组或模型。
```

对应的接口是 `POST /api/test`，body 传 `{provider, model}` 测单个，传 `{alias}` 测整条路由；
加 `stream: true` 则用流式方式测（很多站的流式和非流式是两套实现，会一条通一条不通）。
实测结果会以 `path=/api/test` 记进日志，所以它花了多少钱看得见。

502 的响应体本身也会逐个列出候选与原因，例如：

```
'sol' 的 2 个候选全部失败：
  • relay-a/mock-groupdenied (HTTP 400): 这个站供不了：分组不支持: 本分组不支持模型 …
  • relay-b/mock-noendpoint (HTTP 400): 这个站供不了：Responses API: 本站已停用 /v1/chat/completions …

提示：有上游要求改用 Responses API（/v1/responses）。聚盒目前只转换 /v1/chat/completions，
暂不支持该端点 —— 需要的话请给该模型再挂一个支持 chat/completions 的上游。
```

---

## 配置

`$JUHE_HOME/config.json`，默认 `~/.juhe/config.json`。

密钥写 `${ENV_NAME}` 占位符，读取时展开、落盘时保留占位符 —— 配置文件可以安全入库。

```jsonc
{
  "host": "0.0.0.0",                    // 默认全部网卡；只想本机用就改 127.0.0.1
  "port": 28080,                        // 8080 前面加个 2
  "auth": "key",                       // none | key
  "keys": [{ "key": "juhe_xxx", "name": "claude-code", "allow": ["sonnet", "gpt-*"] }],
  "providers": [
    {
      "id": "relay-a",
      "type": "openai",                // 上游协议标识：openai | anthropic | responses
                                       //   openai    = Chat Completions API
                                       //   anthropic = Messages API
                                       //   responses = Responses API
      "baseUrl": "https://relay-a.example.com/v1",
      "apiKey": "${RELAY_A_KEY}",
      "headers": { "X-Channel": "vip" },
      "userAgent": "claude-cli/2.1.0", // 可选：强制 UA（有些站按客户端放行）
      "modelEndpoints": {              // 可选：按模型覆盖接口，默认沿用 type
        "gpt-6-astra": "responses"
      },
      "rpm": 600,                      // 每分钟请求上限（令牌桶）
      "concurrency": 8,                // 并发上限（信号量）
      "streamUsage": true,             // 流式时带上 stream_options.include_usage
      "models": ["claude-sonnet-4"]    // 可选：用于 /v1/models 与兜底解析
    }
  ],
  "routes": [
    {
      "alias": "sonnet",
      "strategy": "balance",           // balance | priority
      "targets": [
        { "provider": "relay-a", "model": "claude-sonnet-4-20250514", "weight": 3 },
        { "provider": "official", "model": "claude-sonnet-4-5", "fallbackOnly": true }
      ]
    }
  ],
  "defaults": {
    "timeoutMs": 600000,
    "concurrency": 8,
    "breakerThreshold": 3,
    "breakerCooldownMs": 30000
  }
}
```

`baseUrl` 写不写 `/v1` 都对 —— 拼接时会自动去重路径重叠段。

每次写配置都会把**上一版**留成 `config.json.bak`（权限同样 600）。手写坏、或设错
`JUHE_HOME` 导致写到别的文件时，至少能回退一步。所有写命令也会打印实际写入的路径。

### 热重载

`serve` 期间改动 `config.json` 会**自动生效**（监视 `JUHE_HOME` 目录，250ms 防抖，
校验不通过则保留旧配置并打印原因），不用重启。编辑器和 Claude Code 都连着的时候很有用。

例外：`concurrency` 与 `rpm` 缓存在限流器里，改这两项需要重启。

---

## 项目结构

```
bin/juhe.mjs                  入口
src/
  types.ts                    冻结接口层：配置 / Adapter 契约 / 统一类型
  sse.ts                      冻结接口层：SSE 解析 / 生成 / 旁路观测
  config.ts                   配置读写、环境变量展开、URL 拼接、校验
  cli.ts                      子命令
  server.ts                   HTTP 网关：鉴权、路由、故障转移、转发、保活
  router.ts                   别名解析 + 加权选择 + 故障转移 + 上游错误分类
  adapters/
    index.ts                  按入口路径选 adapter
    anthropic.ts              入口 anthropic 协议
    openai.ts                 入口 openai 协议
    shared.ts                 请求头组装、错误体构造、SSE 合成兜底
  convert/
    anthropic-openai.ts       双向协议转换（含流式事件序列与 tool_calls 增量聚合）
  limit.ts                    信号量 / 令牌桶 / 熔断器
  meter.ts                    usage 与错误的旁路提取
  log.ts                      jsonl 日志与统计
  probe.ts                    上游探活（CLI doctor 与面板共用）
  redact.ts                   密钥脱敏（所有出口的收口）
  web.ts                      Web 管理 API /api/* + 面板外壳 + 图标
  web/ui.html                 单文件面板（纯 vanilla JS，零外部资源）
  web/favicon.png             图标（32px / 192px，由网关自己提供）
test/
  config.test.ts              配置层
  convert.test.ts             协议转换
  mock-upstream.mjs           假上游（双协议 + 故障注入）
  mock-upstream.test.ts       假上游自测
  e2e.test.ts                 端到端：双协议双向 + 故障转移 + 熔断 + 鉴权
  admin.test.ts               Web 管理 API：CRUD / 密钥脱敏 / 校验不脏盘 / 改完立刻生效
  redact.test.ts              密钥泄露防线：上游回显密钥时的四个出口逐一堵死
assets/icon.png               项目图标（512px）
assets/social-preview.png     仓库 Social preview（1280x640）
```

Adapter 的选择依据是**入口路径**（它负责产出入口协议的输出），
内部再按 `provider.type` 决定是否转换 —— 所以同协议时 `wrap()` 直接返回原响应，
天然拿到字节透传。

---

## 测试

```bash
node --test test/*.test.ts
```

`test/admin.test.ts` 覆盖面板后端，其中有一条回归用例专门盯住「协议只认路径、不认请求头」——
用 `x-api-key` 认证的 OpenAI 客户端曾经被误判成 Anthropic 入口。

`test/redact.test.ts` 用 mock 上游主动回显密钥，逐一验证四个出口都堵住了。

不需要网络：`test/mock-upstream.mjs` 会起一个双协议假上游，并支持按模型名注入故障 ——
`mock-boom`（500）、`mock-rate`（429 + Retry-After）、`mock-badkey`（401）、
`mock-slow`（延迟 2s）、`mock-hang`（永不响应）、`mock-html`（200 + HTML 错误页）、
`mock-badjson`（200 + 截断 JSON）、`mock-badstream`（流式中途断连）。

---

## 已知取舍

- **不把 `reasoning_content` 映射成 Anthropic 的 `thinking` 块。**
  真实 thinking 块必须带 `signature` 字段，缺签名会让 Anthropic SDK 的流式累加器
  构造出非法对象。宁可丢掉推理内容，也不要把客户端弄崩。要 DeepSeek 推理内容请直接打
  OpenAI 端点。
- **流式响应里 `message_start.usage.input_tokens` 为 0**（`message_delta` 里是准确值）。
  OpenAI 上游要到流末尾才知道 prompt tokens，除非缓冲整个流，否则无法提前给出。
- **熔断按上游，不按模型。** 单站某个模型下架时会每次多付一次往返（仍能自动转移），
  但不会因为一个模型坏掉就把整个站踢出。
- **`count_tokens` 对 OpenAI 上游是本地估算**（约 3.2 字符/token），不是精确值。
- 模型名不支持含 `@`（`@` 保留给权重）。

## 路线

- **P1**：按模型的熔断、TPM 限速、成本统计（单价表）、`/v1/models` 上游聚合、
  请求级 `x-juhe-provider` 强制指定、失败请求重放
- **P2**：Gemini 适配器、Responses API 透传、Web 管理面板、粘性会话
