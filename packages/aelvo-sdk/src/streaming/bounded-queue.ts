import { ResourceExhaustedError } from "../errors/sdk-error.js";

/**
 * Bounded async queue preserving backpressure and guaranteeing deterministic
 * wake-up and cleanup on stream completion or error.
 */
export class BoundedAsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private readonly waiters: Array<{
    readonly resolve: (result: IteratorResult<T>) => void;
    readonly reject: (err: Error) => void;
  }> = [];
  private ended = false;
  private failure: Error | undefined;
  private readonly maxItems: number;
  private readonly onDispose: (() => void) | undefined;

  constructor(maxItems = 512, onDispose?: () => void) {
    this.maxItems = Math.max(1, maxItems);
    this.onDispose = onDispose;
  }

  get size(): number {
    return this.items.length;
  }

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter !== undefined) {
      waiter.resolve({ value: item, done: false });
      return;
    }
    if (this.items.length >= this.maxItems) {
      throw new ResourceExhaustedError(
        `Stream event queue exceeded ${this.maxItems} buffered items`,
        { stage: "stream_parse", details: { maxItems: this.maxItems } },
      );
    }
    this.items.push(item);
  }

  end(error?: Error): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = error;
    if (error !== undefined) {
      for (const w of this.waiters.splice(0)) w.reject(error);
    } else {
      for (const w of this.waiters.splice(0)) w.resolve({ value: undefined, done: true });
    }
    this.onDispose?.();
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: async (): Promise<IteratorResult<T>> => {
        const item = this.items.shift();
        if (item !== undefined) return { value: item, done: false };
        if (this.failure !== undefined) throw this.failure;
        if (this.ended) return { value: undefined, done: true };
        return await new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push({ resolve, reject });
        });
      },
      return: async (): Promise<IteratorResult<T>> => {
        this.end();
        return { value: undefined, done: true };
      },
    };
  }
}
