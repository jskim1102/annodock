import { useMemo, useState } from "react";

import { getLabelingMarketListings, getLabelingMarketPreview, getLabelingStudioCatalog, type AdminLabelingCatalog, type LabelingCard } from "../api/client";

import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { useMarketCatalog } from "../utils/useMarketCatalog";

function kindLabel(item: LabelingCard) {
  if (item.status === "unlisted") return item.media_type === "video" ? "영상" : "이미지";
  return item.label_type === "bbox" ? "박스" : "다각형";
}

export function LabelingMarketPage({ Shell = AppShell, loadStudio = getLabelingStudioCatalog }: {
  Shell?: typeof AppShell;
  loadStudio?: ((signal: AbortSignal) => Promise<AdminLabelingCatalog | null>) | null;
} = {}) {
  const { catalog, previews, previewRefs, phase, error, retry } = useMarketCatalog<LabelingCard>(
    getLabelingMarketListings, loadStudio, getLabelingMarketPreview, "라벨링 항목",
  );
  const [search, setSearch] = useState("");
  const query = search.trim();
  const normalizedQuery = query.toLowerCase();
  const searchText = useMemo(() => catalog.map(dataset =>
    `${dataset.title} ${dataset.description} ${kindLabel(dataset)}`.toLowerCase()), [catalog]);
  const datasets = useMemo(() => catalog.filter((_, index) => searchText[index].includes(normalizedQuery)),
    [catalog, normalizedQuery, searchText]);
  const summary = query
    ? `‘${query}’ 검색 결과 ${datasets.length}개`
    : `${catalog.some(item => item.status === "draft" || item.status === "unlisted") ? "라벨링 항목" : "공개된 라벨링 항목"} ${datasets.length}개`;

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
      {phase !== "loading" && error ? <div role="alert" className="error-text">{error} <button type="button" className="btn btn-ghost btn-sm" onClick={retry}>다시 시도</button></div> : null}
      <div className="market-grid" aria-label="라벨링 항목 목록">
        {phase === "ready" ? datasets.map(dataset => {
          const preview = dataset.thumbnail ?? previews[dataset.id];
          const unlisted = dataset.status === "unlisted";
          return <article className="card market-item" key={dataset.id} ref={previewRefs?.get(dataset)}>
            {(dataset.status ?? "published") === "published" && <span className="market-published" role="img" aria-label="사용자에게 공개됨" title="사용자에게 공개됨"><Icon name="check" size={16} /></span>}
            {!preview ? <div className="market-thumb market-media-placeholder" aria-hidden={true}>
              {unlisted && dataset.media_type === "video" && <Icon name="film" size={32} />}
            </div> : null}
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
              <h3>{dataset.title}</h3>
              <p className="market-item-meta">
                <span>{unlisted ? `NAS ${kindLabel(dataset)} 원본 · 미등록` : `${dataset.image_count.toLocaleString("ko-KR")}장 · ${kindLabel(dataset)}`}</span>
              </p>
              {dataset.description ? <p className="labeling-market-description">{dataset.description}</p> : null}
            </div>
          </article>;
        }) : null}
      </div>
      <div className="empty market-empty" hidden={phase !== "ready" || datasets.length > 0}>{catalog.length === 0 ? "아직 공개된 라벨링 항목이 없습니다." : "검색 결과가 없어요"}</div>
    </Shell>
  );
}
