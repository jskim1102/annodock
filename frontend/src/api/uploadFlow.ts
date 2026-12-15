// A single upload owns a small window of requests. Reduce the window once per
// congested wave. Older in-flight responses must not immediately undo the cut.
const MAX_TRANSFERS = 4;
const MAX_ATTEMPTS = 3;
const STALL_WARNING_MS = 12_000;

export interface TransferStats {
  bytesPerSecond: number | null;
  active: number;
  limit: number;
  stalled: boolean;
  retryInSeconds: number;
}

export interface TransferControl {
  transferLimit?: number;
  retryNotBefore?: number;
  signal?: AbortSignal;
  shouldPause?: () => boolean;
}

export function isResumableUploadError(error: unknown): boolean {
  if (error instanceof TypeError) return true;
  if (!error || typeof error !== "object" || !("status" in error)) return false;
  const status = error.status;
  return typeof status === "number" && (
    status === 0 || status === 408 || status === 429
    || (status >= 500 && status < 600 && status !== 501 && status !== 505 && status !== 507)
  );
}

function retryDelay(error: unknown, attempt: number): number | null {
  if (attempt >= MAX_ATTEMPTS) return null;
  const failure = error as { status?: number; retryAfterMs?: number; detail?: { code?: string } };
  if (failure?.detail?.code === "chunk_checksum_mismatch") return 0;
  if (!isResumableUploadError(error) || globalThis.navigator?.onLine === false) return null;
  const base = failure.status === 429 || failure.status === 503 ? 1000
    : (failure.status ?? 0) >= 500 ? 500 : 250;
  return Math.max(base * 2 ** (attempt - 1), failure.retryAfterMs ?? 0);
}

// Sample newly sent payload only. Server-confirmed bytes, including those
// restored from previous sessions, are tracked independently by the caller.
export class TransferRate {
  private samples: { at: number; sent: number }[] = [];
  sent = 0;

  read(at: number): number | null {
    this.samples.push({ at, sent: this.sent });
    while (this.samples.length > 1 && this.samples[1].at <= at - 5000) this.samples.shift();
    const first = this.samples[0];
    return at - first.at < 500 ? null : (this.sent - first.sent) * 1000 / (at - first.at);
  }
}

interface Task<T> {
  value: T;
  attempt: number;
}

export async function runTransferQueue<T>(
  pending: Iterable<T>,
  control: TransferControl,
  check: () => void,
  send: (value: T, report: (bytes: number, sent: boolean) => void) => Promise<void>,
  onStats?: (stats: TransferStats) => void,
): Promise<void> {
  const iterator = pending[Symbol.iterator]();
  const retries: Task<T>[] = [];
  const active = new Map<Promise<void>, { last: number }>();
  const rate = new TransferRate();
  let limit = Math.min(MAX_TRANSFERS, Math.max(1, control.transferLimit ?? MAX_TRANSFERS));
  let generation = 0;
  let fast = 0;
  let exhausted = false;
  let failed = false;
  let failure: unknown;
  // A reload of the live batch after the last attempt must still respect Retry-After.
  let waitMs = Math.max(0, (control.retryNotBefore ?? 0) - Date.now());
  let retryAt = waitMs > 0 ? performance.now() + waitMs : 0;

  const hasStall = (now: number) => [...active.values()].some(item => now - item.last >= STALL_WARNING_MS);
  const sample = () => {
    const now = performance.now();
    const stalled = hasStall(now);
    if (stalled && limit > 1) reduce();
    onStats?.({
      bytesPerSecond: rate.read(now),
      active: active.size,
      limit,
      stalled,
      retryInSeconds: Math.max(0, Math.ceil((retryAt - now) / 1000)),
    });
  };
  const reduce = () => {
    limit = Math.max(1, Math.floor(limit / 2));
    generation++;
    fast = 0;
  };
  const launch = (task: Task<T>) => {
    const started = performance.now();
    const wave = generation;
    const activity = { last: started };
    let lastBytes = 0;
    let sentAt = 0;
    const request = send(task.value, (bytes, sent) => {
      activity.last = performance.now();
      rate.sent += Math.max(0, bytes - lastBytes);
      lastBytes = bytes;
      if (sent) sentAt = activity.last;
    }).then(() => {
      if (generation !== wave) return;
      const now = performance.now();
      const duration = now - started;
      const ackTime = sentAt ? now - sentAt : 0;
      if (duration > 9000 || ackTime > 2000 || hasStall(now)) {
        reduce();
      } else if (duration < 4000 && ackTime < 800 && ++fast >= limit * 2) {
        limit = Math.min(MAX_TRANSFERS, limit + 1);
        generation++;
        fast = 0;
      } else if (duration >= 4000 || ackTime >= 800) {
        fast = 0;
      }
    }).catch((error: unknown) => {
      const retryAfter = (error as { retryAfterMs?: number })?.retryAfterMs;
      if (retryAfter) control.retryNotBefore = Math.max(control.retryNotBefore ?? 0, Date.now() + retryAfter);
      if (generation === wave && isResumableUploadError(error) && !control.shouldPause?.()) reduce();
      const delay = retryDelay(error, task.attempt);
      if (delay === null || control.signal?.aborted || control.shouldPause?.()) {
        if (!failed || !isResumableUploadError(error)) failure = error;
        failed = true;
        return;
      }
      retries.push({ value: task.value, attempt: task.attempt + 1 });
      // One cooldown for the entire queue, including requests that have not started.
      const until = performance.now() + delay;
      if (delay && until > retryAt) {
        waitMs = delay;
        retryAt = until;
      }
    }).finally(() => active.delete(request));
    active.set(request, activity);
  };

  const timer = onStats ? setInterval(sample, 500) : undefined;
  try {
    sample();
    while (!failed) {
      check();
      if (waitMs > 0) {
        const step = Math.min(waitMs, 1000);
        const deadline = retryAt;
        await new Promise<void>(resolve => window.setTimeout(resolve, step));
        // Another response can extend the cooldown while this timer runs.
        const remaining = Math.max(0, Math.ceil(retryAt - performance.now()));
        waitMs = deadline === retryAt ? Math.min(waitMs - step, remaining) : remaining;
        continue;
      }
      while (active.size < limit) {
        const retry = retries.shift();
        if (retry) launch(retry);
        else {
          if (exhausted) break;
          const next = iterator.next();
          if (next.done) {
            exhausted = true;
            break;
          }
          launch({ value: next.value, attempt: 1 });
        }
      }
      if (!active.size) break;
      await Promise.race(active.keys());
    }
  } finally {
    await Promise.all(active.keys());
    control.transferLimit = limit;
    if (timer !== undefined) clearInterval(timer);
  }
  if (failed) throw failure;
}
