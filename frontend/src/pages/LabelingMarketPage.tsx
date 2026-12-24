import { useMemo, useState } from "react";

import { getLabelingMarketListings, getLabelingMarketPreview, getLabelingStudioCatalog, type AdminLabelingCatalog, type LabelingCard } from "../api/client";

import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { appHref, appSiteUrl, followAppLink } from "../navigation";
import { useMarketCatalog } from "../utils/useMarketCatalog";

function kindLabel(item: LabelingCard) {
  if (item.status === "unlisted") return item.media_type === "video" ? "영상" : "이미지";
  return item.label_type === "bbox" ? "박스" : "다각형";
}

const count = (value: number) => value.toLocaleString("ko-KR");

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
  // 라벨링은 늘 app 주소에서 한다 — market 주소는 공개 읽기만 통과시킨다. 로그인 전이면 app 이 로그인으로 보낸다.
  const app = appSiteUrl();
  const workHref = (id: number) => app ? new URL(`/labeling-work/${id}`, app).href : appHref(`/labeling-work/${id}`);
  const summary = query
    ? `‘${query}’ 검색 결과 ${datasets.length}개`
    : `${catalog.some(item => item.status === "draft" || item.status === "unlisted") ? "라벨링 항목" : "공개된 라벨링 항목"} ${datasets.length}개`;

  return (
    <Shell active="labeling-market" mainClassName="workspace-list market-page studio-page fluid-shell">
      <header className="page-head">
        <div>
          <p className="kicker" aria-hidden="true">Labeling studio</p>
          <h1>라벨링 스튜디오</h1>
          <p className="page-head-sub" aria-live="polite">{summary}</p>
        </div>
        <label className="search-field market-search">
          <Icon name="search" size={17} />
          <span className="sr-only">라벨링 항목 검색</span>
          <input
            type="search"
            placeholder="라벨링 항목 검색"
            autoComplete="off"
            value={search}
            onChange={event => setSearch(event.currentTarget.value)}
          />
        </label>
      </header>
      {phase === "loading" ? <p role="status">라벨링 항목을 불러오는 중…</p> : null}
      {phase !== "loading" && error ? <div role="alert" className="error-text">{error} <button type="button" className="btn btn-ghost btn-sm" onClick={retry}>다시 시도</button></div> : null}
      {/* v3: 번호 · 썸네일 · 설명이 두 줄로 놓이는 한 장의 목록 카드 */}
      <div className="card studio-list" aria-label="라벨링 항목 목록" hidden={phase !== "ready" || datasets.length === 0}>
        {phase === "ready" ? datasets.map((dataset, index) => {
          const preview = dataset.thumbnail ?? previews[dataset.id];
          const unlisted = dataset.status === "unlisted";
          return <article className="studio-item" key={dataset.id} ref={previewRefs?.get(dataset)}>
            <span className="code-text studio-index" aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
            <div className="studio-thumb">
              {/* 상태가 오는 관리자 목록에만 — 손님 목록은 모두 공개 */}{dataset.status === "published" && <span className="market-published" role="img" aria-label="사용자에게 공개됨" title="사용자에게 공개됨"><Icon name="check" size={14} /></span>}
              {!preview ? <div className="market-thumb market-media-placeholder" aria-hidden={true}>
                {unlisted && dataset.media_type === "video" && <Icon name="film" size={28} />}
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
            </div>
            <div className="studio-item-body">
              <h3>{dataset.title}</h3>
              <p className="market-item-meta">
                <span>{unlisted ? `NAS ${kindLabel(dataset)} 원본 · 미등록` : `${dataset.image_count.toLocaleString("ko-KR")}장 · ${kindLabel(dataset)}`}</span>
              </p>
              {dataset.description ? <p className="labeling-market-description">{dataset.description}</p> : null}
              {/* 손님이 참여하는 공개 항목만 — 관리자 미리보기의 초안 · NAS 미등록 카드에는 없다 */}
              {dataset.status === "unlisted" || dataset.status === "draft" ? null : <div className="studio-work">
                {dataset.price_object === undefined || dataset.price_empty === undefined ? null : <p className="studio-prices">
                  객체 1개 <strong>{count(dataset.price_object)}</strong>크레딧 · 더 그릴 것 없음 <strong>{count(dataset.price_empty)}</strong>크레딧
                </p>}
                <div className="studio-work-row">
                  {dataset.remaining === undefined ? null : <span className="studio-remaining">
                    {dataset.remaining > 0 ? `남은 그림 ${count(dataset.remaining)}장` : "남은 그림 없음"}</span>}
                  <a className="btn btn-primary studio-start" href={workHref(dataset.id)} onClick={app ? undefined : followAppLink}
                    aria-label={`${dataset.title} 라벨링 시작`}>라벨링 시작<Icon name="arrow-right" size={16} /></a>
                </div>
              </div>}
            </div>
          </article>;
        }) : null}
      </div>
      <div className="empty market-empty" hidden={phase !== "ready" || datasets.length > 0}>{catalog.length === 0 ? "아직 공개된 라벨링 항목이 없습니다." : "검색 결과가 없어요"}</div>
    </Shell>
  );
}
