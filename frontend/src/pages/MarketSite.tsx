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

/** market 헤더에 app 세션의 계정 상태를 표시한다. */
function MarketShell({ active, breadcrumb, mainClassName, children }: ComponentProps<typeof AppShell>) {
  const appUrl = appSiteUrl();
  const user = useSyncExternalStore(subscribeMarketUser, getMarketUser, getMarketUser);
  const account = user ? getAccountPresentation(user) : null;
  return (
    <div className="app-shell">
      <header className="topbar">
        <a className="topbar-brand" onClick={followAppLink} href="/market" aria-label="Annodock 마켓">
          <Brand />
        </a>
        <nav className="topbar-nav" aria-label="마켓">
          <a className="topbar-link" onClick={followAppLink} href="/market" aria-current={active === "market" ? "page" : undefined}>
            <Icon name="store" size={17} />
            데이터셋 마켓
          </a>
          <a className="topbar-link" onClick={followAppLink} href="/labeling-market" aria-current={active === "labeling-market" ? "page" : undefined}>
            <Icon name="polygon" size={17} />
            라벨링 스튜디오
          </a>
        </nav>
        <div className="topbar-end">
          {appUrl ? <a className="btn btn-secondary btn-sm" href={appUrl}>Annodock 열기<Icon name="arrow-up-right" size={16} /></a> : null}
          <ThemeToggle />
          {account && <>
            <span className="topbar-sep" aria-hidden="true" />
            {/* v3 사용자 자리: 아바타 + 이름. 로그아웃은 마켓에서 메뉴 대신 버튼 그대로 */}
            <span className="avatar market-avatar" aria-hidden="true">{account.initials}</span>
            <span className="topbar-user">{account.label}</span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={logoutMarketUser}>로그아웃</button>
          </>}
          {user === null && appUrl && <>
            <span className="topbar-sep" aria-hidden="true" />
            <a className="btn btn-ghost btn-sm" href={`${new URL("/login", appUrl).href}?next=${encodeURIComponent(window.location.href)}`}>로그인</a>
          </>}
        </div>
      </header>
      <div className="breadcrumbs">{breadcrumb}</div>
      <main className={mainClassName ? `shell-main ${mainClassName}` : "shell-main"}>{children}</main>
    </div>
  );
}

/** 마켓 두 화면은 로그인 전에도 볼 수 있다. 그 밖의 경로는 /market 으로 바꾼다. */
export function MarketSite() {
  const href = useSyncExternalStore(subscribeNavigation, getLocationSnapshot, getLocationSnapshot);
  const user = useSyncExternalStore(subscribeMarketUser, getMarketUser, getMarketUser);
  const path = new URL(href, window.location.origin).pathname.replace(/\/+$/, "") || "/";
  const known = path === "/market" || path === "/labeling-market";
  useEffect(() => {
    if (!known) navigateWithinApp("/market", true);
  }, [known]);
  return (
    <ThemeProvider>
      {path === "/market" ? <MarketPage key={user?.id ?? "public"} Shell={MarketShell} loadStore={user ? getMarketStoreCatalog : null} />
        : path === "/labeling-market" ? <LabelingMarketPage key={user?.id ?? "public"} Shell={MarketShell} loadStudio={user ? getMarketLabelingCatalog : null} />
        : null}
    </ThemeProvider>
  );
}
