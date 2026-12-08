import { useEffect, useSyncExternalStore, type ComponentProps } from "react";

import { AppShell, Brand } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { ThemeToggle } from "../components/ThemeToggle";
import { getMarketLabelingCatalog, getMarketStoreCatalog, getMarketUser, logoutMarketUser, subscribeMarketUser } from "../marketSession";
import { appSiteUrl, followAppLink, getLocationSnapshot, navigateWithinApp, subscribeNavigation } from "../navigation";
import { ThemeProvider } from "../theme";
import { getAccountPresentation } from "../utils/accountPresentation";
import { LabelingMarketPage } from "./LabelingMarketPage";
import { MarketPage } from "./MarketPage";
import { OpenDatasetsPage } from "./OpenDatasetsPage";

/** market 헤더에 app 세션의 계정 상태를 표시한다. */
function MarketShell({ active, breadcrumb, mainClassName, children }: ComponentProps<typeof AppShell>) {
  const appUrl = appSiteUrl();
  const user = useSyncExternalStore(subscribeMarketUser, getMarketUser, getMarketUser);
  return (
    <div className="app-shell">
      <aside className="sidebar">
        <a className="sidebar-brand" onClick={followAppLink} href="/market" aria-label="Annodock 마켓">
          <Brand inverse />
        </a>
        <nav className="sidebar-nav" aria-label="마켓">
          <a className="sidebar-link" onClick={followAppLink} href="/market" aria-current={active === "market" ? "page" : undefined}>
            <Icon name="store" size={15} />
            데이터셋 마켓
          </a>
          <a className="sidebar-link" onClick={followAppLink} href="/labeling-market" aria-current={active === "labeling-market" ? "page" : undefined}>
            <Icon name="polygon" size={15} />
            라벨링 스튜디오
          </a>
          <a className="sidebar-link" onClick={followAppLink} href="/open-datasets" aria-current={active === "open-datasets" ? "page" : undefined}>
            <Icon name="download" size={15} />
            오픈 데이터셋
          </a>
        </nav>
      </aside>
      <div className="shell-content">
        <header className="shell-header">
          <div className="breadcrumbs">{breadcrumb}</div>
          <div className="header-actions">
            {appUrl ? <a className="btn btn-ghost btn-sm" href={appUrl}>Annodock 열기</a> : null}
            {user && <>
              <span>{getAccountPresentation(user).label}</span>
              <button type="button" className="btn btn-ghost btn-sm" onClick={logoutMarketUser}>로그아웃</button>
            </>}
            {user === null && appUrl && <a className="btn btn-ghost btn-sm" href={`${new URL("/login", appUrl).href}?next=${encodeURIComponent(window.location.href)}`}>로그인</a>}
            <ThemeToggle />
          </div>
        </header>
        <main className={mainClassName ? `shell-main ${mainClassName}` : "shell-main"}>{children}</main>
      </div>
    </div>
  );
}

/** 마켓 세 화면은 로그인 전에도 볼 수 있다. 그 밖의 경로는 /market 으로 바꾼다. */
export function MarketSite() {
  const href = useSyncExternalStore(subscribeNavigation, getLocationSnapshot, getLocationSnapshot);
  const user = useSyncExternalStore(subscribeMarketUser, getMarketUser, getMarketUser);
  const path = new URL(href, window.location.origin).pathname.replace(/\/+$/, "") || "/";
  const known = path === "/market" || path === "/labeling-market" || path === "/open-datasets";
  useEffect(() => {
    if (!known) navigateWithinApp("/market", true);
  }, [known]);
  return (
    <ThemeProvider>
      {path === "/market" ? <MarketPage key={user?.id ?? "public"} Shell={MarketShell} loadStore={user ? getMarketStoreCatalog : null} />
        : path === "/labeling-market" ? <LabelingMarketPage key={user?.id ?? "public"} Shell={MarketShell} loadStudio={user ? getMarketLabelingCatalog : null} />
        : path === "/open-datasets" ? <OpenDatasetsPage Shell={MarketShell} /> : null}
    </ThemeProvider>
  );
}
