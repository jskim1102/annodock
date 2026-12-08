import { appSiteUrl } from "./navigation";
import type { AdminLabelingCatalog, MarketCatalog } from "./api/client";
import type { AuthUser } from "./store/auth";

let user: AuthUser | null | undefined;
let frame: HTMLIFrameElement | undefined;
let appOrigin: string;
const listeners = new Set<() => void>();

function setUser(next: AuthUser | null): void {
  user = next;
  listeners.forEach(listener => listener());
}

export function getMarketUser() {
  return user;
}

export function subscribeMarketUser(listener: () => void): () => void {
  listeners.add(listener);
  const appUrl = appSiteUrl();
  if (!frame && appUrl) {
    appOrigin = new URL(appUrl).origin;
    frame = document.createElement("iframe");
    frame.hidden = true;
    frame.title = "";
    frame.src = new URL("/session-bridge", appUrl).href;
    frame.onload = () => frame?.contentWindow?.postMessage({ type: "annodock:whoami" }, appOrigin);
    window.addEventListener("message", event => {
      if (event.origin === appOrigin && event.source === frame?.contentWindow && event.data?.type === "annodock:session") {
        setUser(event.data.user);
      }
    });
    document.body.appendChild(frame);
    window.setTimeout(() => { if (user === undefined) setUser(null); }, 3000);
  }
  return () => listeners.delete(listener);
}

export function logoutMarketUser(): void {
  frame?.contentWindow?.postMessage({ type: "annodock:logout" }, appOrigin);
}

export function getMarketStoreCatalog(signal: AbortSignal): Promise<MarketCatalog | null> {
  return requestCatalog("annodock:store-catalog", signal);
}

export function getMarketLabelingCatalog(signal: AbortSignal): Promise<AdminLabelingCatalog | null> {
  return requestCatalog("annodock:labeling-catalog", signal);
}

function requestCatalog<T>(type: "annodock:store-catalog" | "annodock:labeling-catalog", signal: AbortSignal): Promise<T | null> {
  const target = frame?.contentWindow;
  const userId = user?.id;
  if (!target || !userId) return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const timeout = window.setTimeout(() => {
      cleanup();
      reject(new Error("NAS 마켓 응답이 지연되고 있습니다. 다시 시도해 주세요."));
    }, 120_000);
    function cleanup() {
      window.clearTimeout(timeout);
      signal.removeEventListener("abort", abort);
      port1.close();
    }
    function abort() {
      cleanup();
      reject(signal.reason);
    }
    if (signal.aborted) { abort(); return; }
    signal.addEventListener("abort", abort, { once: true });
    port1.onmessage = ({ data }) => {
      cleanup();
      if (user?.id !== userId) resolve(null);
      else if (data.error) reject(new Error(data.error));
      else resolve(data.catalog);
    };
    target.postMessage({ type, userId }, appOrigin, [port2]);
  });
}
