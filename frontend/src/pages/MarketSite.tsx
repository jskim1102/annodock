import { useEffect, useSyncExternalStore, type ComponentProps } from "react";

import { AccountMenu, type AppShell, ShellLayout, SiteFooter } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { getMarketLabelingCatalog, getMarketStoreCatalog, getMarketUser, logoutMarketUser, subscribeMarketUser } from "../marketSession";
import { appSiteUrl, followAppLink, getLocationSnapshot, navigateWithinApp, subscribeNavigation } from "../navigation";
import { ThemeProvider } from "../theme";
import { LabelingMarketPage } from "./LabelingMarketPage";
import { MarketPage } from "./MarketPage";

/** 공개 마켓은 앱의 화면 틀만 공유하고 계정 정보는 세션 브리지로 받는다. */
function MarketShell({ active, breadcrumb, mainClassName, children }: ComponentProps<typeof AppShell>) {
  const appUrl = appSiteUrl();
  const user = useSyncExternalStore(subscribeMarketUser, getMarketUser, getMarketUser);
  const account = user
    ? <AccountMenu user={user} onLogout={logoutMarketUser} />
    : user === null && appUrl && (
      <a className="btn btn-secondary btn-sm" href={`${new URL("/login", appUrl).href}?next=${encodeURIComponent(window.location.href)}`}>
        로그인
      </a>
    );

  const openApp = appUrl && (
    <a className="btn btn-secondary btn-sm" href={appUrl}>
      Annodock 열기 <Icon name="arrow-up-right" size={16} />
    </a>
  );
  const sidebar = (
    <>
      {user !== null && (
        <div className="ws-switcher-wrap">
          <div className="ws-switcher" aria-busy={!user}>
            <span className="ws-avatar" aria-hidden="true">{user ? "개" : "—"}</span>
            <span className="ws-label">
              <span className="ws-name">{user ? "개인" : "워크스페이스"}</span>
              <span className="ws-role">{user ? "소유자" : "불러오는 중"}</span>
            </span>
          </div>
        </div>
      )}
      <nav className="sidebar-nav" aria-label="마켓">
        <a className="sidebar-link" onClick={followAppLink} href="/market" aria-current={active === "market" ? "page" : undefined}>
          <Icon name="store" size={15} />
          데이터셋 마켓
        </a>
        <a className="sidebar-link" onClick={followAppLink} href="/labeling-market" aria-current={active === "labeling-market" ? "page" : undefined}>
          <Icon name="polygon" size={15} />
          라벨링 스튜디오
        </a>
      </nav>
    </>
  );
  return (
    <ShellLayout
      homeHref="/market"
      sidebar={sidebar}
      headerAction={openApp}
      account={account}
      footer={<SiteFooter />}
      breadcrumb={breadcrumb}
      mainClassName={mainClassName}
    >
      {children}
    </ShellLayout>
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
