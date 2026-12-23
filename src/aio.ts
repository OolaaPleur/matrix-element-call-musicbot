// The few asyncio things the bot relies on: cancellable tasks, a FIFO lock and a queue.
// Cancellation is explicit: only the awaits that are given the task's signal stop.
import { errText, makeLogger } from "./log.ts";

const log = makeLogger("task");

export class CancelledError extends Error {
  constructor() {
    super("cancelled");
    this.name = "CancelledError";
  }
}

export class TimeoutError extends Error {
  constructor(message = "timed out") {
    super(message);
    this.name = "TimeoutError";
  }
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CancelledError());
    const onAbort = (): void => {
      clearTimeout(t);
      reject(new CancelledError());
    };
    const t = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Wait for `p` unless the signal aborts first; `p` itself keeps running (asyncio.shield). */
export function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      p.catch(() => {});
      return reject(new CancelledError());
    }
    const onAbort = (): void => reject(new CancelledError());
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => { signal.removeEventListener("abort", onAbort); resolve(v); },
      (e) => { signal.removeEventListener("abort", onAbort); reject(e); },
    );
  });
}

/** Resolves true if `p` finished within `ms`. */
export async function settledWithin(p: Promise<unknown>, ms: number): Promise<boolean> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      p.then(() => true, () => true),
      new Promise<boolean>((r) => { t = setTimeout(() => r(false), ms); }),
    ]);
  } finally {
    clearTimeout(t);
  }
}

export class Task {
  private readonly controller = new AbortController();
  private finished = false;
  readonly promise: Promise<void>;

  /** Runs `fn` at once (up to its first await). A CancelledError ends it silently, anything else is logged. */
  constructor(fn: (signal: AbortSignal) => Promise<void>, name = "task") {
    this.promise = (async () => {
      try {
        await fn(this.controller.signal);
      } catch (e) {
        if (!(e instanceof CancelledError)) log.error(`unhandled error in ${name}: ${errText(e)}`);
      } finally {
        this.finished = true;
      }
    })();
  }

  get done(): boolean {
    return this.finished;
  }

  cancel(): void {
    this.controller.abort();
  }
}

export class Mutex {
  private held = false;
  private readonly waiters: Array<() => void> = [];

  get locked(): boolean {
    return this.held;
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) next(); // stays held, handed over in order
    else this.held = false;
  }

  private acquire(signal?: AbortSignal): Promise<void> | null {
    throwIfAborted(signal);
    if (!this.held) {
      this.held = true;
      return null;
    }
    return new Promise((resolve, reject) => {
      const grant = (): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        const i = this.waiters.indexOf(grant);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new CancelledError());
      };
      this.waiters.push(grant);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** `async with lock:`. A cancelled task gives up waiting, or gives the lock back at once. */
  async run<T>(fn: () => Promise<T> | T, signal?: AbortSignal): Promise<T> {
    const wait = this.acquire(signal);
    if (wait) await wait;
    try {
      throwIfAborted(signal);
      return await fn();
    } finally {
      this.release();
    }
  }
}

export class AsyncQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<(v: T) => void> = [];

  put(item: T): void {
    const w = this.waiters.shift();
    if (w) w(item);
    else this.items.push(item);
  }

  /** The next item. A cancelled getter never takes one with it. */
  get(signal?: AbortSignal): Promise<T> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new CancelledError());
      if (this.items.length) return resolve(this.items.shift() as T);
      const waiter = (v: T): void => {
        signal?.removeEventListener("abort", onAbort);
        resolve(v);
      };
      const onAbort = (): void => {
        const i = this.waiters.indexOf(waiter);
        if (i >= 0) this.waiters.splice(i, 1);
        reject(new CancelledError());
      };
      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  clear(): void {
    this.items.length = 0;
  }
}

/** `asyncio.wait_for` for something that takes a signal. */
export async function withTimeout<T>(ms: number, fn: (signal: AbortSignal) => Promise<T>, message?: string): Promise<T> {
  const c = new AbortController();
  let timedOut = false;
  const t = setTimeout(() => { timedOut = true; c.abort(); }, ms);
  try {
    return await fn(c.signal);
  } catch (e) {
    if (timedOut && e instanceof CancelledError) throw new TimeoutError(message);
    throw e;
  } finally {
    clearTimeout(t);
  }
}

/** A queue that knows when everything put into it has been dealt with (asyncio's task_done/join). */
export class WorkQueue<T> {
  private readonly items: T[] = [];
  private unfinished = 0;
  private wake: (() => void) | null = null;
  private drained: Array<() => void> = [];
  private readonly rank: (item: T) => number;

  constructor(rank: (item: T) => number = () => 0) {
    this.rank = rank;
  }

  get size(): number {
    return this.items.length;
  }

  put(item: T): void {
    // lowest rank first, in the order put within a rank
    let i = this.items.length;
    while (i > 0 && this.rank(this.items[i - 1] as T) > this.rank(item)) i--;
    this.items.splice(i, 0, item);
    this.unfinished++;
    this.wake?.();
  }

  /** One consumer only. */
  async get(signal: AbortSignal): Promise<T> {
    while (!this.items.length) {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) return reject(new CancelledError());
        const onAbort = (): void => reject(new CancelledError());
        this.wake = () => {
          signal.removeEventListener("abort", onAbort);
          this.wake = null;
          resolve();
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
    }
    if (signal.aborted) throw new CancelledError();
    return this.items.shift() as T;
  }

  done(): void {
    if (--this.unfinished === 0) for (const r of this.drained.splice(0)) r();
  }

  join(): Promise<void> {
    return this.unfinished === 0 ? Promise.resolve() : new Promise((r) => this.drained.push(r));
  }
}
