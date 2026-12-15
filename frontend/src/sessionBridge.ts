import { logoutCurrentSession } from "./api/auth";
import { getLabelingStudioCatalog, getStoreCatalog } from "./api/client";
import { getAuthSnapshot, subscribeAuth } from "./store/auth";

export function startSessionBridge(target: string): void {
  let ready = false;
  const signedInUser = () => {
    const session = getAuthSnapshot();
    return session.needsLogin ? null : session.user;
  };
  const report = () => window.parent.postMessage({
    type: "annodock:session",
    user: signedInUser(),
  }, target);

  window.addEventListener("message", event => {
    if (event.origin !== target || event.source !== window.parent) return;
    if (event.data?.type === "annodock:whoami") {
      ready = true;
      report();
    } else if (event.data?.type === "annodock:logout") {
      ready = true;
      void logoutCurrentSession().catch(() => {});
    } else if ((event.data?.type === "annodock:store-catalog" || event.data?.type === "annodock:labeling-catalog") && event.ports[0]) {
      const port = event.ports[0];
      const userId = event.data.userId;
      const loadCatalog = event.data.type === "annodock:labeling-catalog" ? getLabelingStudioCatalog : getStoreCatalog;
      const sameUser = () => typeof userId === "number" && signedInUser()?.id === userId;
      const read = async () => {
        try {
          const catalog = sameUser() ? await loadCatalog() : null;
          port.postMessage({ catalog: sameUser() ? catalog : null });
        } catch {
          port.postMessage({ error: "NAS 마켓 목록을 불러오지 못했습니다." });
        } finally {
          port.close();
        }
      };
      void read();
    }
  });
  subscribeAuth(() => { if (ready) report(); });
}
