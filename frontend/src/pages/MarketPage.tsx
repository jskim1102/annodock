import { useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { getMarketCover, getMarketListings, getMarketPreview, getStoreCatalog, type MarketCard, type MarketCatalog } from "../api/client";

import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { MarketPreviewDialog, type MarketPreviewTarget } from "../components/MarketPreviewDialog";
import { useMarketCatalog } from "../utils/useMarketCatalog";

function fieldLabel(field: string) {
  return field.replace(/^\[\d+\]_/, "");
}

function priceLabel(price: number | null) {
  if (price == null) return "가격 미정";
  if (price > 0 && price % 10000 === 0) return `${price / 10000}만 원`;
  return `${price.toLocaleString("ko-KR")}원`;
}

// A card shows its own cover when an admin placed one, otherwise its first photo.
function readCardImage(id: number, n: number, signal: AbortSignal, card: MarketCard) {
  return card.has_cover ? getMarketCover(id, signal) : getMarketPreview(id, n, signal);
}

export function MarketPage({ Shell = AppShell, loadStore = getStoreCatalog }: {
  Shell?: typeof AppShell;
  loadStore?: ((signal: AbortSignal) => Promise<MarketCatalog | null>) | null;
} = {}) {
  const { catalog, fields, previews, previewRefs, phase, error, retry } = useMarketCatalog<MarketCard>(
    getMarketListings, loadStore, readCardImage, "데이터셋",
  );
  const [field, setField] = useState("전체");
  const [search, setSearch] = useState("");
  const [opened, setOpened] = useState<MarketPreviewTarget | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const closePreview = () => { setOpened(null); opener.current?.focus(); };
  const query = search.trim();
  const normalizedQuery = query.toLowerCase();
  const searchText = useMemo(() => catalog.map(dataset =>
    `${dataset.title} ${dataset.class_names.join(" ")} ${dataset.field}`.toLowerCase()), [catalog]);
  const datasets = useMemo(() => catalog.filter((dataset, index) =>
    (field === "전체" || dataset.field === field) && searchText[index].includes(normalizedQuery)
  ), [catalog, field, normalizedQuery, searchText]);
  const summary = query
    ? `‘${query}’ 검색 결과 ${datasets.length}개`
    : field === "전체"
      ? `${catalog.some(item => item.status === "unlisted" || item.status === "draft") ? "데이터셋" : "등록된 데이터셋"} ${datasets.length}개`
      : `${fieldLabel(field)} 데이터셋 ${datasets.length}개`;

  return (
    <Shell active="market" mainClassName="workspace-list market-page">
      <header className="page-head">
        <div>
          <p className="kicker" aria-hidden="true">Dataset market</p>
          <h1>데이터셋 마켓</h1>
          <p className="page-head-sub" aria-live="polite">{summary}</p>
        </div>
        <label className="search-field market-search">
          <Icon name="search" size={17} />
          <span className="sr-only">데이터셋 검색</span>
          <input
            type="search"
            placeholder="지게차, 화재, 토마토…"
            autoComplete="off"
            value={search}
            onChange={event => setSearch(event.currentTarget.value)}
          />
        </label>
      </header>
      <div className="list-filter market-filter" role="group" aria-label="분야">
        {["전체", ...fields].map(item => (
          <button type="button" key={item} aria-pressed={field === item} onClick={() => setField(item)}>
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
          // Only registered listings open a preview; an admin's unregistered NAS folders stay plain cards.
          const id = typeof dataset.id === "number" && dataset.status !== "unlisted" ? dataset.id : null;
          const open = (element: HTMLElement) => {
            if (id === null) return;
            opener.current = element;
            setOpened({ id, title: dataset.title, published, price: dataset.price,
              meta: `${(dataset.image_count ?? 0).toLocaleString("ko-KR")}장 · ${dataset.label_type} · ${priceLabel(dataset.price)}` });
          };
          const openKey = (event: ReactKeyboardEvent<HTMLElement>) => {
            if (event.key !== "Enter" && event.key !== " ") return;
            event.preventDefault(); open(event.currentTarget);
          };
          const clickable = id !== null;
          return <article className={clickable ? "card market-item is-clickable" : "card market-item"} key={dataset.id} ref={previewRefs?.get(dataset)}
            role={clickable ? "button" : undefined} tabIndex={clickable ? 0 : undefined} aria-haspopup={clickable ? "dialog" : undefined}
            onClick={clickable ? event => open(event.currentTarget) : undefined} onKeyDown={clickable ? openKey : undefined}>
            {/* 공개 · 초안 표시는 상태가 오는 관리자 목록에만 — 손님 목록은 모두 공개라 뜻이 없다 (4차) */}
            {dataset.status === "published" ? <span className="market-published" role="img" aria-label="사용자에게 공개됨" title="사용자에게 공개됨">
              <Icon name="check" size={16} />
            </span> : dataset.status === "draft" ? <span className="market-published is-draft" role="img" aria-label="초안 · 사용자에게 보이지 않음" title="초안 · 사용자에게 보이지 않음">
              <Icon name="check" size={16} />
            </span> : null}
            {!preview ? <div className="market-thumb" aria-hidden={true} /> : null}
            <img
              className="market-thumb"
              loading="lazy"
              src={preview}
              hidden={!preview}
              width={736}
              height={322}
              alt=""
              aria-hidden={true}
            />
            <div className="market-item-body">
              <div className="market-item-title">
                <h3>{dataset.title}</h3>
                {clickable ? <Icon name="arrow-up-right" size={17} /> : null}
              </div>
              <p className="market-item-meta">
                <span>{dataset.image_count == null ? "NAS 원본" : `${dataset.image_count.toLocaleString("ko-KR")}장`}{dataset.label_type && ` · ${dataset.label_type}`}</span>
                <b>{dataset.status === "unlisted" ? "미등록" : priceLabel(dataset.price)}</b>
              </p>
            </div>
          </article>;
        }) : null}
      </div>
      <div className="empty market-empty" hidden={phase !== "ready" || datasets.length > 0}>{catalog.length === 0 ? "아직 등록된 데이터셋이 없습니다" : "검색 결과가 없어요"}</div>
      {opened ? <MarketPreviewDialog key={opened.id} target={opened} onClose={closePreview} /> : null}
    </Shell>
  );
}
