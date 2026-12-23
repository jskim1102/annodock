import { useEffect, useState, type FormEvent } from "react";

import {
  getMarketCover,
  getMarketListings,
  getMarketPreview,
  getProjects,
  importMarketListing,
  invalidateStorageQuotaCache,
  type MarketListing,
  type ProjectRow,
} from "../api/client";
import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { SelectMenu } from "../components/SelectMenu";
import { appHref, followAppLink, navigateWithinApp } from "../navigation";
import { useWorkspace } from "../store/workspace";
import { CLASS_COLOR_PRESETS } from "../utils/classColors";

const kindLabel = { bbox: "박스", polygon: "다각형" } as const;
// 칩 안 이름 칸의 너비(ch) — 한글처럼 넓은 글자는 두 칸으로 센다.
const nameWidth = (value: string) => Math.max(3, [...value].reduce((width, char) => width + (char > "\u2e7f" ? 2 : 1), 1));

// 결제를 마친 마켓 데이터셋을 지금 워크스페이스의 프로젝트로 가져온다 — 있던 프로젝트에 넣거나, 새 프로젝트를 만들어 넣는다.
export function MarketImportPage({ listingId }: { listingId: number }) {
  const { active, viewCache } = useWorkspace();
  const canImport = active?.role === "owner" || active?.role === "editor";
  // undefined = 불러오는 중, null = 없는 데이터셋
  const [listing, setListing] = useState<MarketListing | null>();
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [mode, setMode] = useState<"existing" | "new">("new");
  const [projectId, setProjectId] = useState("");
  const [name, setName] = useState("");
  const [datasetName, setDatasetName] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // 상품 클래스마다 가져올지(on)와 내 프로젝트에서 쓸 이름(name) — 키는 상품의 클래스 이름.
  const [picks, setPicks] = useState<Record<string, { on: boolean; name: string }>>({});
  // 왼쪽 상품 카드의 사진 — 마켓 카드와 같은 그림(표지가 있으면 표지, 없으면 첫 미리보기).
  const [photo, setPhoto] = useState<string | null>(null);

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
      setPicks(Object.fromEntries((found?.class_names ?? []).map(className => [className, { on: true, name: className }])));
      if (usable.length) { setMode("existing"); setProjectId(String(usable[0].id)); }
    }).catch((reason: unknown) => {
      if (!alive) return;
      setListing(null);
      setError(reason instanceof Error ? reason.message : "데이터셋을 불러오지 못했습니다.");
    });
    return () => { alive = false; };
  }, [listingId]);

  useEffect(() => {
    if (!listing || (!listing.has_cover && !listing.preview_count)) return;
    const controller = new AbortController();
    let url = "";
    void (listing.has_cover ? getMarketCover(listing.id, controller.signal) : getMarketPreview(listing.id, 0, controller.signal))
      .then(blob => {
        if (controller.signal.aborted) return;
        url = URL.createObjectURL(blob);
        setPhoto(url);
      })
      .catch(() => { /* 사진이 없으면 빈 사진 칸이 남는다. */ });
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [listing]);

  // 체크한 클래스와 프로젝트에서 쓸 이름. 서버와 같은 규칙으로 미리 보여 준다 — 그 이름이 프로젝트에 있으면 그 클래스로
  // 들어가고, 없으면 프로젝트의 마지막 번호 뒤에 차례로 붙는다 (색은 그 번호로 정해진다). 같은 이름은 한 클래스다.
  const chosen = mode === "existing" ? projects.find(project => String(project.id) === projectId) : undefined;
  const projectClasses = chosen?.classes ?? [];
  const kept = (listing?.class_names ?? []).filter(source => picks[source].on)
    .map(source => ({ source, name: picks[source].name.trim() }));
  const added = [...new Set(kept.map(item => item.name))]
    .filter(className => className && !projectClasses.some(row => row.name === className));
  const nextClassId = Math.max(-1, ...projectClasses.map(row => row.class_id)) + 1;
  const colorOf = (className: string) => projectClasses.find(row => row.name === className)?.color
    ?? (added.includes(className) ? CLASS_COLOR_PRESETS[(nextClassId + added.indexOf(className)) % CLASS_COLOR_PRESETS.length].value : undefined);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!canImport || !listing || busy) return;
    setBusy(true);
    setError("");
    const target = mode === "existing" ? { project_id: Number(projectId) } : { project_name: name.trim() };
    // 고르거나 바꾼 것이 없으면 보내지 않는다 — 서버가 모든 클래스를 제 이름으로 가져온다.
    const changed = kept.length !== listing.class_names.length || kept.some(item => item.name !== item.source);
    const classes = changed
      ? { classes: kept.map(item => item.name === item.source ? { name: item.source } : { name: item.source, rename: item.name }) } : {};
    void importMarketListing(listing.id, { ...target, dataset_name: datasetName.trim(), ...classes })
      .then(() => {
        invalidateStorageQuotaCache();
        delete viewCache.projects;
        navigateWithinApp(appHref("/projects"));
      })
      .catch((reason: unknown) => {
        setError(reason instanceof Error ? reason.message : "가져오지 못했습니다.");
        setBusy(false);
      });
  };

  return (
    <AppShell active="projects" mainClassName="market-import-page">
      <header className="page-head">
        <div>
          <p className="kicker" aria-hidden="true">Dataset import</p>
          <h1>내 프로젝트로 가져오기</h1>
        </div>
        <div className="page-head-actions">
          <a className="btn btn-ghost" onClick={followAppLink} href={appHref("/market")}><Icon name="chevron-left" size={18} />마켓으로 돌아가기</a>
        </div>
      </header>
      {listing === undefined ? <p role="status">데이터셋을 불러오는 중…</p> : null}
      {listing === null ? <div className="empty" role="alert">
        {error || "데이터셋을 찾을 수 없습니다."} <a onClick={followAppLink} href={appHref("/market")}>마켓으로 돌아가기</a>
      </div> : null}
      {listing ? <div className="market-import">
        {/* 왼쪽: 가져오는 상품 (v3) — 사진 · 분야 · 장수 · 이름 · 클래스 */}
        <div className="market-import-side">
          <article className="card market-import-item">
            {photo ? <img className="market-import-photo" src={photo} alt="" /> : <div className="market-import-photo" aria-hidden="true" />}
            <div className="market-import-item-body">
              <h2>{listing.title}</h2>
              <p className="market-import-item-meta">
                {listing.field ? <span className="tag tag-accent">{listing.field.replace(/^\[\d+\]_/, "")}</span> : null}
                <span>{listing.image_count.toLocaleString("ko-KR")}장 · {kindLabel[listing.label_type]}</span>
              </p>
              {listing.class_names.length ? <p className="market-import-item-classes">
                {listing.class_names.map(source => <span key={source}>
                  <i aria-hidden="true" style={{ background: picks[source]?.on ? colorOf(picks[source].name.trim()) : undefined }} />{source}
                </span>)}
              </p> : null}
            </div>
          </article>
          <p className="note"><Icon name="info" size={18} /><span>선택한 클래스의 라벨과 이미지 {listing.image_count.toLocaleString("ko-KR")}장을 함께 가져옵니다.</span></p>
        </div>
        <form className="card card-pad market-import-form" onSubmit={submit}>
          <div className="sec"><span className="sec-num">01</span><h2>가져올 곳</h2></div>
          <div className="field">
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
            <p className="hint">라벨 종류가 {kindLabel[listing.label_type]}인 프로젝트만 고를 수 있습니다.</p>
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
          {listing.class_names.length ? <section className="market-import-class-section">
            <div className="sec"><span className="sec-num">02</span><h2>가져올 클래스</h2><span className="market-import-count">{kept.length}개 선택</span></div>
            <div className="market-import-classes" role="group" aria-label="프로젝트 클래스와 가져올 클래스">
              {/* 프로젝트에 이미 있는 클래스를 앞에 함께 보여 준다 — 가져온 뒤의 클래스 목록이 한눈에 보이게 */}
              {projectClasses.map(row => <span className="class-image-count" key={`project-${row.class_id}`}>
                <i aria-hidden="true" style={{ background: row.color }} />
                <span>{row.name}</span>
              </span>)}
              {listing.class_names.map(source => {
                const pick = picks[source];
                return <span className={`class-image-count market-import-class${pick.on ? "" : " is-off"}`} key={source}>
                  <input type="checkbox" aria-label={`${source} 가져오기`} checked={pick.on} disabled={busy}
                    onChange={() => setPicks({ ...picks, [source]: { ...pick, on: !pick.on } })} />
                  <i aria-hidden="true" style={{ background: pick.on ? colorOf(pick.name.trim()) : undefined }} />
                  <input className="market-import-class-name" aria-label={`${source} 클래스 이름`} value={pick.name} maxLength={255}
                    disabled={busy || !pick.on} style={{ width: `${nameWidth(pick.name)}ch` }}
                    onChange={event => setPicks({ ...picks, [source]: { ...pick, name: event.target.value } })} />
                </span>;
              })}
            </div>
            <p className="market-import-status" role="status">{!kept.length ? "라벨 없이 이미지만 가져옵니다"
              : !chosen ? `새 프로젝트에 클래스 ${added.length}개가 만들어집니다`
              : added.length ? `이 프로젝트에 클래스 ${added.length}개가 추가됩니다 (${projectClasses.length}개 → ${projectClasses.length + added.length}개)`
              : "추가되는 클래스 없이 이 프로젝트의 클래스로 가져옵니다"}</p>
            <p className="hint">체크를 끄면 그 클래스의 라벨은 가져오지 않습니다. 이름은 눌러서 바꿀 수 있고, 같은 이름은 한 클래스로 합쳐집니다.</p>
          </section> : null}
          {error ? <div className="banner banner-danger" role="alert">{error}</div> : null}
          <div className="market-import-actions">
            <a className="btn btn-secondary" onClick={followAppLink} href={appHref("/market")}>취소</a>
            <button className="btn btn-primary" type="submit"
              disabled={!canImport || busy || !datasetName.trim() || (mode === "existing" ? !projectId : !name.trim()) || kept.some(item => !item.name)}>
              {busy ? null : <Icon name="download" size={18} />}{busy ? "가져오는 중…" : "가져오기"}
            </button>
          </div>
        </form>
      </div> : null}
    </AppShell>
  );
}
