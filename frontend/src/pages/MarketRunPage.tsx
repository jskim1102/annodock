import { useEffect, useState } from "react";

import { getMarketRuns, type MarketRun } from "../api/training";
import { AppShell } from "../components/AppShell";
import { appHref, followAppLink } from "../navigation";
import { RunDetailPage } from "./RunDetailPage";

const ACTIVE = new Set(["queued", "running", "canceling"]);

/** 마켓 관리 › 상품 줄의 학습 결과. 그 상품의 모델 run 을 AI 학습 상세와 같은 화면으로 연다 (다시 학습 중이면 그 run). */
export function MarketRunPage({ listingId }: { listingId: number }) {
  const [state, setState] = useState<{ run?: MarketRun; error?: string } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    void getMarketRuns(controller.signal).then(({ items }) => {
      const runs = items.filter(run => run.listing_id === listingId);
      setState({ run: runs.find(run => ACTIVE.has(run.state)) ?? runs.find(run => run.state === "done") });
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setState({ error: reason instanceof Error ? reason.message : "학습 결과를 불러오지 못했습니다." });
    });
    return () => controller.abort();
  }, [listingId]);

  if (state?.run) return <RunDetailPage runId={state.run.id} marketWorkspaceId={state.run.workspace_id} />;
  return (
    <AppShell active="admin-market" mainClassName="run-detail">
      {state === null ? <p role="status">학습 결과를 불러오는 중…</p>
        : <p role={state.error ? "alert" : undefined}>{state.error ?? "이 상품은 아직 학습한 모델이 없습니다."}</p>}
      <a className="btn btn-ghost" href={appHref("/admin/market?tab=dataset")} onClick={followAppLink}>마켓 관리로 돌아가기</a>
    </AppShell>
  );
}
