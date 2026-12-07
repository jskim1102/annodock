import { AppShell } from "../components/AppShell";

/** 오픈 데이터셋 — 공개 데이터셋(COCO 등)을 내려받는 자리. 지금은 틀만 있다. */
export function OpenDatasetsPage({ Shell = AppShell }: { Shell?: typeof AppShell } = {}) {
  return (
    <Shell active="open-datasets" breadcrumb="오픈 데이터셋" mainClassName="market-page">
      <div className="page-heading-row market-heading">
        <div className="market-title">
          <h1>오픈 데이터셋</h1>
          <p>공개 데이터셋을 내려받는 곳</p>
        </div>
      </div>
      <div className="empty market-empty">아직 올라온 오픈 데이터셋이 없습니다.</div>
    </Shell>
  );
}
