import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { marketOrigin, marketSiteUrl, onMarketSite } from "./navigation";
import { MarketSite } from "./pages/MarketSite";
import { startSessionBridge } from "./sessionBridge";
import "./styles/tokens.css";
import "./styles/base.css";
import "./styles/app.css";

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
      {onMarketSite() ? <MarketSite /> : <App />}
    </StrictMode>,
  );
}
