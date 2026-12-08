import { useState } from "react";

import { getMarketListings, getMarketPreview, getStoreCatalog, type MarketCard, type MarketCatalog } from "../api/client";

import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { useMarketCatalog } from "../utils/useMarketCatalog";

function fieldLabel(field: string) {
  return field.replace(/^\[\d+\]_/, "");
}

function priceLabel(price: number | null) {
  if (price == null) return "가격 미정";
  if (price > 0 && price % 10000 === 0) return `${price / 10000}만 원`;
  return `${price.toLocaleString("ko-KR")}원`;
}

export function MarketPage({ Shell = AppShell, loadStore = getStoreCatalog }: {
  Shell?: typeof AppShell;
  loadStore?: ((signal: AbortSignal) => Promise<MarketCatalog | null>) | null;
} = {}) {
  const { catalog, fields, previews, phase, error, retry } = useMarketCatalog<MarketCard>(
    getMarketListings, loadStore, getMarketPreview, "데이터셋",
  );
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
      ? `${catalog.some(item => item.status === "unlisted" || item.status === "draft") ? "데이터셋" : "등록된 데이터셋"} ${datasets.length}개`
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
      {phase !== "loading" && error ? <div role="alert" className="error-text">{error} <button type="button" className="btn btn-ghost btn-sm" onClick={retry}>다시 시도</button></div> : null}
      <div className="market-grid" aria-label="데이터셋 목록">
        {phase === "ready" ? datasets.map(dataset => {
          const preview = dataset.thumbnail ?? previews[dataset.id];
          const published = (dataset.status ?? "published") === "published";
          return <article className="card market-item" key={dataset.id}>
            {published && <span className="market-published" role="img" aria-label="사용자에게 공개됨" title="사용자에게 공개됨">
              <Icon name="check" size={16} />
            </span>}
            {!preview ? <div className="market-thumb" aria-hidden={true} /> : null}
            <img
              className="market-thumb"
              src={preview}
              hidden={!preview}
              width={736}
              height={322}
              alt=""
              aria-hidden={true}
            />
            <div className="market-item-body">
              <h3>{dataset.title}</h3>
              <p className="market-item-meta">
                <span>{dataset.image_count == null ? "NAS 원본" : `${dataset.image_count.toLocaleString("ko-KR")}장`}{dataset.label_type && ` · ${dataset.label_type}`}</span>
                <b className="mono">{dataset.status === "unlisted" ? "미등록" : priceLabel(dataset.price)}</b>
              </p>
              {dataset.seller_name && <p className="market-seller">{dataset.seller_name}</p>}
            </div>
          </article>;
        }) : null}
      </div>
      <div className="empty market-empty" hidden={phase !== "ready" || datasets.length > 0}>{catalog.length === 0 ? "아직 등록된 데이터셋이 없습니다" : "검색 결과가 없어요"}</div>
    </Shell>
  );
}
