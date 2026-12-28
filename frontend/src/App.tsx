import { Fragment, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";

import { AppShell, useAdminNavigation } from "./components/AppShell";
import { AuthCard, LoginPage, OAuthCallbackPage, PasswordResetPage, SignupPage, VerifyEmailPage } from "./pages/AuthPages";
import {
  AdminMarketPage, AdminPage, AutoLabelPage, AutoLabelReview, InviteAcceptPage, LabelingMarketPage, LabelingReviewPage,
  LabelingWorkPage, MarketPage, MarketRunPage, MarketTestPage, MembersPage, MyWorkPage, ProjectsPage, RunDetailPage, RunsPage, TrainPage, UploadPage, ViewerPage,
} from "./pages/lazyPages";
import { appHref, followAppLink, getLocationSnapshot, navigateWithinApp, subscribeNavigation } from "./navigation";
import { AuthApiError, getCurrentUser, refreshAuthSession } from "./api/auth";
import { getAuthSnapshot, setAuthSession, useAuthSession } from "./store/auth";
import { dismissWorkspaceMessage, getWorkspaceSnapshot, initializeWorkspaces, resetWorkspaces, selectKnownWorkspace, useWorkspace } from "./store/workspace";
import { resetAdminProbe } from "./utils/adminAccess";
import { SessionGuard } from "./components/SessionGuard";
import { ThemeProvider } from "./theme";
import { MarketImportPage } from "./pages/MarketImportPage";

type RouteSection = ComponentProps<typeof AppShell>["active"] | "viewer" | "invite";
type AppRoute = { section?: RouteSection; page: ReactNode };

function LoadingFrame({ section, placeholder, children }: {
  section: RouteSection; placeholder?: "loading" | "error"; children: ReactNode;
}) {
  if (section === "viewer") return <main className="not-found">{children}</main>;
  if (section === "invite") return <AuthCard className="invite-accept-card">{children}</AuthCard>;
  return <AppShell active={section} breadcrumb="" workspacePlaceholder={placeholder}>{children}</AppShell>;
}

function Screen() {
  const href = useSyncExternalStore(subscribeNavigation, getLocationSnapshot, getLocationSnapshot);
  const location = new URL(href, window.location.origin);
  const [roleMessage, setRoleMessage] = useState<string | null>(null);
  const [accountError, setAccountError] = useState<string | null>(null);
  const [accountRetry, setAccountRetry] = useState(0);
  const path = location.pathname.replace(/\/+$/, "") || "/";
  const session = useAuthSession();
  const authenticated = Boolean(session.needsLogin || session.accessToken);
  // auth-service currently sends reset emails to /reset?token=... while the
  // public product route is /password-reset. Accept both without exposing a
  // second navigation link or changing the read-only auth module.
  const passwordResetPath = path === "/password-reset" || path === "/reset";
  const publicPath = path === "/"
    || path === "/login"
    || path === "/signup"
    || path === "/verify-email"
    || passwordResetPath
    || path === "/auth/callback";
  const route = matchRoute(path, location.searchParams);
  const { section } = route;
  const adminRoute = section === "admin" || section === "admin-market";
  const checkAdmin = path === "/" || (!publicPath && (!section || adminRoute));
  const verdict = useAdminNavigation(authenticated && checkAdmin);

  useEffect(() => {
    if (authenticated || publicPath) return;
    const next = `${window.location.pathname}${window.location.search}${window.location.hash}`;
    window.location.replace(appHref(`/login?next=${encodeURIComponent(next)}`));
  }, [authenticated, publicPath]);

  useEffect(() => {
    if (!authenticated) {
      resetWorkspaces();
      resetAdminProbe();
    }
  }, [authenticated]);
  useEffect(() => {
    if (!authenticated || session.user || !session.accessToken) return;
    let alive = true;
    const token = session.accessToken;
    setAccountError(null);
    void (async () => {
      try {
        const user = await getCurrentUser(token);
        const current = getAuthSnapshot();
        if (alive && current.accessToken === token) {
          setAuthSession({ access_token: token }, user);
        }
      } catch (error: unknown) {
        if (!alive) return;
        if (error instanceof AuthApiError && error.status === 401) {
          try {
            await refreshAuthSession(token);
            // The token change starts a fresh account lookup in this effect.
            return;
          } catch (refreshError: unknown) {
            if (alive) setAccountError(refreshError instanceof Error ? refreshError.message : "계정 정보를 불러오지 못했어요.");
          }
        } else {
          setAccountError(error instanceof Error ? error.message : "계정 정보를 불러오지 못했어요.");
        }
      }
    })();
    return () => { alive = false; };
  }, [authenticated, session.user, session.accessToken, accountRetry]);
  useEffect(() => {
    const onRoleError = (event: Event) => setRoleMessage((event as CustomEvent<string>).detail);
    window.addEventListener("annodock:role-error", onRoleError);
    return () => window.removeEventListener("annodock:role-error", onRoleError);
  }, []);

  useEffect(() => {
    if (path === "/" && authenticated && verdict === true) {
      navigateWithinApp(appHref("/admin"), true);
    }
  }, [path, authenticated, verdict]);

  if (!authenticated && !publicPath) return null;

  if (path === "/" && !authenticated) return <LoginPage />;
  if (path === "/login") return <LoginPage />;
  if (path === "/signup") return <SignupPage />;
  if (path === "/verify-email") return <VerifyEmailPage />;
  if (passwordResetPath) return <PasswordResetPage />;
  if (path === "/auth/callback") return <OAuthCallbackPage />;

  if (!session.user) return <LoadingFrame section={section} placeholder={accountError ? "error" : "loading"}>{accountError
    ? <><p role="alert">{accountError}</p><button className="btn btn-secondary" type="button" onClick={() => { setAccountError(null); setAccountRetry(value => value + 1); }}>다시 시도</button></>
    : <p role="status">계정 정보를 불러오는 중…</p>}</LoadingFrame>;
  const requestedId = location.searchParams.get("ws");
  return <>
    <SessionGuard session={session} />
    <WorkspaceScreen key={session.user.id} userId={session.user.id} requestedId={requestedId} section={section}
      waitingForAdmin={checkAdmin && (verdict === null || (path === "/" && verdict === true))}>
      {adminRoute && verdict === false ? <NotFound /> : route.page}
    </WorkspaceScreen>
    {roleMessage && <div className="toast workspace-toast" role="alert">{roleMessage}<button className="toast-action" onClick={() => setRoleMessage(null)}>닫기</button></div>}
  </>;
}

function WorkspaceScreen({ userId, requestedId, section, waitingForAdmin, children }: {
  userId: number; requestedId: string | null; section: RouteSection; waitingForAdmin: boolean; children: ReactNode;
}) {
  const workspace = useWorkspace();
  const [resolved, setResolved] = useState<{ id: string | null; error: boolean } | null>(null);
  const [retry, setRetry] = useState(0);
  useLayoutEffect(() => {
    if (selectKnownWorkspace(userId, requestedId)) {
      setResolved({ id: requestedId, error: false });
      return;
    }
    let alive = true;
    setResolved(null);
    void initializeWorkspaces(userId, requestedId).then(() => {
      if (alive) {
        setResolved({ id: requestedId, error: getWorkspaceSnapshot().status === "error" });
      }
    });
    return () => { alive = false; };
  }, [userId, requestedId, retry]);
  const ready = resolved?.id === requestedId && workspace.userId === userId;
  if (ready && resolved.error) return <LoadingFrame section={section} placeholder="error">
    <p role="alert">{workspace.error}</p><button className="btn btn-secondary" type="button" onClick={() => setRetry(value => value + 1)}>다시 시도</button>
  </LoadingFrame>;
  if (ready && workspace.notFound) return <NotFound clearWorkspaceQuery />;
  if (!ready || !workspace.active || waitingForAdmin) return <LoadingFrame section={section} placeholder={ready && workspace.active ? undefined : "loading"}>
    <p role="status">{waitingForAdmin ? "계정 정보를 불러오는 중…" : "워크스페이스를 불러오는 중…"}</p>
  </LoadingFrame>;
  return <>
    <Fragment key={workspace.active.id}>{children}</Fragment>
    {workspace.message && <div className="toast workspace-toast" role="status">{workspace.message}<button className="toast-action" onClick={dismissWorkspaceMessage}>닫기</button></div>}
  </>;
}

function matchRoute(path: string, search: URLSearchParams): AppRoute {
  if (path === "/" || path === "/projects" || path === "/datasets") return { section: "projects", page: <ProjectsPage /> };
  if (path === "/projects/new") return { section: "projects", page: <ProjectsPage key="new" initialDialogOpen /> };
  // 설정 · 검수 목록은 v3 부터 셸 화면이다 — 로딩 틀도 셸로 (검수 화면만 셸 없는 전용 다크)
  if (path === "/auto-labeling") return { section: "projects", page: <AutoLabelPage /> };
  if (path === "/auto-labeling/new") {
    const ids = search.get("dataset_ids") ?? "";
    return { section: "projects", page: <AutoLabelPage key={ids} datasetIds={ids} /> };
  }
  const reviewMatch = path.match(/^\/auto-labeling\/([1-9]\d*)$/);
  if (reviewMatch && Number.isSafeInteger(Number(reviewMatch[1]))) {
    return { section: "viewer", page: <AutoLabelReview key={reviewMatch[1]} jobId={Number(reviewMatch[1])} /> };
  }
  if (path === "/upload") return { section: "projects", page: <UploadPage key={search.get("project_id")} /> };
  if (path === "/admin") return { section: "admin", page: <AdminPage /> };
  if (path === "/admin/market") return { section: "admin-market", page: <AdminMarketPage inspectPath={search.get("inspect")} tab={search.get("tab") === "dataset" ? "dataset" : undefined} /> };
  // 상품 줄의 학습 결과 — 그 상품의 모델 run 을 AI 학습 상세와 같은 화면으로 연다
  const marketRun = path.match(/^\/admin\/market\/training\/([1-9]\d{0,8})$/);
  if (marketRun) return { section: "admin-market", page: <MarketRunPage key={marketRun[1]} listingId={Number(marketRun[1])} /> };
  // 라벨링 검수 — 마켓 관리 옆 화면 (막대에서는 마켓 관리가 켜진다)
  if (path === "/admin/labeling-review") return { section: "admin-market", page: <LabelingReviewPage /> };
  if (path === "/labeling-work") return { section: "labeling-work", page: <MyWorkPage /> };
  const workMatch = path.match(/^\/labeling-work\/([1-9]\d{0,8})$/);
  // 라벨링 화면은 편집기와 같은 전용 화면이다. ?task= 는 내 작업에서 고른 그림을 연다
  if (workMatch) {
    const task = Number(search.get("task"));
    const taskId = Number.isSafeInteger(task) && task > 0 ? task : null;
    return { section: "viewer", page: <LabelingWorkPage key={`${workMatch[1]}:${taskId}`} listingId={Number(workMatch[1])} taskId={taskId} /> };
  }
  if (path === "/members") return { section: "members", page: <MembersPage /> };
  if (path === "/market") return { section: "market", page: <MarketPage /> };
  const trialMatch = path.match(/^\/market\/test\/(\d{1,9})$/);
  if (trialMatch) return { section: "projects", page: <MarketTestPage key={trialMatch[1]} listingId={Number(trialMatch[1])} /> };
  if (path === "/labeling-market") return { section: "labeling-market", page: <LabelingMarketPage /> };
  const importMatch = path.match(/^\/market\/import\/(\d{1,9})$/);
  // 산 데이터셋을 내 프로젝트로 가져오는 화면 — 막대에서는 프로젝트 탭이 켜진다 (v3 19)
  if (importMatch) return { section: "projects", page: <MarketImportPage key={importMatch[1]} listingId={Number(importMatch[1])} /> };
  const inviteMatch = path.match(/^\/invites\/([^/]+)$/);
  if (inviteMatch) return { section: "invite", page: <InviteAcceptPage token={inviteMatch[1]} /> };
  const datasetMatch = path.match(/^\/datasets\/(\d+)\/(viewer|train)$/);
  if (datasetMatch) {
    const datasetId = Number(datasetMatch[1]);
    if (Number.isSafeInteger(datasetId) && datasetId > 0) {
      if (datasetMatch[2] === "viewer") return { section: "viewer", page: <ViewerPage key={datasetId} datasetId={datasetId} /> };
      // ?with=15,19 — 함께 학습할 나머지 데이터셋
      const extra = [...new Set((search.get("with") ?? "").split(",").map(Number))]
        .filter((id) => Number.isSafeInteger(id) && id > 0 && id !== datasetId);
      return { section: "projects", page: <TrainPage key={`${datasetId}:${extra.join(",")}`} datasetId={datasetId} extraDatasetIds={extra} /> };
    }
  }
  if (path === "/runs") return { section: "runs", page: <RunsPage /> };
  const runMatch = path.match(/^\/runs\/(\d+)$/);
  if (runMatch) return { section: "runs", page: <RunDetailPage key={runMatch[1]} runId={Number(runMatch[1])} /> };
  return { page: <NotFound /> };
}

function NotFound({ clearWorkspaceQuery = false }: { clearWorkspaceQuery?: boolean }) {
  return (
    <main className="not-found">
      <h1>페이지를 찾을 수 없습니다</h1>
      <a onClick={followAppLink} href={clearWorkspaceQuery ? "/projects" : appHref("/projects")}>프로젝트로 돌아가기</a>
    </main>
  );
}

export function App() {
  return <ThemeProvider><Screen /></ThemeProvider>;
}
