import { Component, lazy, StrictMode, Suspense, type ReactNode } from "react";
import { createRoot } from "react-dom/client";

import { marketOrigin, marketSiteUrl, onMarketSite } from "./navigation";
import { startSessionBridge } from "./sessionBridge";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/app.css";

const App = lazy(() => import("./App").then(m => ({ default: m.App })));
const MarketSite = lazy(() => import("./pages/MarketSite").then(m => ({ default: m.MarketSite })));

class PageBoundary extends Component<{ children: ReactNode }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (this.state.failed) return (
      <main className="not-found">
        <p role="alert">화면을 불러오지 못했습니다.</p>
        <button className="btn btn-primary" onClick={() => window.location.reload()}>다시 불러오기</button>
      </main>
    );
    return this.props.children;
  }
}

const root = document.getElementById("root");
if (!root) {
  throw new Error("root element is missing");
}

// app 주소로 온 마켓 경로는 market 주소로 보낸다. market 주소는 로그인 가드가 없는 마켓 화면만 그린다.
const away = marketSiteUrl(window.location.pathname);
if (away) {
  window.location.replace(away);
} else if (!onMarketSite() && window.location.pathname === "/session-bridge") {
  const target = marketOrigin();
  if (window.parent !== window && target) startSessionBridge(target);
} else {
  createRoot(root).render(
    <StrictMode>
      <PageBoundary>
        <Suspense fallback={<main className="not-found" role="status">불러오는 중…</main>}>
          {onMarketSite() ? <MarketSite /> : <App />}
        </Suspense>
      </PageBoundary>
    </StrictMode>,
  );
}
