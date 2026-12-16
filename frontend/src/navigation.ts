import type { MouseEvent } from "react";

export function appHref(path: string): string {
  const target = new URL(path, window.location.origin);
  const authPath = /^\/(?:login|signup|verify-email|password-reset|reset|auth)(?:\/|$)/.test(target.pathname);
  const workspace = new URLSearchParams(window.location.search).get("ws");
  if (!authPath && workspace !== null && !target.searchParams.has("ws")) {
    target.searchParams.set("ws", workspace);
  }
  return `${target.pathname}${target.search}${target.hash}`;
}

// vite.config.ts 의 define — 빌드할 때 .env 의 MARKET_HOST (dev 서버 · 시험에서는 빈 값).
declare const __MARKET_HOST__: string | undefined;

/** 마켓 전용 주소의 호스트 이름. 빈 값 = 나누지 않는다 (마켓이 이 주소 안에서 열린다). */
function marketHost(): string {
  return typeof __MARKET_HOST__ === "string" ? __MARKET_HOST__ : "";
}

export function marketOrigin(): string {
  const host = marketHost();
  return host ? `${window.location.protocol}//${host}` : "";
}

export function marketReturnUrl(candidate: string | null): string | null {
  if (!candidate) return null;
  try {
    const url = new URL(candidate);
    return url.origin === marketOrigin() ? url.href : null;
  } catch {
    return null;
  }
}

declare const __APP_URL__: string | undefined;

/** 제품(app) 주소 — market 주소에서 돌아가는 링크용. 빈 값이면 링크를 그리지 않는다. */
export function appSiteUrl(): string {
  return typeof __APP_URL__ === "string" ? __APP_URL__ : "";
}

export function onMarketSite(): boolean {
  const host = marketHost();
  return host !== "" && window.location.hostname === host;
}

/** app 주소에서 본 마켓 경로의 진짜 주소. 나누지 않았거나 마켓 경로가 아니면 null. */
export function marketSiteUrl(href: string): string | null {
  const host = marketHost();
  if (host === "" || window.location.hostname === host) return null;
  const path = new URL(href, window.location.origin).pathname.replace(/\/+$/, "");
  return path === "/market" || path === "/labeling-market" ? `${window.location.protocol}//${host}${path}` : null;
}

const NAVIGATION_EVENT = "annodock:navigate";

// Only switch the rendered route after its current page agrees to leave.
let committedHref: string | null = null;
let position = 0;

function currentHref(): string {
  return `${window.location.pathname}${window.location.search}${window.location.hash}`;
}

export function getLocationSnapshot(): string {
  return committedHref ?? currentHref();
}

export function canLeave(): boolean {
  return window.dispatchEvent(new Event("annodock:before-navigate", { cancelable: true }));
}

export function subscribeNavigation(listener: () => void): () => void {
  const { history } = window;
  committedHref = currentHref();
  position = history.state?.annodockPosition ?? 0;
  history.scrollRestoration = "manual";
  const onPop = () => {
    const next = currentHref();
    const away = marketSiteUrl(next);
    if (away) { window.location.replace(away); return; }
    const nextPosition = history.state?.annodockPosition ?? 0;
    if (next === committedHref && position === nextPosition) return;
    if (!canLeave()) {
      const delta = position - nextPosition;
      if (delta) history.go(delta);
      else history.pushState({ annodockPosition: position }, "", committedHref);
      return;
    }
    position = nextPosition;
    committedHref = next;
    listener();
    window.scrollTo(0, 0);
  };
  window.addEventListener("popstate", onPop);
  window.addEventListener(NAVIGATION_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", onPop);
    window.removeEventListener(NAVIGATION_EVENT, listener);
  };
}

/** Use the resolved anchor href so a recovery link can deliberately drop an invalid ws. */
export function navigateWithinApp(href: string, replace = false): boolean {
  if (!canLeave()) return false;
  // 마켓은 다른 주소에 있다 — 이 주소 안에서 바꾸지 않고 통째로 옮긴다.
  const away = marketSiteUrl(href);
  if (away) { window.location.assign(away); return true; }
  if (!replace) position++;
  window.history[replace ? "replaceState" : "pushState"]({ annodockPosition: position }, "", href);
  committedHref = currentHref();
  window.dispatchEvent(new Event(NAVIGATION_EVENT));
  window.scrollTo(0, 0);
  return true;
}

export function isAppLinkClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return !event.defaultPrevented && event.button === 0
    && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey
    && !event.currentTarget.hasAttribute("target") && !event.currentTarget.hasAttribute("download");
}

export function followAppLink(event: MouseEvent<HTMLAnchorElement>): void {
  if (!isAppLinkClick(event)) return;
  event.preventDefault();
  navigateWithinApp(event.currentTarget.getAttribute("href")!);
}

/** app 화면으로 간다 — market 주소에서는 app 주소로 통째로 옮기고, app 안에서는 화면만 바꾼다. */
export function openAppPage(path: string): void {
  const app = onMarketSite() ? appSiteUrl() : "";
  if (app) window.location.assign(new URL(path, app).href);
  else navigateWithinApp(appHref(path));
}

export function navigate(path: string): void {
  window.location.assign(appHref(path));
}
