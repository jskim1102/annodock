import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, getProjects, getMarketListings, getMarketCover, getMarketPreview, type MarketListing, type ProjectRow } from "../api/client";
import { discardTrial, getTrialStatus, trainTrial, uploadTrial, type TrialInput, type TrialState } from "../api/marketTrial";
import { AppShell } from "../components/AppShell";
import { SelectMenu } from "../components/SelectMenu";
import { Icon } from "../components/Icon";
import { appHref, followAppLink, navigateWithinApp } from "../navigation";
import { useWorkspace } from "../store/workspace";
import { InferenceViewer } from "./RunDetailPage";

const states: Record<TrialState, string> = {
  unprepared: "이 상품의 테스트 모델은 아직 준비되지 않았습니다.",
  queued: "상품 모델 학습 대기 중",
  running: "상품 모델 학습 중",
  ready: "상품 모델 준비 완료",
  failed: "상품 모델을 준비하지 못했습니다. 관리자에게 문의해 주세요.",
};

export function MarketTestPage({ listingId }: { listingId: number }) {
  const { active } = useWorkspace();
  const workspaceId = active?.id ?? null;
  const [listing, setListing] = useState<MarketListing>();
  const [photo, setPhoto] = useState("");
  const [state, setState] = useState<TrialState>();
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [combined, setCombined] = useState(false);
  const [direct, setDirect] = useState(false);
  const [dataset, setDataset] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [percent, setPercent] = useState("20");
  const [epochs, setEpochs] = useState("30");
  const [busy, setBusy] = useState("");
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [result, setResult] = useState<string>();
  const [retry, setRetry] = useState(0);
  const token = useRef<string>();
  const operation = useRef<AbortController>();
  const file = useRef<HTMLInputElement>(null);
  const folder = useRef<HTMLInputElement>(null);

  function releaseUpload() {
    if (token.current) {
      void discardTrial(listingId, token.current, workspaceId).catch(() => {});
      token.current = undefined;
    }
  }

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    setError("");
    setLoadError("");
    setState(undefined);
    const failed = (reason: unknown) => {
      if (signal.aborted) return;
      setLoadError(reason instanceof ApiError && reason.status === 404 && reason.message === "Not Found"
        ? "테스트 서버가 아직 준비되지 않았습니다. 잠시 후 다시 시도해 주세요."
        : reason instanceof Error ? reason.message : "테스트 정보를 불러오지 못했습니다.");
    };
    const refresh = async () => {
      try {
        const status = await getTrialStatus(listingId, signal);
        if (signal.aborted) return;
        setState(status.state);
        if (status.state === "queued" || status.state === "running") timer = window.setTimeout(refresh, 15000);
      } catch (reason) {
        if (!signal.aborted) setState(undefined);
        failed(reason);
      }
    };
    void Promise.all([getMarketListings(signal), getProjects(signal)]).then(([market, mine]) => {
      if (signal.aborted) return;
      const item = market.listings.find(row => row.id === listingId);
      if (!item) throw new Error("공개된 상품을 찾을 수 없습니다.");
      setListing(item);
      setProjects(mine.items);
      setDirect(!mine.items.some(project => project.datasets.some(row => row.status === "ready" && row.image_count)));
      void refresh();
    }).catch(failed);
    function onPageHide(event: PageTransitionEvent) {
      if (!event.persisted) releaseUpload();
    }
    window.addEventListener("pagehide", onPageHide);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      controller.abort();
      window.clearTimeout(timer);
      operation.current?.abort();
      releaseUpload();
    };
  }, [listingId, workspaceId, retry]);

  useEffect(() => {
    if (!listing) return;
    const controller = new AbortController();
    let url = "";
    void (listing.has_cover ? getMarketCover(listing.id, controller.signal) : getMarketPreview(listing.id, 0, controller.signal))
      .then(blob => {
        if (!controller.signal.aborted) {
          url = URL.createObjectURL(blob);
          setPhoto(url);
        }
      }).catch(() => {});
    return () => { controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [listing]);

  const options = projects.flatMap(project => project.datasets
    .filter(row => row.status === "ready" && row.image_count > 0
      && (!combined || (project.label_type === listing?.label_type && row.annotation_count > 0)))
    .map(row => ({ value: String(row.id), label: `${project.name} / ${row.name} · ${row.image_count.toLocaleString()}장` })));
  const selected = options.find(row => row.value === dataset);
  const disabled = !state || !!busy || (!combined && state !== "ready") || (direct ? !files.length : !selected);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (disabled || operation.current) return;
    setError("");
    const controller = new AbortController();
    operation.current = controller;
    const { signal } = controller;
    try {
      let input: TrialInput;
      if (direct) {
        setBusy("임시 업로드 중…");
        const inputs = combined ? files : files.filter(item => !/\.(txt|json|xml|ya?ml|names)$/i.test(item.name));
        if (!inputs.length) throw new Error("이미지나 ZIP 파일을 선택해 주세요.");
        token.current = await uploadTrial(listingId, inputs, signal, value => setBusy(`임시 업로드 중 · ${value}%`), !combined);
        if (signal.aborted) { releaseUpload(); return; }
        input = { token: token.current };
      } else input = { dataset_id: Number(dataset) };
      if (combined) {
        setBusy("테스트 이미지 분리 및 학습 준비 중…");
        const run = await trainTrial(listingId, input, Number(percent), Number(epochs), signal);
        token.current = undefined;
        if (!signal.aborted) navigateWithinApp(appHref(`/runs/${run.run_id}`));
      } else {
        setResult("token" in input ? `token=${input.token}` : `dataset_id=${input.dataset_id}`);
      }
    } catch (reason) {
      releaseUpload();
      if (!signal.aborted) setError(reason instanceof Error ? reason.message : "테스트를 시작하지 못했습니다.");
    } finally {
      operation.current = undefined;
      if (!signal.aborted) setBusy("");
    }
  }

  return <AppShell active="projects" mainClassName="market-import-page market-test-page">
    <header className="page-head">
      <div>
        <p className="kicker">Dataset market</p>
        <h1>{result ? listing?.title : "구매 전 테스트"}</h1>
      </div>
      {result ? <button className="btn btn-secondary" onClick={() => {
        releaseUpload(); setResult(undefined); setFiles([]);
      }}>테스트 종료</button> :
        <a className="btn btn-ghost" onClick={followAppLink} href={appHref("/market")}><Icon name="chevron-left" size={18} />마켓으로 돌아가기</a>}
    </header>
    {loadError && <div className="run-notice" role="alert">{loadError}
      <button className="btn btn-ghost" disabled={!!busy} onClick={() => setRetry(n => n + 1)}>다시 시도</button>
    </div>}
    {error && <div className="run-notice" role="alert">{error}</div>}
    {!listing && !loadError && <p role="status">상품을 불러오는 중…</p>}
    {listing && (result ?
      <InferenceViewer runId={listingId} split="test" segmentation={listing.label_type === "polygon"} trial={result} />
      : <div className="market-import">
        <article className="card market-import-item">
          {photo && <img className="market-import-photo" src={photo} alt="" />}
          <div className="market-import-item-body">
            <h2>{listing.title}</h2>
            <p className="market-import-item-meta">
              <span className="tag tag-accent">{listing.label_type === "bbox" ? "박스" : "다각형"}</span>
              <span>{listing.image_count.toLocaleString()}장</span>
            </p>
            <p className="market-import-item-classes">{listing.class_names.join(" · ")}</p>
          </div>
        </article>
        <form className="card card-pad market-import-form" onSubmit={submit}>
          <div className="sec"><span className="sec-num">01</span><h2>테스트 방식</h2></div>
          <div className="field">
            <div className="seg" role="group" aria-label="테스트 방식">
              <button type="button" className="seg-opt" disabled={!!busy} aria-pressed={!combined} onClick={() => { setCombined(false); setError(""); }}>상품 모델로 테스트</button>
              <button type="button" className="seg-opt" disabled={!!busy} aria-pressed={combined} onClick={() => { setCombined(true); setError(""); }}>합쳐서 학습</button>
            </div>
            <p className="hint">{combined ? "내 데이터와 판매 데이터를 함께 학습합니다. 같은 이름의 클래스는 하나로 합칩니다."
              : "이 상품으로 미리 학습한 모델에 내 이미지만 넣어 봅니다. 라벨 파일은 무시합니다."}</p>
            {!combined && state && <p className="hint" role="status">{states[state]}</p>}
          </div>
          <div className="sec"><span className="sec-num">02</span><h2>내 데이터</h2></div>
          <div className="field">
            <div className="seg" role="group" aria-label="데이터 가져오기">
              <button className="seg-opt" type="button" disabled={!!busy} aria-pressed={!direct} onClick={() => setDirect(false)}>프로젝트에서 선택</button>
              <button className="seg-opt" type="button" disabled={!!busy} aria-pressed={direct} onClick={() => setDirect(true)}>직접 업로드</button>
            </div>
          </div>
          {direct ? <div className="field">
            <div className="trial-actions">
              <button type="button" className="btn btn-secondary" disabled={!!busy} onClick={() => file.current?.click()}>파일 · ZIP 선택</button>
              <button type="button" className="btn btn-secondary" disabled={!!busy} onClick={() => folder.current?.click()}>폴더 선택</button>
            </div>
            <input hidden ref={file} type="file" multiple accept="image/*,.zip,.txt,.yaml,.yml,.xml,.json,.names"
              onChange={e => { setFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
            <input hidden ref={folder} type="file" multiple {...{ webkitdirectory: "" }}
              onChange={e => { setFiles(Array.from(e.target.files ?? [])); e.target.value = ""; }} />
            {files.length > 0 && <p className="hint">{files[0].name}{files.length > 1 ? ` 외 ${files.length - 1}개` : ""}</p>}
            <p className="hint">{combined
              ? "상품과 같은 유형의 라벨과 클래스 이름을 이미지와 함께 올려 주세요. 업로드한 파일은 프로젝트에 저장되지 않습니다."
              : "이미지만 임시로 사용합니다. 테스트를 종료하거나 한 시간 동안 사용하지 않으면 삭제합니다."}</p>
          </div> : <div className="field">
            <label htmlFor="trial-input">데이터셋</label>
            <SelectMenu id="trial-input" value={selected?.value ?? ""} disabled={!!busy || !options.length} onChange={setDataset}
              options={[{ value: "", label: "프로젝트와 데이터셋 선택" }, ...options]} />
            {!options.length && <p className="hint">{combined ? "상품과 같은 라벨 유형의 라벨링된 데이터셋이 필요합니다." : "사용할 수 있는 데이터셋이 없습니다."}</p>}
          </div>}
          {combined && <>
            <div className="trial-settings">
              <div className="field"><label htmlFor="trial-ratio">내 데이터 중 테스트 비율 (%)</label>
                <input id="trial-ratio" className="input" type="number" required min={1} max={99} value={percent} disabled={!!busy} onChange={e => setPercent(e.target.value)} /></div>
              <div className="field"><label htmlFor="trial-epochs">학습 횟수 (epoch)</label>
                <input id="trial-epochs" className="input" type="number" required min={1} max={300} value={epochs} disabled={!!busy} onChange={e => setEpochs(e.target.value)} /></div>
            </div>
            <p className="hint">내 라벨 이미지에서 테스트용을 먼저 분리해 학습과 검증에서 제외합니다. 묶음과 중복 이미지에 따라 실제 비율은 달라질 수 있습니다. 결과는 학습 종료 후 최대 24시간 동안 확인할 수 있습니다.</p>
          </>}
          <div className="trial-actions">
            <button className="btn btn-primary" type="submit" disabled={disabled}>{busy || (combined ? "학습 시작" : "테스트 시작")}</button>
          </div>
        </form>
      </div>)}
  </AppShell>;
}
