export const AUTHENTICATED_RESOURCE_CACHE_LIMIT = 40;
// Bound compressed file bytes as well as the number of URLs. A visible image
// can exceed this budget on its own and stays pinned until the viewer leaves it.
export const AUTHENTICATED_RESOURCE_BYTE_LIMIT = 128 * 1024 * 1024;

export type AuthenticatedResourceLoader = (
  resourcePath: string,
  signal: AbortSignal,
) => Promise<Blob>;

export interface AuthenticatedResourceLease {
  url: string;
  release: () => void;
  discard: () => void;
}

interface CacheEntry {
  url: string;
  bytes: number;
  invalid?: boolean;
  retainCount: number;
}

interface InFlightResource {
  controller: AbortController;
  entry?: CacheEntry;
  retainCount: number;
  promise: Promise<CacheEntry>;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, InFlightResource>();
let generation = 0;
let cachedBytes = 0;

function abortError(): DOMException {
  return new DOMException("인증 리소스 요청이 취소되었습니다.", "AbortError");
}

function touch(resourcePath: string, entry: CacheEntry): void {
  cache.delete(resourcePath);
  cache.set(resourcePath, entry);
}

function evict(resourcePath: string, entry: CacheEntry) {
  cache.delete(resourcePath);
  cachedBytes -= entry.bytes;
  URL.revokeObjectURL(entry.url);
}

function trimCache(): void {
  while (cache.size > AUTHENTICATED_RESOURCE_CACHE_LIMIT || cachedBytes > AUTHENTICATED_RESOURCE_BYTE_LIMIT) {
    const victim = [...cache].find(([, entry]) => entry.retainCount === 0);
    if (!victim) return;
    evict(...victim);
  }
}

function startFlight(
  resourcePath: string,
  loader: AuthenticatedResourceLoader,
): InFlightResource {
  const controller = new AbortController();
  const flightGeneration = generation;
  const flight: InFlightResource = {
    controller,
    retainCount: 0,
    promise: loader(resourcePath, controller.signal)
      .then((blob) => {
        if (generation !== flightGeneration || inFlight.get(resourcePath) !== flight) {
          throw abortError();
        }
        const entry: CacheEntry = {
          url: URL.createObjectURL(blob),
          bytes: blob.size,
          retainCount: flight.retainCount,
        };
        flight.entry = entry;
        cachedBytes += entry.bytes;
        cache.set(resourcePath, entry);
        trimCache();
        return entry;
      })
      .finally(() => {
        if (inFlight.get(resourcePath) === flight) inFlight.delete(resourcePath);
      }),
  };
  inFlight.set(resourcePath, flight);
  return flight;
}

function resourceFlight(
  resourcePath: string,
  loader: AuthenticatedResourceLoader,
): InFlightResource {
  return inFlight.get(resourcePath) ?? startFlight(resourcePath, loader);
}

export function peekAuthenticatedResource(resourcePath: string): string | null {
  const entry = cache.get(resourcePath);
  if (!entry) return null;
  touch(resourcePath, entry);
  return entry.url;
}

function releaseEntry(resourcePath: string, entry: CacheEntry) {
  if (cache.get(resourcePath) !== entry) return;
  entry.retainCount -= 1;
  if (entry.invalid && entry.retainCount === 0) evict(resourcePath, entry);
  trimCache();
}

export async function acquireAuthenticatedResource(
  resourcePath: string,
  loader: AuthenticatedResourceLoader,
  signal?: AbortSignal,
): Promise<AuthenticatedResourceLease> {
  if (signal?.aborted) throw abortError();
  let entry = cache.get(resourcePath);
  if (entry) {
    entry.retainCount += 1;
    touch(resourcePath, entry);
  } else {
    const flight = resourceFlight(resourcePath, loader);
    flight.retainCount += 1;
    const cancel = () => {
      if (flight.entry) {
        releaseEntry(resourcePath, flight.entry);
        return;
      }
      flight.retainCount -= 1;
      // Effects clean up before the next selection can join a prefetch.
      // Give that consumer the rest of this turn to take over the request.
      queueMicrotask(() => {
        if (flight.retainCount || flight.entry || inFlight.get(resourcePath) !== flight) return;
        inFlight.delete(resourcePath);
        flight.controller.abort();
      });
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      entry = await flight.promise;
      if (signal?.aborted || cache.get(resourcePath) !== entry) throw abortError();
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    releaseEntry(resourcePath, entry);
  };
  return {
    url: entry.url,
    release,
    discard: () => {
      if (released) return;
      entry.invalid = true;
      release();
    },
  };
}

export async function prefetchAuthenticatedResource(
  resourcePath: string,
  loader: AuthenticatedResourceLoader,
  signal?: AbortSignal,
): Promise<void> {
  const lease = await acquireAuthenticatedResource(resourcePath, loader, signal);
  lease.release();
}

export function clearAuthenticatedResourceCache(): void {
  generation += 1;
  inFlight.forEach((flight) => flight.controller.abort());
  inFlight.clear();
  cache.forEach((entry) => URL.revokeObjectURL(entry.url));
  cache.clear();
  cachedBytes = 0;
}
