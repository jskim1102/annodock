// The server serializes CPU predictions. Let the current prediction finish,
// skip superseded selections, and reuse recent PNGs only within this viewer.
export function createInferenceQueue(load: (imageId: number, signal: AbortSignal) => Promise<Blob>) {
  const controller = new AbortController();
  const cache = new Map<number, Blob>();
  const maxBytes = 32 * 1024 * 1024;
  let bytes = 0;
  let tail = Promise.resolve();

  const cached = (id: number) => {
    const blob = cache.get(id);
    if (blob) {
      cache.delete(id);
      cache.set(id, blob);
    }
    return blob;
  };

  const request = (id: number, selection: AbortSignal) => {
    const result = tail.then(async () => {
      if (selection.aborted || controller.signal.aborted) return null;
      const previous = cached(id);
      if (previous) return previous;
      const blob = await load(id, controller.signal);
      if (controller.signal.aborted) return null;
      if (blob.size <= maxBytes) {
        cache.set(id, blob);
        bytes += blob.size;
        while (cache.size > 8 || bytes > maxBytes) {
          const [oldest, value] = cache.entries().next().value!;
          bytes -= value.size;
          cache.delete(oldest);
        }
      }
      return blob;
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
  };

  return { cached, request, close() { controller.abort(); cache.clear(); bytes = 0; } };
}
