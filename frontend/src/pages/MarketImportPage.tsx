import { useEffect, useState, type FormEvent } from "react";

import {
  getMarketListings,
  getProjects,
  importMarketListing,
  invalidateStorageQuotaCache,
  type MarketListing,
  type ProjectRow,
} from "../api/client";
import { AppShell } from "../components/AppShell";
import { SelectMenu } from "../components/SelectMenu";
import { appHref, followAppLink, navigateWithinApp } from "../navigation";

const kindLabel = { bbox: "박스", polygon: "다각형" } as const;

// 결제를 마친 마켓 데이터셋을 지금 워크스페이스의 프로젝트로 가져온다 — 있던 프로젝트에 넣거나, 새 프로젝트를 만들어 넣는다.
export function MarketImportPage({ listingId }: { listingId: number }) {
  // undefined = 불러오는 중, null = 없는 데이터셋
  const [listing, setListing] = useState<MarketListing | null>();
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [mode, setMode] = useState<"existing" | "new">("new");
  const [projectId, setProjectId] = useState("");
  const [name, setName] = useState("");
  const [datasetName, setDatasetName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    let alive = true;
    void Promise.all([getMarketListings(), getProjects()]).then(([market, mine]) => {
      if (!alive) return;
      const found = market.listings.find(item => item.id === listingId) ?? null;
      // 라벨 종류가 다른 프로젝트에는 넣을 수 없다.
      const usable = found ? mine.items.filter(project => project.label_type === found.label_type) : [];
      setListing(found);
      setProjects(usable);
      setName(found?.title ?? "");
      setDatasetName(found?.title ?? "");
      if (usable.length) { setMode("existing"); setProjectId(String(usable[0].id)); }
    }).catch((reason: unknown) => {
      if (!alive) return;
      setListing(null);
      setError(reason instanceof Error ? reason.message : "데이터셋을 불러오지 못했습니다.");
    });
    return () => { alive = false; };
  }, [listingId]);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!listing || busy) return;
    setBusy(true);
    setError("");
    const target = mode === "existing" ? { project_id: Number(projectId) } : { project_name: name.trim() };
    void importMarketListing(listing.id, { ...target, dataset_name: datasetName.trim() })
      .then(() => {
        invalidateStorageQuotaCache();
        navigateWithinApp(appHref("/projects"));
      })
      .catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : "가져오지 못했습니다.");
        setBusy(false);
      });
  };

  return (
    <AppShell active="market" breadcrumb="데이터셋 마켓 / 가져오기" mainClassName="market-import-page">
      <div className="page-heading-row"><h1>내 프로젝트로 가져오기</h1></div>
      {listing === undefined ? <p role="status">데이터셋을 불러오는 중…</p> : null}
      {listing === null ? <div className="empty" role="alert">
        {error || "데이터셋을 찾을 수 없습니다."} <a onClick={followAppLink} href={appHref("/market")}>마켓으로 돌아가기</a>
      </div> : null}
      {listing ? <form className="card market-import" onSubmit={submit}>
        <div className="market-import-item">
          <b>{listing.title}</b>
          <span>{listing.image_count.toLocaleString("ko-KR")}장 · {kindLabel[listing.label_type]}</span>
        </div>
        <div className="field">
          <span className="field-label">가져올 곳</span>
          <div className="seg" role="group" aria-label="가져올 곳">
            <button className="seg-opt" type="button" aria-pressed={mode === "existing"} disabled={busy || !projects.length}
              onClick={() => setMode("existing")}>기존 프로젝트</button>
            <button className="seg-opt" type="button" aria-pressed={mode === "new"} disabled={busy}
              onClick={() => setMode("new")}>새 프로젝트</button>
          </div>
          {!projects.length ? <p className="hint">{kindLabel[listing.label_type]} 프로젝트가 아직 없어 새 프로젝트로 가져옵니다.</p> : null}
        </div>
        {mode === "existing" ? <div className="field">
          <label htmlFor="market-import-project">프로젝트</label>
          <SelectMenu id="market-import-project" value={projectId} disabled={busy} onChange={setProjectId}
            options={projects.map(project => ({ value: String(project.id), label: project.name }))} />
          <p className="hint">라벨 종류가 {kindLabel[listing.label_type]}인 프로젝트만 고를 수 있습니다. 없는 클래스는 프로젝트에 추가됩니다.</p>
        </div> : <div className="field">
          <label htmlFor="market-import-name">프로젝트명</label>
          <input className="input" id="market-import-name" value={name} maxLength={255} disabled={busy}
            placeholder="프로젝트 이름 입력" onChange={event => setName(event.target.value)} />
        </div>}
        <div className="field">
          <label htmlFor="market-import-dataset">데이터셋명</label>
          <input className="input" id="market-import-dataset" value={datasetName} maxLength={255} disabled={busy}
            placeholder="데이터셋 이름 입력" onChange={event => setDatasetName(event.target.value)} />
        </div>
        {error ? <div className="banner banner-danger" role="alert">{error}</div> : null}
        <div className="market-import-actions">
          <a className="btn btn-secondary" onClick={followAppLink} href={appHref("/market")}>취소</a>
          <button className="btn btn-primary" type="submit" disabled={busy || !datasetName.trim() || (mode === "existing" ? !projectId : !name.trim())}>
            {busy ? "가져오는 중…" : "가져오기"}
          </button>
        </div>
      </form> : null}
    </AppShell>
  );
}
