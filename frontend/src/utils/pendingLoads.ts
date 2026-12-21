// A local file can receive its server ID while PDF.js is still opening it.
// Move ownership of the same task, including cancellation, to the new cache key.
export class PendingLoads<T> {
  private loads = new Map<string, { key: string; promise: Promise<T>; controller: AbortController }>();
  keys() {
    return this.loads.keys();
  }
  has(key: string) {
    return this.loads.has(key);
  }
  move(from: string, to: string) {
    const load = this.loads.get(from);
    if (!load || this.loads.has(to)) return false;
    this.loads.delete(from);
    load.key = to;
    this.loads.set(to, load);
    return true;
  }
  delete(key: string) {
    const load = this.loads.get(key);
    this.loads.delete(key);
    load?.controller.abort();
  }
  clear() {
    for (const key of this.keys()) this.delete(key);
  }

  run(key: string, open: (current: () => string, signal: AbortSignal) => Promise<T>) {
    const existing = this.loads.get(key);
    if (existing) return existing.promise;
    const controller = new AbortController();
    const promise: Promise<T> = Promise.resolve()
      .then(() => {
        controller.signal.throwIfAborted();
        return open(() => load.key, controller.signal);
      })
      .finally(() => {
        if (this.loads.get(load.key) === load) this.loads.delete(load.key);
      });
    const load = { key, promise, controller };
    this.loads.set(key, load);
    return promise;
  }
}
