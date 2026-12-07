/**
 * 聚盒 (juhe) — 并发闸门 / 限速 / 熔断。
 *
 * 「一个端口共用」意味着多个客户端共享同一批上游配额，
 * 所以限流必须做在**上游维度**，而不是连接维度。
 */

interface Waiter {
  grant: () => void;
  abort: (e: Error) => void;
  signal?: AbortSignal;
  onAbort?: () => void;
}

/** 计数信号量。超限时排队而不是拒绝，排队可被 AbortSignal 打断。 */
export class Semaphore {
  #limit: number;
  #inFlight = 0;
  #waiters: Waiter[] = [];

  constructor(limit: number) {
    this.#limit = Math.max(1, Math.floor(limit));
  }

  get inFlight(): number {
    return this.#inFlight;
  }

  get pending(): number {
    return this.#waiters.length;
  }

  get limit(): number {
    return this.#limit;
  }

  /** 取得一个名额，返回释放函数（幂等）。 */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new Error('aborted');
    if (this.#inFlight < this.#limit) {
      this.#inFlight += 1;
      return this.#makeRelease();
    }
    return new Promise<() => void>((resolve, reject) => {
      const waiter: Waiter = {
        grant: () => {
          this.#inFlight += 1;
          resolve(this.#makeRelease());
        },
        abort: (e: Error) => reject(e),
        signal,
      };
      if (signal) {
        waiter.onAbort = () => {
          const i = this.#waiters.indexOf(waiter);
          if (i >= 0) this.#waiters.splice(i, 1);
          reject(new Error('aborted'));
        };
        signal.addEventListener('abort', waiter.onAbort, { once: true });
      }
      this.#waiters.push(waiter);
    });
  }

  #makeRelease(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.#inFlight -= 1;
      const next = this.#waiters.shift();
      if (next) {
        if (next.signal && next.onAbort) {
          next.signal.removeEventListener('abort', next.onAbort);
        }
        next.grant();
      }
    };
  }
}

/**
 * 令牌桶限速（用于 RPM）。
 *
 * 桶空时**等待**而不是立刻失败 —— 换到别的上游既可能更贵也可能更慢，
 * 但等待必须有上限（默认 2s），超时后放行，宁可软超限也不要卡死用户。
 */
export class RateLimiter {
  #capacity: number;
  #tokens: number;
  #refillPerMs: number;
  #last: number;

  constructor(perMinute: number) {
    this.#capacity = Math.max(1, perMinute);
    this.#tokens = this.#capacity;
    this.#refillPerMs = this.#capacity / 60_000;
    this.#last = Date.now();
  }

  #refill(now: number): void {
    const elapsed = now - this.#last;
    if (elapsed <= 0) return;
    this.#last = now;
    this.#tokens = Math.min(this.#capacity, this.#tokens + elapsed * this.#refillPerMs);
  }

  msUntilAvailable(): number {
    const now = Date.now();
    this.#refill(now);
    if (this.#tokens >= 1) return 0;
    return Math.ceil((1 - this.#tokens) / this.#refillPerMs);
  }

  async take(signal?: AbortSignal, maxWaitMs = 2000): Promise<void> {
    const now = Date.now();
    this.#refill(now);
    if (this.#tokens >= 1) {
      this.#tokens -= 1;
      return;
    }
    const wait = this.msUntilAvailable();
    if (wait > maxWaitMs) {
      // 软超限放行：上游自己的 429 才是最终裁判。
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort);
        resolve();
      }, wait);
      const onAbort = () => {
        clearTimeout(t);
        reject(new Error('aborted'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
    this.#refill(Date.now());
    this.#tokens = Math.max(0, this.#tokens - 1);
  }
}

export type BreakerState = 'closed' | 'open' | 'half-open';

/**
 * 熔断器。连续失败达到阈值即打开；冷却结束后放行**一个**探针（half-open），
 * 探针成功则关闭，失败则重新计时打开。
 */
export class CircuitBreaker {
  #threshold: number;
  #cooldownMs: number;
  #failures = 0;
  #openedAt = 0;
  #probing = false;
  #state: BreakerState = 'closed';

  constructor(threshold: number, cooldownMs: number) {
    this.#threshold = Math.max(1, threshold);
    this.#cooldownMs = Math.max(1, cooldownMs);
  }

  get state(): BreakerState {
    this.#refresh();
    return this.#state;
  }

  #refresh(): void {
    if (this.#state === 'open' && Date.now() - this.#openedAt >= this.#cooldownMs) {
      this.#state = 'half-open';
      this.#probing = false;
    }
  }

  /** 是否允许发起尝试。half-open 状态只放行一个。 */
  allow(): boolean {
    this.#refresh();
    if (this.#state === 'closed') return true;
    if (this.#state === 'open') return false;
    if (this.#probing) return false;
    this.#probing = true;
    return true;
  }

  recordSuccess(): void {
    this.#failures = 0;
    this.#state = 'closed';
    this.#probing = false;
  }

  recordFailure(): void {
    this.#failures += 1;
    if (this.#state === 'half-open' || this.#failures >= this.#threshold) {
      this.#state = 'open';
      this.#openedAt = Date.now();
      this.#probing = false;
    }
  }

  get consecutiveFailures(): number {
    return this.#failures;
  }

  snapshot(): { state: BreakerState; failures: number; retryInMs: number } {
    this.#refresh();
    return {
      state: this.#state,
      failures: this.#failures,
      retryInMs:
        this.#state === 'open'
          ? Math.max(0, this.#cooldownMs - (Date.now() - this.#openedAt))
          : 0,
    };
  }
}

/** 单个上游的三件套。 */
export interface ProviderLimiter {
  id: string;
  sem: Semaphore;
  rate?: RateLimiter;
  breaker: CircuitBreaker;
}

/** 按 provider id 惰性构建并缓存。 */
export class LimiterRegistry {
  #map = new Map<string, ProviderLimiter>();

  get(
    id: string,
    opts: { concurrency: number; rpm?: number; threshold: number; cooldownMs: number },
  ): ProviderLimiter {
    let l = this.#map.get(id);
    if (!l) {
      l = {
        id,
        sem: new Semaphore(opts.concurrency),
        rate: opts.rpm ? new RateLimiter(opts.rpm) : undefined,
        breaker: new CircuitBreaker(opts.threshold, opts.cooldownMs),
      };
      this.#map.set(id, l);
    }
    return l;
  }

  snapshot(): Record<string, unknown> {
    const out: Record<string, unknown> = {};
    for (const [id, l] of this.#map) {
      out[id] = {
        inFlight: l.sem.inFlight,
        queued: l.sem.pending,
        concurrency: l.sem.limit,
        breaker: l.breaker.snapshot(),
      };
    }
    return out;
  }

  /** 供测试与热重载使用。 */
  clear(): void {
    this.#map.clear();
  }
}
