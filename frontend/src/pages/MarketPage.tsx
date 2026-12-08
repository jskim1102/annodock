import { useEffect, useState } from "react";

import { getMarketListings, getMarketPreview, type MarketListing } from "../api/client";

import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";

function fieldLabel(field: string) {
  return field.replace(/^\[\d+\]_/, "");
}

export function MarketPage({ Shell = AppShell }: { Shell?: typeof AppShell } = {}) {
  const [fields, setFields] = useState<string[]>([]);
  const [catalog, setCatalog] = useState<MarketListing[]>([]);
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
    void getMarketListings(controller.signal).then(({ listings, fields = [] }) => {
      if (!alive) return;
      setFields(fields);
      setCatalog(listings);
      setPhase("ready");
      for (const listing of listings) {
        if (listing.preview_count === 0) continue;
        void getMarketPreview(listing.id, 0, controller.signal).then(blob => {
          if (!alive) return;
          const url = URL.createObjectURL(blob);
          urls.push(url);
          setPreviews(current => ({ ...current, [listing.id]: url }));
        }).catch(() => { /* Keep the card usable when its preview is unavailable. */ });
      }
    }).catch((reason: unknown) => {
      if (!alive) return;
      setError(reason instanceof Error ? reason.message : "상품 목록을 불러오지 못했습니다.");
      setPhase("error");
    });
    return () => {
      alive = false;
      controller.abort();
      urls.forEach(url => URL.revokeObjectURL(url));
    };
  }, [reload]);
  const [field, setField] = useState("전체");
  const [search, setSearch] = useState("");
  const query = search.trim();
  const normalizedQuery = query.toLowerCase();
  const datasets = catalog.filter(dataset => (
    (field === "전체" || dataset.field === field)
    && `${dataset.title} ${dataset.class_names.join(" ")} ${dataset.field} ${dataset.seller_name}`.toLowerCase().includes(normalizedQuery)
  ));
  const summary = query
    ? `‘${query}’ 검색 결과 ${datasets.length}개`
    : field === "전체"
      ? `등록된 데이터셋 ${datasets.length}개`
      : `${fieldLabel(field)} 데이터셋 ${datasets.length}개`;

  return (
    <Shell active="market" breadcrumb="데이터셋 마켓" mainClassName="market-page">
      <div className="page-heading-row market-heading">
        <div className="market-title">
          <h1>데이터셋 마켓</h1>
          <p aria-live="polite">{summary}</p>
        </div>
        <label className="search-field market-search">
          <Icon name="search" size={15} />
          <span className="sr-only">데이터셋 검색</span>
          <input
            type="search"
            placeholder="지게차, 화재, 토마토…"
            autoComplete="off"
            value={search}
            onChange={event => setSearch(event.currentTarget.value)}
          />
        </label>
      </div>
      <div className="market-filter" role="group" aria-label="분야">
        {["전체", ...fields].map(item => (
          <button className="chip" type="button" key={item} aria-pressed={field === item} onClick={() => setField(item)}>
            {fieldLabel(item)}
          </button>
        ))}
      </div>
      {phase === "loading" ? <p role="status">데이터셋을 불러오는 중…</p> : null}
      {phase === "error" ? <div role="alert" className="error-text">{error} <button type="button" className="btn btn-ghost btn-sm" onClick={() => setReload(value => value + 1)}>다시 시도</button></div> : null}
      <div className="market-grid" aria-label="데이터셋 목록">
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
                <span>{dataset.image_count.toLocaleString("ko-KR")}장 · {dataset.label_type}</span>
                <b className="mono">{dataset.price != null && dataset.price > 0 && dataset.price % 10000 === 0 ? `${dataset.price / 10000}만 원` : `${(dataset.price ?? 0).toLocaleString("ko-KR")}원`}</b>
              </p>
              <p className="market-seller">{dataset.seller_name}</p>
            </div>
          </article>
        )) : null}
      </div>
      <div className="empty market-empty" hidden={phase !== "ready" || datasets.length > 0}>{catalog.length === 0 ? "아직 등록된 데이터셋이 없습니다" : "검색 결과가 없어요"}</div>
    </Shell>
  );
}
