import { logoutCurrentSession } from "./api/auth";
import { getAuthSnapshot, subscribeAuth } from "./store/auth";

export function startSessionBridge(target: string): void {
  let ready = false;
  const report = () => window.parent.postMessage({
    type: "annodock:session",
    user: getAuthSnapshot().user,
  }, target);

  window.addEventListener("message", event => {
    if (event.origin !== target || event.source !== window.parent) return;
    if (event.data?.type === "annodock:whoami") {
      ready = true;
      report();
    } else if (event.data?.type === "annodock:logout") {
      ready = true;
      void logoutCurrentSession().catch(() => {});
    }
  });
  subscribeAuth(() => { if (ready) report(); });
}
