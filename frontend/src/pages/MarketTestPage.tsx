import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, getProjects, getMarketListings, getMarketCover, getMarketPreview, type MarketListing, type ProjectRow } from "../api/client";
import { discardTrial, getTrialStatus, trainTrial, uploadTrial, type TrialInput, type TrialState } from "../api/marketTrial";
import { AppShell } from "../components/AppShell";
import { SelectMenu } from "../components/SelectMenu";
import { Icon } from "../components/Icon";
import { appHref, followAppLink, navigateWithinApp } from "../navigation";
import { useWorkspace } from "../store/workspace";
import { InferenceViewer } from "./RunDetailPage";

const states: Record<Exclude<TrialState, "ready">, string> = {
  unprepared: "모델 준비 전",
  queued: "모델 학습 대기 중",
  running: "모델 학습 중",
  failed: "모델 준비 실패",
};

const methods = [
  { id: "train", title: "새 모델 학습", icon: "cpu",
    description: "해당 데이터셋과 내 데이터셋을 합쳐서 학습된 모델로 테스트합니다." },
  { id: "inference", title: "학습된 모델 사용", icon: "eye",
    description: "해당 데이터셋으로 학습된 모델로 내 데이터셋을 테스트합니다." },
] as const;
type TrialMethod = typeof methods[number];

export function MarketTestPage({ listingId }: { listingId: number }) {
  const { active } = useWorkspace();
  const workspaceId = active?.id ?? null;
  const [listing, setListing] = useState<MarketListing>();
  const [photo, setPhoto] = useState("");
  const [state, setState] = useState<TrialState>();
  const [method, setMethod] = useState<TrialMethod>();
  const [projects, setProjects] = useState<ProjectRow[]>();
  const [projectError, setProjectError] = useState(false);
  const [source, setSource] = useState<"project" | "upload">();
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
  const stepTitle = useRef<HTMLHeadingElement>(null);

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
    void getMarketListings(signal).then(market => {
      if (signal.aborted) return;
      const item = market.listings.find(row => row.id === listingId);
      if (!item) throw new Error("공개된 상품을 찾을 수 없습니다.");
      setListing(item);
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
    stepTitle.current?.focus();
  }, [method]);

  useEffect(() => {
    if (!method || projectError) return;
    const controller = new AbortController();
    void getProjects(controller.signal).then(mine => {
      if (!controller.signal.aborted) setProjects(mine.items);
    }).catch(() => {
      if (!controller.signal.aborted) setProjectError(true);
    });
    return () => controller.abort();
  }, [method, workspaceId, projectError]);

  function changeMethod() {
    setMethod(undefined);
    setSource(undefined);
    setProjects(undefined);
    setProjectError(false);
    setDataset("");
    setFiles([]);
    setError("");
  }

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

  const combined = method?.id === "train";
  const modelStatus = state && state !== "ready" ? states[state] : "";
  const options = (projects ?? []).flatMap(project => project.datasets
    .filter(row => row.status === "ready" && row.image_count > 0
      && (!combined || (project.label_type === listing?.label_type && row.annotation_count > 0)))
    .map(row => ({ value: String(row.id), label: `${project.name} / ${row.name} · ${row.image_count.toLocaleString()}장` })));
  const selected = options.find(row => row.value === dataset);
  const direct = source ? source === "upload" : !!projects && !options.length;
  const disabled = !method || !state || !!busy || (!combined && state !== "ready") || (direct ? !files.length : !selected);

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
        {!method ? <section className="card card-pad market-import-form" aria-labelledby="trial-question">
          <div className="sec"><h2 id="trial-question" ref={stepTitle} tabIndex={-1}>테스트 전에 모델을 학습할까요?</h2></div>
          <div className="trial-choices">
            {methods.map(option => {
              const status = option.id === "inference" && modelStatus;
              return <button key={option.id} className="trial-choice" type="button"
                aria-label={option.title} aria-describedby={`trial-${option.id}-details${status ? " trial-model-state" : ""}`}
                onClick={() => setMethod(option)}>
                <span className="trial-choice-icon"><Icon name={option.icon} size={22} /></span>
                <span className="trial-choice-copy">
                  <span className="trial-choice-title">
                    <strong>{option.title}</strong>
                    {status && <span className="tag tag-neutral" id="trial-model-state" role="status">{status}</span>}
                  </span>
                  <span id={`trial-${option.id}-details`}>{option.description}</span>
                </span>
                <Icon name="chevron-right" size={20} />
              </button>;
            })}
          </div>
        </section> : <form className="card card-pad market-import-form" onSubmit={submit}>
          <div className="trial-method">
            <div className="sec">
              <Icon name={method.icon} size={22} />
              <h2 ref={stepTitle} tabIndex={-1}>{method.title}</h2>
              <button className="btn btn-secondary btn-sm" type="button" disabled={!!busy} onClick={changeMethod}>방식 변경</button>
            </div>
            <p>{combined ? "상품과 함께 학습할 라벨 데이터를 선택하세요. 이름이 같은 클래스는 하나로 합칩니다."
              : "테스트할 이미지를 선택하세요. 라벨이 함께 있어도 이미지만 사용합니다."}</p>
            {!combined && modelStatus && <p role="status">{modelStatus} · {state === "failed"
              ? "관리자에게 문의해 주세요." : "모델이 준비되면 테스트를 시작할 수 있습니다."}</p>}
          </div>
          <div className="field">
            <div className="seg" role="group" aria-label="데이터 가져오기">
              <button className="seg-opt" type="button" disabled={!!busy} aria-pressed={!direct} onClick={() => setSource("project")}>프로젝트에서 선택</button>
              <button className="seg-opt" type="button" disabled={!!busy} aria-pressed={direct} onClick={() => setSource("upload")}>직접 업로드</button>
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
          </div> : projectError ? <div role="alert">프로젝트를 불러오지 못했습니다.
            <button className="btn btn-ghost btn-sm" type="button" onClick={() => setProjectError(false)}>다시 불러오기</button>
          </div>
          : !projects ? <p className="hint" role="status">프로젝트를 불러오는 중…</p>
          : <div className="field">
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
        </form>}
      </div>)}
  </AppShell>;
}
