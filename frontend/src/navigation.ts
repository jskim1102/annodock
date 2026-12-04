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

export function navigate(path: string): void {
  window.location.assign(appHref(path));
}
