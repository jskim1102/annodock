import { useEffect, useState } from "react";

import { getLabelingMarketListings, getLabelingMarketPreview, type LabelingListing } from "../api/client";

import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";


export function LabelingMarketPage({ Shell = AppShell }: { Shell?: typeof AppShell } = {}) {
  const [catalog, setCatalog] = useState<LabelingListing[]>([]);
  const [phase, setPhase] = useState<"loading" | "ready" | "error">("loading");
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [previews, setPreviews] = useState<Record<number, string>>({});
  useEffect(() => {
    let alive = true;
    const controller = new AbortController();
    const urls: string[] = [];
    setPhase("loading");
    setPreviews({});
    void getLabelingMarketListings(controller.signal).then(({ listings }) => {
      if (!alive) return;
      setCatalog(listings);
      setPhase("ready");
      for (const listing of listings) {
        if (listing.preview_count === 0) continue;
        void getLabelingMarketPreview(listing.id, 0, controller.signal).then(blob => {
          if (!alive) return;
          const url = URL.createObjectURL(blob);
          urls.push(url);
          setPreviews(current => ({ ...current, [listing.id]: url }));
        }).catch(() => { /* Keep the card usable when its preview is unavailable. */ });
      }
    }).catch((reason: unknown) => {
      if (!alive) return;
      setError(reason instanceof Error ? reason.message : "라벨링 항목을 불러오지 못했습니다.");
      setPhase("error");
    });
    return () => {
      alive = false;
      controller.abort();
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [reload]);
  const [search, setSearch] = useState("");
  const query = search.trim();
  const normalizedQuery = query.toLowerCase();
  const datasets = catalog.filter(dataset => (
    `${dataset.title} ${dataset.description} ${dataset.seller_name} ${dataset.label_type === "bbox" ? "박스" : "다각형"}`.toLowerCase().includes(normalizedQuery)
  ));
  const summary = query
    ? `‘${query}’ 검색 결과 ${datasets.length}개`
    : `공개된 라벨링 항목 ${datasets.length}개`;

  return (
    <Shell active="labeling-market" breadcrumb="라벨링 스튜디오" mainClassName="market-page">
      <div className="page-heading-row market-heading">
        <div className="market-title">
          <h1>라벨링 스튜디오</h1>
          <p aria-live="polite">{summary}</p>
        </div>
        <label className="search-field market-search">
          <Icon name="search" size={15} />
          <span className="sr-only">라벨링 항목 검색</span>
          <input
            type="search"
            placeholder="지게차, 화재, 토마토…"
            autoComplete="off"
            value={search}
            onChange={event => setSearch(event.currentTarget.value)}
          />
        </label>
      </div>
      {phase === "loading" ? <p role="status">라벨링 항목을 불러오는 중…</p> : null}
      {phase === "error" ? <div role="alert" className="error-text">{error} <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReload(value => value + 1)}>다시 시도</button></div> : null}
      <div className="market-grid" aria-label="라벨링 항목 목록">
        {phase === "ready" ? datasets.map(dataset => (
          <article className="card market-item" key={dataset.id}>
            {!previews[dataset.id] ? <div className="market-thumb" aria-hidden={true} /> : null}
            <img
              className="market-thumb"
              src={previews[dataset.id]}
              hidden={!previews[dataset.id]}
              width={736}
              height={322}
              alt=""
              aria-hidden={true}
            />
            <div className="market-item-body">
              <h3>{dataset.title}</h3>
              <p className="market-item-meta">
                <span>{dataset.image_count.toLocaleString("ko-KR")}장 · {dataset.label_type === "bbox" ? "박스" : "다각형"}</span>
              </p>
              <p className="market-seller">{dataset.seller_name}</p>
              {dataset.description ? <p className="labeling-market-description">{dataset.description}</p> : null}
            </div>
          </article>
        )) : null}
      </div>
      <div className="empty market-empty" hidden={phase !== "ready" || datasets.length > 0}>{catalog.length === 0 ? "아직 공개된 라벨링 항목이 없습니다." : "검색 결과가 없어요"}</div>
    </Shell>
  );
}
