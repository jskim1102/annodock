import { appSiteUrl } from "./navigation";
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
