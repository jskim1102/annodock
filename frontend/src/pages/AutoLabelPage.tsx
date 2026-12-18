import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import {
  discardAutoLabel, getAutoLabelOptions, startAutoLabels, type AutoLabelJob,
} from "../api/autoLabel";
import { runAutoLabels, webgpuSupportError } from "../api/webgpu";
import { getDatasetImages, getProjects, imageResourceUrl, type ProjectDatasetRow, type ProjectRow } from "../api/client";
import { Brand } from "../components/AppShell";
import { AuthenticatedImage } from "../components/AuthenticatedImage";
import { Icon } from "../components/Icon";
import { autoLabelState, useAutoLabels } from "../hooks/useAutoLabels";
import { appHref, followAppLink, navigateWithinApp } from "../navigation";
import { useAuthSession } from "../store/auth";
import { useWorkspace } from "../store/workspace";
import { getAccountPresentation } from "../utils/accountPresentation";
import { getProjectSelectionRows } from "../utils/datasetSelectionSummary";
import { useNearViewport } from "../utils/useNearViewport";

const format = (n: number) => n.toLocaleString("ko-KR");
const modelLabel = (name: string) => name.replace(/^yolo/i, "YOLO").replace(/\.onnx$/i, "");

// A copied URL never grants permission to begin GPU work.
let pendingRun: { workspace: number; ids: number[] } | null = null;

export function AutoLabelPage({ datasetIds }: { datasetIds?: string }) {
  const { active } = useWorkspace();
  const account = getAccountPresentation(useAuthSession().user);
  const canManage = active?.role === "owner" || active?.role === "admin";
  const setup = datasetIds !== undefined;

  return <div className="auto-label-page">
    <header className="al-head">
      <a href={appHref("/projects")} onClick={followAppLink} aria-label="프로젝트로 돌아가기"><Brand inverse /></a>
      {setup ? <a className="al-crumb" href={appHref("/auto-labeling")} onClick={followAppLink}>오토 라벨링</a>
        : <span className="al-crumb">오토 라벨링</span>}
      <Icon name="chevron-right" size={17} />
      <strong>{setup ? "새 작업" : "검수 목록"}</strong>
      <span className="al-save"><Icon name="cloud-check" size={19} />자동 저장</span>
      <span className="al-avatar" title={account.label}>{account.initials}</span>
    </header>
    <main className="al-content">
      <div className="al-caption">
        <h1>오토 라벨링 {setup ? "설정" : "검수"}</h1>
        <p>{setup ? "선택한 원본은 그대로 두고, 검수할 임시 데이터셋을 각각 만듭니다."
          : "임시 데이터셋을 선택하면 마지막으로 저장한 위치에서 이어집니다."}</p>
      </div>
      {!canManage ? <p role="alert">워크스페이스 소유자와 관리자만 오토 라벨링을 사용할 수 있습니다.</p>
        : setup ? <Setup datasetIds={datasetIds} workspace={active.id} /> : <ReviewList workspace={active.id} />}
      <a className="al-back" href={appHref("/projects")} onClick={followAppLink}>
        <Icon name="chevron-left" />프로젝트로 돌아가기
      </a>
    </main>
  </div>;
}

function Preview({ imageId, datasetId }: { imageId?: number | null; datasetId?: number }) {
  const { ref, ready } = useNearViewport<HTMLDivElement>(!imageId && !!datasetId);
  const [fallback, setFallback] = useState<number>();
  // Merged sources have no thumbnail metadata in the project snapshot.
  useEffect(() => {
    if (!ready || imageId || !datasetId) return;
    const controller = new AbortController();
    void getDatasetImages(datasetId, 0, 1, null, { includeTotal: false, signal: controller.signal })
      .then(({ items }) => { if (!controller.signal.aborted) setFallback(items[0]?.id); })
      .catch(() => { /* Keep the placeholder when a preview is unavailable. */ });
    return () => controller.abort();
  }, [datasetId, imageId, ready]);
  const id = imageId ?? fallback;
  return <div className="al-preview" ref={ref}>
    {id ? <AuthenticatedImage resourcePath={imageResourceUrl(id, "thumb")} loading="lazy" alt="" />
      : <Icon name="layers" size={36} />}
  </div>;
}

type Source = { dataset: ProjectDatasetRow; project: ProjectRow };
type SetupData = Awaited<ReturnType<typeof getAutoLabelOptions>> & { sources: Source[] };

async function loadSetup(input: string, signal: AbortSignal): Promise<SetupData> {
  const ids = input.split(",").map(Number);
  if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(input) || ids.length > 200 ||
      !ids.every(Number.isSafeInteger) || new Set(ids).size !== ids.length) {
    throw new Error("프로젝트에서 데이터셋을 1개 이상 200개 이하로 선택하세요.");
  }
  const [{ items }, options] = await Promise.all([getProjects(signal), getAutoLabelOptions(signal)]);
  if (!options.models.length || !options.classes.length) throw new Error("사용 가능한 탐지 모델이나 클래스가 없습니다.");
  const available = new Map<number, Source>();
  for (const project of items) {
    for (const dataset of getProjectSelectionRows(project.datasets)) {
      available.set(dataset.id, { dataset, project });
    }
  }
  const sources = ids.map(id => {
    const source = available.get(id);
    if (!source || source.project.archived || source.project.label_type !== "bbox"
      || source.dataset.status !== "ready" || !source.dataset.image_count) {
      throw new Error("이미지가 있는 준비 완료 상태의 박스 데이터셋만 선택할 수 있습니다.");
    }
    if (source.dataset.source_datasets.some(item => ids.includes(item.id))) {
      throw new Error("병합 데이터셋과 해당 원본은 함께 선택할 수 없습니다.");
    }
    return source;
  });
  return { ...options, sources };
}

function Setup({ datasetIds, workspace }: { datasetIds: string; workspace: number }) {
  const [data, setData] = useState<SetupData>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [model, setModel] = useState("");
  const [classId, setClassId] = useState(0);
  const [threshold, setThreshold] = useState(.5);
  const mounted = useRef(false);
  const unsupported = webgpuSupportError();

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    setError(null);
    void loadSetup(datasetIds, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setData(result);
      setModel(result.models.find(name => name.toLowerCase() === "yolo26x.onnx") ?? result.models[0]);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "설정을 불러오지 못했습니다.");
    });
    return () => { mounted.current = false; controller.abort(); };
  }, [datasetIds, attempt]);

  if (!data) return error ? <div className="al-alert" role="alert">{error}
    <button onClick={() => setAttempt(value => value + 1)}>다시 시도</button>
  </div> : <p role="status">설정을 불러오는 중…</p>;

  const { sources, models, classes } = data;
  const total = sources.reduce((sum, { dataset }) => sum + dataset.image_count, 0);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (busy || unsupported) return;
    setBusy(true);
    setError(null);
    try {
      const { ids } = await startAutoLabels({ dataset_ids: sources.map(({ dataset }) => dataset.id), model, model_class_id: classId, threshold });
      if (!mounted.current) return;
      pendingRun = { workspace, ids };
      if (!navigateWithinApp(appHref(`/auto-labeling?run=${ids.join(",")}`), true)) pendingRun = null;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "오토 라벨링을 시작하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  };

  return <form className="al-setup" onSubmit={submit}>
    <section className="al-panel">
      <h2>선택한 데이터셋<span>{sources.length}개 · {format(total)}장</span></h2>
      <div className="al-sources">
        {sources.map(({ dataset, project }) => (
          <article className="al-source" key={dataset.id}>
            <Preview imageId={dataset.thumbnail_image_id} datasetId={dataset.id} />
            <div>
              <h3 title={project.name}>{dataset.name}</h3>
              <p>{format(dataset.image_count)}장</p>
              <div className="al-target"><Icon name="branch" size={17} />
                <span>{dataset.name} (오토 라벨링)</span><span className="al-tag">임시</span>
              </div>
            </div>
          </article>
        ))}
      </div>
    </section>
    <section className="al-panel">
      <h2>추론 설정</h2>
      <fieldset className="al-options" disabled={busy}>
        <label htmlFor="al-model">모델</label>
        <div className="al-select">
          <Icon name="cpu" size={18} />
          <select id="al-model" value={model} onChange={e => setModel(e.currentTarget.value)}>
            {models.map(name => <option key={name} value={name}>
              {modelLabel(name)}{name.toLowerCase() === "yolo26x.onnx" ? "   기본" : ""}
            </option>)}
          </select>
          <Icon name="chevron-down" size={17} />
        </div>
        <label htmlFor="al-class">탐지할 클래스</label>
        <div className="al-select">
          <i />
          <select id="al-class" value={classId} onChange={e => setClassId(Number(e.currentTarget.value))}>
            {classes.map((name, i) => <option key={i} value={i}>{name}</option>)}
          </select>
          <Icon name="chevron-down" size={17} />
        </div>
        <label htmlFor="al-threshold">신뢰도 임계값</label>
        <div className="al-level">
          <input id="al-threshold" type="range" min={.1} max={1} step={.01} value={threshold}
            style={{ background: `linear-gradient(to right, #44d5b6 ${(threshold - .1) / .9 * 100}%, #424d5b 0)` }}
            onChange={e => setThreshold(Number(e.currentTarget.value))} />
          <output htmlFor="al-threshold">{threshold.toFixed(2)}</output>
        </div>
        <p>{threshold.toFixed(2)} 이상인 박스를 표시합니다. 검수 중에도 조절할 수 있습니다.</p>
      </fieldset>
    </section>
    {unsupported && <div className="al-alert" role="alert">{unsupported}</div>}
    {error && <div className="al-alert" role="alert">{error}
      <a href={appHref("/auto-labeling")} onClick={followAppLink}>검수 목록 보기</a>
    </div>}
    <div className="al-send">
      <span><Icon name="cloud-check" size={19} />이 브라우저에서 WebGPU로 추론합니다. 검수 목록을 벗어나면 추론이 일시 중지됩니다.</span>
      <button type="button" disabled={busy} onClick={() => navigateWithinApp(appHref("/projects"))}>취소</button>
      <button type="submit" className="al-primary" disabled={busy || Boolean(unsupported)}>
        <Icon name="auto-label" size={19} />{busy ? "시작하는 중…" : "오토 라벨링 시작"}
      </button>
    </div>
    <details className="al-info">
      <summary>검수 결과와 클래스는 어떻게 저장되나요?</summary>
      <p>검수를 완료하면 _pass에는 판정 당시 임계값 이상의 박스가 저장됩니다. _fail에는 라벨 없이 이미지만 담깁니다.</p>
      <p>프로젝트에 같은 이름의 클래스가 있으면 사용하고, 없으면 새로 만듭니다.
        {classId === 0 && classes[0] === "person" && " person이 없고 이름이 0인 클래스가 있으면 그 클래스를 사용합니다."}</p>
    </details>
  </form>;
}

function resumeText(job: AutoLabelJob): string {
  if (job.status === "queued") return "WebGPU로 이 브라우저에서 추론합니다.";
  if (job.status === "running") return "저장한 위치에서 추론을 계속할 수 있습니다.";
  if (job.reviewed === job.total) return "모두 검수했습니다. 검수 화면에서 결과를 만드세요.";
  if (!job.reviewed && !job.cursor) return "추론 완료 · 첫 이미지부터 검수";
  const saved = new Date(job.updated_at);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  const day = saved.toDateString() === today.toDateString() ? "오늘"
    : saved.toDateString() === yesterday.toDateString() ? "어제" : saved.toLocaleDateString("ko-KR");
  const time = saved.toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit", hour12: false });
  return `${day} ${time} 저장 · ${format(job.cursor + 1)}번부터 이어서 검수`;
}

function useInferenceQueue(workspace: number, jobs: AutoLabelJob[] | null, refresh: () => void) {
  const worker = useRef<AbortController | null>(null);
  const launch = useRef(pendingRun);
  const [progress, setProgress] = useState<{ id: number; done: number } | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  const run = useCallback(async (queue: AutoLabelJob[]) => {
    if (worker.current || !queue.length) return;
    const controller = new AbortController();
    worker.current = controller;
    setFailure(null);
    setProgress({ id: queue[0].id, done: queue[0].processed });
    try {
      await runAutoLabels(queue.map(job => job.id), controller.signal, (id, done, total) => {
        if (controller.signal.aborted) return;
        setProgress({ id, done });
        if (done === total) refresh();
      });
    } catch (reason) {
      if (!controller.signal.aborted) setFailure(reason instanceof Error ? reason.message : "추론을 실행하지 못했습니다.");
    } finally {
      worker.current = null;
      setProgress(null);
      refresh();
    }
  }, [refresh]);

  useEffect(() => {
    pendingRun = null;
    if (!jobs) return;
    const requested = new URLSearchParams(window.location.search).get("run");
    if (!requested) return;
    const request = launch.current;
    launch.current = null;
    navigateWithinApp(appHref("/auto-labeling"), true);
    if (!request || request.workspace !== workspace || request.ids.join(",") !== requested) return;
    const queued = new Map(jobs.filter(job => job.status !== "ready").map(job => [job.id, job]));
    void run(request.ids.flatMap(id => queued.get(id) ?? []));
  }, [jobs, workspace, run]);

  useEffect(() => {
    const onNavigate = (event: Event) => {
      if (worker.current && !worker.current.signal.aborted &&
        !window.confirm("이동하면 추론이 멈춥니다. 나중에 검수 목록에서 이어갈 수 있습니다. 이동할까요?")) event.preventDefault();
    };
    const onUnload = (event: BeforeUnloadEvent) => {
      if (!worker.current || worker.current.signal.aborted) return;
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("annodock:before-navigate", onNavigate);
    window.addEventListener("beforeunload", onUnload);
    return () => {
      worker.current?.abort();
      window.removeEventListener("annodock:before-navigate", onNavigate);
      window.removeEventListener("beforeunload", onUnload);
    };
  }, []);
  return { progress, failure, run, pause: () => worker.current?.abort() };
}

function ReviewList({ workspace }: { workspace: number }) {
  const { jobs, error, refresh } = useAutoLabels(true);
  const { progress, run, pause, failure } = useInferenceQueue(workspace, jobs, refresh);
  const [busy, setBusy] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const remaining = jobs?.filter(job => job.status !== "ready") ?? [];
  const unsupported = remaining.length ? webgpuSupportError() : null;

  const discard = async (job: AutoLabelJob) => {
    if (busy !== null || progress || !window.confirm(
      `${job.dataset_name} (오토 라벨링) 작업을 삭제할까요?\n저장된 판정과 추론 결과를 복구할 수 없습니다. 원본은 유지됩니다.`,
    )) return;
    setBusy(job.id);
    setActionError(null);
    try {
      await discardAutoLabel(job.id, job.version);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : "작업을 삭제하지 못했습니다.");
    } finally {
      setBusy(null);
      refresh();
    }
  };

  return <>
    {error && <div className="al-alert" role="alert">{error}<button onClick={refresh}>다시 시도</button></div>}
    {actionError && <div className="al-alert" role="alert">{actionError}</div>}
    {(failure || unsupported) && <div className="al-alert" role="alert">{failure || unsupported}</div>}
    {progress ? <div className="al-notice" role="status">
      WebGPU로 추론 중입니다. 이 목록을 벗어나면 추론이 멈추고, 저장한 위치에서 이어갈 수 있습니다.
      <button onClick={pause}>추론 일시 중지</button>
    </div> : remaining.length > 1 && <div className="al-notice">
      이 브라우저에서 추론할 작업이 {remaining.length}개 있습니다.
      <button disabled={busy !== null || Boolean(unsupported)} onClick={() => void run(remaining)}>모두 추론 계속</button>
    </div>}
    {!jobs && !error && <p role="status">검수 목록을 불러오는 중…</p>}
    {jobs?.length === 0 && !error && <section className="al-empty">
      <h2>검수할 임시 데이터셋이 없습니다.</h2>
      <p>프로젝트에서 원본 데이터셋을 선택한 뒤 오토 라벨링을 시작하세요.</p>
      <a className="al-button al-primary" href={appHref("/projects")} onClick={followAppLink}>데이터셋 선택</a>
    </section>}
    {jobs?.map(job => {
      const ready = job.status === "ready";
      const resume = Boolean(job.reviewed || job.cursor);
      const running = progress?.id === job.id;
      const done = ready ? job.reviewed : running ? progress.done : job.processed;
      const percent = job.total ? (done / job.total) * 100 : 0;
      const href = appHref(`/auto-labeling/${job.id}`);
      const name = `${job.dataset_name} (오토 라벨링)`;
      return <article className="al-job" key={job.id} aria-busy={busy === job.id}>
        <Preview imageId={job.thumbnail_image_id} />
        <div className="al-description">
          <div className="al-title">
            <h2>{ready ? <a href={href} onClick={followAppLink}>{name}</a> : name}</h2>
            <span className={`al-tag${running || (ready && resume) ? "" : " al-muted"}`}>{running && !ready ? "추론 중" : autoLabelState(job)}</span>
            <button className="al-trash" aria-label={`${name} 삭제`} title="임시 작업 삭제"
              disabled={busy !== null || Boolean(progress)} onClick={() => void discard(job)}><Icon name="trash" size={17} /></button>
          </div>
          <p>{modelLabel(job.model)} · {job.class_name} · 신뢰도 임계값 {job.threshold.toFixed(2)}</p>
          <div className="al-progress">{ready ? "검수" : "추론"}<strong>{format(done)} / {format(job.total)}장</strong>
            <b>{done === job.total ? 100 : Math.min(99, Math.round(percent))}%</b>
          </div>
          <div className="al-bar"><i style={{ width: `${percent}%` }} /></div>
          <div className="al-resume">
            <Icon name={ready && !resume ? "check" : "clock"} size={17} />
            <span>{running && !ready ? "이 브라우저에서 추론 중" : resumeText(job)}</span>
            {ready && <a className={`al-button${resume ? " al-primary" : ""}`} onClick={followAppLink} href={href}>
              <Icon name="play" size={16} />{resume ? "이어서 검수" : "검수 시작"}
            </a>}
            {!ready && !progress && <button disabled={busy !== null || Boolean(unsupported)} onClick={() => void run([job])}>
              <Icon name="play" />추론 계속
            </button>}
          </div>
        </div>
      </article>;
    })}
  </>;
}
