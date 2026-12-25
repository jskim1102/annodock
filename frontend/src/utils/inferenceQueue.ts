type LoadBatch = (ids: number[], selected: number | null, signal: AbortSignal) => Promise<Map<number, Blob>>;

// Serialize work per viewer. A pending selection can be dropped without losing
// the other images returned by an already running batch.
export function createInferenceQueue(
  load: (imageId: number, signal: AbortSignal) => Promise<Blob>,
  loadBatch?: LoadBatch,
) {
  const controller = new AbortController();
  const cache = new Map<string, Blob>();
  const maxBytes = 32 * 1024 * 1024;
  let bytes = 0;
  let visible: number[] | null = null;
  let tail = Promise.resolve();

  const cached = (id: number, thumbnail = false) => {
    const key = thumbnail && !cache.has(String(id)) ? `thumb:${id}` : String(id);
    const blob = cache.get(key);
    if (blob) {
      cache.delete(key);
      cache.set(key, blob);
    }
    return blob;
  };

  const remember = (id: number, blob: Blob, thumbnail: boolean) => {
    if (blob.size > maxBytes) return;
    const thumbKey = `thumb:${id}`;
    if (!thumbnail) {
      bytes -= cache.get(thumbKey)?.size ?? 0;
      cache.delete(thumbKey);
    }
    const key = thumbnail ? thumbKey : String(id);
    bytes -= cache.get(key)?.size ?? 0;
    cache.set(key, blob);
    bytes += blob.size;
    while (cache.size > 8 || bytes > maxBytes) {
      const [oldest, value] = cache.entries().next().value!;
      bytes -= value.size;
      cache.delete(oldest);
    }
  };

  const request = (id: number, selection: AbortSignal, thumbnail = false) => {
    const result = tail.then(async () => {
      if (selection.aborted || controller.signal.aborted) return null;
      const previous = cached(id, thumbnail);
      if (previous) return previous;
      if (loadBatch && visible) {
        const peers = visible.filter(other => other !== id && !cached(other, true)).slice(0, 3);
        const selected = thumbnail ? null : id;
        const images = await loadBatch([id, ...peers], selected, controller.signal);
        if (controller.signal.aborted) return null;
        const requested = images.get(id);
        if (!requested) throw new Error("요청한 추론 결과가 없습니다.");
        for (const [key, blob] of images) remember(key, blob, key !== selected);
        return requested;
      }
      const blob = await load(id, controller.signal);
      if (controller.signal.aborted) return null;
      remember(id, blob, false);
      return blob;
    });
    tail = result.then(() => undefined, () => undefined);
    return result;
  };

  return {
    cached, request,
    setVisible(ids: number[] | null) { visible = ids; },
    close() { controller.abort(); cache.clear(); bytes = 0; },
  };
}
