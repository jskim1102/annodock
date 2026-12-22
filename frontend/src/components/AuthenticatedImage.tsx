import { useEffect, useState, type ImgHTMLAttributes } from "react";

import { useNearViewport } from "../utils/useNearViewport";
import { downloadResponse } from "../api/client";
import {
  acquireAuthenticatedResource,
  peekAuthenticatedResource,
  prefetchAuthenticatedResource as prefetchCachedAuthenticatedResource,
} from "../utils/authenticatedResourceCache";

interface ObjectUrlState {
  url: string | null;
  loading: boolean;
  error: string | null;
}

interface ResourceState extends ObjectUrlState {
  resourcePath: string | null;
}

const EMPTY_STATE: ResourceState = {
  resourcePath: null,
  url: null,
  loading: false,
  error: null,
};

function loadAuthenticatedResource(resourcePath: string, signal: AbortSignal) {
  return downloadResponse(resourcePath, { signal });
}

export function prefetchAuthenticatedResource(resourcePath: string, signal?: AbortSignal): Promise<void> {
  return prefetchCachedAuthenticatedResource(resourcePath, loadAuthenticatedResource, signal);
}

export interface DecodedImage {
  image: HTMLImageElement;
  release: () => void;
}

export async function prepareAuthenticatedImage(
  path: string, signal: AbortSignal,
): Promise<DecodedImage> {
  const lease = await acquireAuthenticatedResource(path, loadAuthenticatedResource, signal);
  const image = new Image();
  const cancel = () => image.removeAttribute("src");
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    image.src = lease.url;
    await image.decode();
    signal.throwIfAborted();
    return { image, release: lease.release };
  } catch (error) {
    if (signal.aborted) {
      lease.release();
      throw error;
    }
    // A retry after a decode error should download a fresh file.
    lease.discard();
    throw new Error("이미지를 표시할 수 없습니다.");
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

export function useAuthenticatedObjectUrl(
  resourcePath: string | null | undefined,
): ObjectUrlState {
  const normalizedPath = resourcePath ?? null;
  const [state, setState] = useState<ResourceState>(EMPTY_STATE);
  const cachedUrl = normalizedPath
    ? peekAuthenticatedResource(normalizedPath)
    : null;

  useEffect(() => {
    if (!normalizedPath) {
      setState(EMPTY_STATE);
      return;
    }

    let active = true;
    const controller = new AbortController();
    let release: (() => void) | null = null;
    const immediateUrl = peekAuthenticatedResource(normalizedPath);
    setState({
      resourcePath: normalizedPath,
      url: immediateUrl,
      loading: immediateUrl === null,
      error: null,
    });
    void acquireAuthenticatedResource(normalizedPath, loadAuthenticatedResource, controller.signal)
      .then((lease) => {
        if (!active) {
          lease.release();
          return;
        }
        release = lease.release;
        setState({
          resourcePath: normalizedPath,
          url: lease.url,
          loading: false,
          error: null,
        });
      })
      .catch((reason: unknown) => {
        if (!active || (reason instanceof DOMException && reason.name === "AbortError")) return;
        setState({
          resourcePath: normalizedPath,
          url: null,
          loading: false,
          error: reason instanceof Error ? reason.message : "이미지를 불러오지 못했습니다.",
        });
      });

    return () => {
      active = false;
      controller.abort();
      release?.();
    };
  }, [normalizedPath]);

  if (cachedUrl) return { url: cachedUrl, loading: false, error: null };
  if (state.resourcePath === normalizedPath) return state;
  return { url: null, loading: normalizedPath !== null, error: null };
}

interface AuthenticatedImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src"> {
  resourcePath: string | null | undefined;
}

export function AuthenticatedImage({
  resourcePath,
  ...props
}: AuthenticatedImageProps) {
  const defer = props.loading === "lazy" && !(resourcePath && peekAuthenticatedResource(resourcePath));
  const { ref, ready } = useNearViewport<HTMLImageElement>(defer);
  const resource = useAuthenticatedObjectUrl(ready ? resourcePath : null);
  return (
    <img
      {...props}
      ref={ref}
      src={resource.url ?? undefined}
      aria-busy={resource.loading || undefined}
      data-load-error={resource.error ?? undefined}
    />
  );
}
