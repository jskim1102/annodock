import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import {
  discardAutoLabel, startAutoLabels, startRunAutoLabels, uploadAutoLabels, type AutoLabelJob,
} from "../api/autoLabel";
import { getRuns, type RunCheckpoint, type RunSummary } from "../api/training";
import { runAutoLabels, webgpuSupportError } from "../api/webgpu";
import { ApiError, getDatasetImages, getProjects, imageResourceUrl, type ProjectDatasetRow, type ProjectRow } from "../api/client";
import { AppShell } from "../components/AppShell";
import { AuthenticatedImage } from "../components/AuthenticatedImage";
import { Icon } from "../components/Icon";
import { autoLabelState, useAutoLabels } from "../hooks/useAutoLabels";
import { appHref, followAppLink, navigateWithinApp } from "../navigation";
import { useAuthSession } from "../store/auth";
import { useWorkspace } from "../store/workspace";
import { CLASS_COLOR_PRESETS } from "../utils/classColors";
import { getProjectSelectionRows } from "../utils/datasetSelectionSummary";
import { useNearViewport } from "../utils/useNearViewport";

const format = (n: number) => n.toLocaleString("ko-KR");

// A copied URL never grants permission to begin GPU work.
let pendingRun: { workspace: number; ids: number[] } | null = null;

// deep-i v3 07 · 08: 위쪽 막대가 있는 일반 화면 (라이트 · 다크). 검수 화면(09 · 10)만 전용 다크다.
export function AutoLabelPage({ datasetIds }: { datasetIds?: string }) {
  const { active } = useWorkspace();
  const { user } = useAuthSession();
  const canAutoLabel = active?.role === "owner" || active?.role === "editor";
  const setup = datasetIds !== undefined;

  return <AppShell active="projects" mainClassName={setup ? "auto-label-page is-setup" : "auto-label-page"}>
    <header className="page-head">
      <div>
        <p className="kicker" aria-hidden="true">{setup ? "Auto labeling" : "Review queue"}</p>
        <h1>오토 라벨링 {setup ? "설정" : "검수"}</h1>
        <p className="page-head-sub">{setup ? "선택한 원본은 그대로 두고, 검수할 임시 데이터셋을 각각 만듭니다."
          : "임시 데이터셋을 선택하면 마지막으로 저장한 위치에서 이어집니다."}</p>
      </div>
      <div className="page-head-actions">
        <a className="btn btn-ghost" href={appHref("/projects")} onClick={followAppLink}>
          <Icon name="chevron-left" size={18} />프로젝트로 돌아가기
        </a>
      </div>
    </header>
    {!canAutoLabel ? <p className="al-alert" role="alert">오토 라벨링 권한을 확인해 주세요.</p>
      : setup ? <Setup key={user?.id + "/" + active.id + "/" + datasetIds} datasetIds={datasetIds}
        workspace={active.id} personal={active.kind === "personal"} userId={user?.id} />
        : <ReviewList workspace={active.id} canDiscard={active.role === "owner"} />}
  </AppShell>;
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

async function loadSetup(input: string, signal: AbortSignal): Promise<Source[]> {
  const ids = input.split(",").map(Number);
  if (!/^[1-9]\d*(,[1-9]\d*)*$/.test(input) || ids.length > 200 ||
      !ids.every(Number.isSafeInteger) || new Set(ids).size !== ids.length) {
    throw new Error("프로젝트에서 데이터셋을 1개 이상 200개 이하로 선택하세요.");
  }
  const { items } = await getProjects(signal);
  const available = new Map<number, Source>();
  for (const project of items) {
    for (const dataset of getProjectSelectionRows(project.datasets)) {
      available.set(dataset.id, { dataset, project });
    }
  }
  return ids.map(id => {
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
}

const separator = /[,，\r\n]/;

function parseNames(tags: string[], draft: string) {
  const names = new Map(tags.map(name => [name.toLowerCase(), name]));
  for (const part of draft.split(separator)) {
    const name = part.normalize().trim().replace(/\s+/g, " ");
    const key = name.toLowerCase();
    if (!name || names.has(key)) continue;
    if ([...name].length > 64) return { error: "객체 이름은 하나당 64자까지 입력할 수 있습니다." };
    names.set(key, name);
    if (names.size > 100) return { error: "객체 이름은 한 번에 100개까지 입력할 수 있습니다." };
  }
  return { names: [...names.values()] };
}

const modes = { names: "객체명 입력", run: "학습 가중치", upload: "파일 업로드" };
type Mode = keyof typeof modes;

const defaultCheckpoints: RunCheckpoint[] = ["best.pt", "last.pt"];

async function loadTrainingHistory(signal: AbortSignal, personal: boolean, userId?: number) {
  const choices = new Map<number, RunSummary>();
  let offset = 0;
  while (!signal.aborted) {
    const page = await getRuns("ended", offset, 200, signal, { forAutoLabel: true });
    for (const run of page.items) {
      // Older servers return the full history. Only personal runs omit the creator there.
      const mine = run.created_by != null ? run.created_by === userId : personal || !!run.checkpoints;
      if (mine && run.state === "done" && !run.artifacts_deleted_at && /^yolo26[nsmlx]\.pt$/.test(run.weights)
          && run.checkpoints?.length !== 0) choices.set(run.id, run);
    }
    offset += page.items.length;
    if (!page.items.length || offset >= page.total) break;
  }
  return [...choices.values()];
}

function Setup({ datasetIds, workspace, personal, userId }: {
  datasetIds: string; workspace: number; personal: boolean; userId?: number;
}) {
  const [sources, setSources] = useState<Source[]>();
  const [attempt, setAttempt] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [mode, setMode] = useState<Mode>("names");
  const [runs, setRuns] = useState<RunSummary[]>();
  const [runError, setRunError] = useState("");
  const [retry, setRetry] = useState(0);
  const [runId, setRunId] = useState<number>();
  const [checkpoint, setCheckpoint] = useState<RunCheckpoint>("best.pt");
  const [file, setFile] = useState<File>();
  const [progress, setProgress] = useState(0);
  const [tags, setTags] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const [threshold, setThreshold] = useState(.5);
  const mounted = useRef(false);
  const unsupported = webgpuSupportError();

  useEffect(() => {
    if (mode !== "run") return;
    const controller = new AbortController();
    setRunError("");
    setRuns(undefined);
    void loadTrainingHistory(controller.signal, personal, userId).then(items => {
      if (!controller.signal.aborted) setRuns(items);
    }).catch(() => {
      if (!controller.signal.aborted) setRunError("AI 학습 내역을 불러오지 못했습니다.");
    });
    return () => controller.abort();
  }, [mode, retry, personal, userId]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    setError(null);
    void loadSetup(datasetIds, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setSources(result);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "설정을 불러오지 못했습니다.");
    });
    return () => { mounted.current = false; controller.abort(); };
  }, [datasetIds, attempt]);

  if (!sources) return error ? <div className="al-alert" role="alert">{error}
    <button className="btn btn-secondary btn-sm" onClick={() => setAttempt(value => value + 1)}>다시 시도</button>
  </div> : <p className="al-status" role="status">설정을 불러오는 중…</p>;

  const { names, error: nameError } = parseNames(tags, draft);
  const hasDraft = /[^\s,，]/.test(draft);
  const selected = runs?.find(item => item.id === runId);
  const checkpoints = selected?.checkpoints ?? defaultCheckpoints;
  const chosen = checkpoints.includes(checkpoint) ? checkpoint : checkpoints[0];
  const canStart = !busy && !unsupported && (mode === "names" ? tags.length > 0 && !hasDraft
    : mode === "run" ? !!selected : !!file);
  const addNames = () => {
    if (!hasDraft || !names) return;
    setError(null);
    setTags(names);
    setDraft("");
    input.current?.focus();
  };
  const remove = (name: string) => {
    setError(null);
    setTags(tags.filter(tag => tag !== name));
    input.current?.focus();
  };
  const total = sources.reduce((sum, { dataset }) => sum + dataset.image_count, 0);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!canStart) return;
    setBusy(true);
    setProgress(0);
    setError(null);
    try {
      const options = { dataset_ids: sources.map(({ dataset }) => dataset.id), threshold };
      const { ids } = mode === "names" ? await startAutoLabels({ ...options, class_names: tags })
        : mode === "run" ? await startRunAutoLabels({ ...options, run_id: selected!.id, checkpoint: chosen })
        : await uploadAutoLabels(options, file!, setProgress);
      if (!mounted.current) return;
      pendingRun = { workspace, ids };
      if (!navigateWithinApp(appHref(`/auto-labeling?run=${ids.join(",")}`), true)) pendingRun = null;
    } catch (reason) {
      if (mode !== "names" && reason instanceof ApiError &&
        (reason.status === 405 || (reason.status === 404 && reason.detail === "Not Found"))) {
        setError("현재 서버에는 가중치 추론 기능이 아직 반영되지 않았습니다.");
      } else {
        setError(reason instanceof Error ? reason.message : "오토 라벨링을 시작하지 못했습니다.");
      }
    } finally {
      setBusy(false);
    }
  };

  return <form className="al-setup" onSubmit={submit}>
    <section className="card card-pad al-panel">
      <div className="sec"><span className="sec-num">01</span><h2>선택한 데이터셋</h2>
        <span className="al-count">{sources.length}개 · {format(total)}장</span></div>
      <div className="al-sources">
        {sources.map(({ dataset, project }) => (
          <article className="al-source" key={dataset.id}>
            <div className="al-source-main">
              <Preview imageId={dataset.thumbnail_image_id} datasetId={dataset.id} />
              <div className="al-source-text">
                <small>{project.name}</small>
                <h3>{dataset.name}</h3>
                <p>{format(dataset.image_count)}장</p>
              </div>
            </div>
            <div className="al-target"><Icon name="branch" size={17} />
              <span>{dataset.name} (오토 라벨링)</span><span className="tag tag-accent">임시</span>
            </div>
          </article>
        ))}
      </div>
    </section>
    <section className="card card-pad al-panel">
      <div className="sec"><span className="sec-num">02</span><h2>추론 설정</h2>
        <span className="tag tag-accent"><span className="dot" />WebGPU</span></div>
      <fieldset className="al-options" disabled={busy}>
        <div className="al-modes" role="group" aria-label="추론 방식">
          {(Object.keys(modes) as Mode[]).map(key => <button key={key} type="button"
            aria-pressed={key === mode} onClick={() => { setMode(key); setError(null); }}>
            {modes[key]}
          </button>)}
        </div>
        {mode === "names" ? <div className="field al-classes">
          <label htmlFor="al-class-names">탐지할 객체</label>
          <div className="al-class-entry">
            <textarea id="al-class-names" ref={input} className="input" rows={1} value={draft}
              placeholder={tags.length ? "객체 추가" : "예) 사람, 트럭, 지게차"}
              aria-describedby={nameError ? "al-class-hint al-class-error" : "al-class-hint"} aria-invalid={!!nameError}
              onChange={event => { setError(null); setDraft(event.currentTarget.value); }}
              onKeyDown={event => {
                if (event.nativeEvent?.isComposing || event.keyCode === 229) return;
                if (event.key === "Enter") {
                  event.preventDefault();
                  addNames();
                } else if (event.key === "Backspace" && !draft && tags.length) {
                  event.preventDefault();
                  const last = tags[tags.length - 1];
                  remove(last);
                  setDraft(last);
                }
              }} />
            <button type="button" className="btn btn-primary" disabled={!hasDraft || !!nameError}
              onClick={addNames}>입력</button>
          </div>
          <div className="hint" id="al-class-hint">한국어나 영어로 입력하세요. 여러 객체는 쉼표로 구분하세요.</div>
          {nameError && <div id="al-class-error" className="error-text" role="alert">{nameError}</div>}
          <div className="al-picked" aria-live="polite">
            {tags.map((name, index) => <button key={name} type="button" className="tag"
              aria-label={`${name} 삭제`} onClick={() => remove(name)}>
              <i className="dot" style={{ background: CLASS_COLOR_PRESETS[index % CLASS_COLOR_PRESETS.length].value }} />
              {name}<Icon name="x" size={13} />
            </button>)}
          </div>
        </div> : mode === "run" ? <div className="field al-weights">
          <label htmlFor="al-run">내 AI 학습 내역</label>
          {runError ? <div className="error-text" role="alert">{runError}
            <button type="button" className="btn btn-secondary btn-sm" onClick={() => setRetry(n => n + 1)}>다시 시도</button>
          </div> : !runs ? <div role="status" className="hint">AI 학습 내역을 불러오는 중…</div>
            : !runs.length ? <div className="hint">현재 워크스페이스에 내 계정으로 학습한 박스 가중치가 없습니다.</div>
              : <>
                <select className="input" id="al-run" value={selected?.id ?? ""}
                  onChange={e => { setRunId(Number(e.currentTarget.value)); setCheckpoint("best.pt"); setError(null); }}>
                  <option value="">학습 결과를 선택하세요</option>
                  {runs.map(run => <option key={run.id} value={run.id}>
                    #{run.id} · {run.run_name || run.dataset_name} · {run.weights}
                  </option>)}
                </select>
                {selected ? <>
                  {!!selected.class_names?.length && <div className="hint">
                    <div className="al-run-classes">
                      클래스 {selected.class_names.length}개 · {selected.class_names.join(", ")}
                    </div>
                  </div>}
                  <div className="al-checkpoints" role="group" aria-label="학습 가중치 파일">
                    {checkpoints.map(name => <button key={name} type="button" aria-pressed={name === chosen}
                      className="btn btn-secondary" onClick={() => { setCheckpoint(name); setError(null); }}>
                      {name}
                    </button>)}
                  </div>
                </> : <div className="hint">이 워크스페이스에서 내 계정으로 완료한 박스 학습만 표시합니다.</div>}
              </>}
        </div> : <div className="field al-weights">
          <label htmlFor="al-weight-file">YOLO 객체 탐지 가중치</label>
          <div className="al-file">
            <Icon name="upload" size={20} />
            <span>{file ? file.name : "가중치 파일 선택"}</span>
            {file && <small>{(file.size / 1024 ** 2).toFixed(1)} MB</small>}
            <input type="file" id="al-weight-file" accept=".pt,.onnx" aria-describedby="al-file-hint" onChange={e => {
              const next = e.currentTarget.files?.[0];
              if (!next) return;
              e.currentTarget.value = "";
              const warning = !/\.(pt|onnx)$/i.test(next.name) ? ".pt 또는 .onnx 파일을 선택해 주세요."
                : !next.size || next.size > 256 * 1024 ** 2 ? "빈 파일이나 256MB를 넘는 파일은 사용할 수 없습니다." : null;
              setFile(warning ? undefined : next);
              setError(warning);
            }} />
          </div>
          <div className="hint" id="al-file-hint">YOLOv8·11·26 .pt 또는 클래스 이름이 포함된 FP32 .onnx · 최대 256MB
            <br />시작하면 모델에 저장된 모든 클래스를 탐지합니다.</div>
        </div>}
        <div className="field al-level">
          <div className="al-level-head">
            <label htmlFor="al-threshold">신뢰도 임계값</label>
            <output className="code-text" htmlFor="al-threshold">{threshold.toFixed(2)}</output>
          </div>
          <input id="al-threshold" type="range" min={.1} max={1} step={.01} value={threshold}
            style={{ background: `linear-gradient(to right, var(--color-accent) ${(threshold - .1) / .9 * 100}%, var(--color-line) 0)` }}
            onChange={e => setThreshold(Number(e.currentTarget.value))} />
          <div className="al-level-ends" aria-hidden="true"><span>0.10</span><span>1.00</span></div>
        </div>
        <p className="note"><Icon name="tune" size={18} />
          <span>{threshold.toFixed(2)} 이상인 박스를 표시합니다. 검수 중에도 조절할 수 있습니다.</span></p>
      </fieldset>
    </section>
    {unsupported && <div className="al-alert" role="alert">{unsupported}</div>}
    {error && <div className="al-alert" role="alert">{error}</div>}
    <div className="card al-send">
      <Icon name="cpu" size={22} />
      <span className="al-send-text"><strong>이 브라우저에서 WebGPU로 추론합니다.</strong>
        <small>검수 목록을 벗어나면 추론이 일시 중지됩니다.</small></span>
      <button type="button" className="btn btn-secondary" disabled={busy} onClick={() => navigateWithinApp(appHref("/projects"))}>취소</button>
      <button type="submit" className="btn btn-primary btn-lg" disabled={!canStart}>
        <Icon name="auto-label" size={19} />{!busy ? "오토 라벨링 시작" : mode === "names" ? "시작하는 중…"
          : mode === "upload" && progress < 1 ? `업로드 중 ${Math.floor(progress * 100)}%` : "가중치 준비 중…"}
      </button>
    </div>
    <details className="al-info">
      <summary>검수 결과와 클래스는 어떻게 저장되나요?<Icon name="chevron-down" size={18} /></summary>
      <p>_pass에는 판정 당시 임계값 이상의 AI 박스가 저장됩니다. _fail에는 검수 중 수정한 라벨이 저장되고, 수정하지 않은 이미지는 라벨 없이 남습니다.</p>
      <p>프로젝트에 일치하는 클래스가 있으면 그대로 사용합니다. 새 클래스는 {mode === "names" ? "영어 이름" : "모델에 저장된 이름"}으로 저장합니다.</p>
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

function ReviewList({ workspace, canDiscard }: { workspace: number; canDiscard: boolean }) {
  const { jobs, error, refresh } = useAutoLabels(true);
  const { progress, run, pause, failure } = useInferenceQueue(workspace, jobs, refresh);
  const [busy, setBusy] = useState<number | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const remaining = jobs?.filter(job => job.status !== "ready") ?? [];
  const unsupported = remaining.length ? webgpuSupportError() : null;

  const discard = async (job: AutoLabelJob) => {
    if (busy !== null || progress || !window.confirm(
      `${job.dataset_name} (오토 라벨링) 작업을 삭제할까요?\n수정한 박스와 판정, 추론 결과를 복구할 수 없습니다. 원본은 유지됩니다.`,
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
    {error && <div className="al-alert" role="alert">{error}<button className="btn btn-secondary btn-sm" onClick={refresh}>다시 시도</button></div>}
    {actionError && <div className="al-alert" role="alert">{actionError}</div>}
    {(failure || unsupported) && <div className="al-alert" role="alert">{failure || unsupported}</div>}
    {progress ? <div className="al-notice" role="status">
      WebGPU로 추론 중입니다. 이 목록을 벗어나면 추론이 멈추고, 저장한 위치에서 이어갈 수 있습니다.
      <button className="btn btn-secondary btn-sm" onClick={pause}>추론 일시 중지</button>
    </div> : remaining.length > 1 && <div className="al-notice">
      이 브라우저에서 추론할 작업이 {remaining.length}개 있습니다.
      <button className="btn btn-secondary btn-sm" disabled={busy !== null || Boolean(unsupported)} onClick={() => void run(remaining)}>모두 추론 계속</button>
    </div>}
    {!jobs && !error && <p className="al-status" role="status">검수 목록을 불러오는 중…</p>}
    {jobs?.length === 0 && !error && <section className="card al-empty">
      <h2>검수할 임시 데이터셋이 없습니다.</h2>
      <p>프로젝트에서 원본 데이터셋을 선택한 뒤 오토 라벨링을 시작하세요.</p>
      <a className="btn btn-primary" href={appHref("/projects")} onClick={followAppLink}>데이터셋 선택</a>
    </section>}
    {jobs?.length ? <div className="al-jobs">{jobs.map(job => {
      const ready = job.status === "ready";
      const resume = Boolean(job.reviewed || job.cursor);
      const running = progress?.id === job.id;
      const done = ready ? job.reviewed : running ? progress.done : job.processed;
      const percent = job.total ? (done / job.total) * 100 : 0;
      const href = appHref(`/auto-labeling/${job.id}`);
      const name = `${job.dataset_name} (오토 라벨링)`;
      const classNames = job.model_classes.map(item => item.name);
      // v3: 검수 중 = 강조, 추론 중 = 정보, 그 밖 = 기본 tag
      const tone = running && !ready ? " tag-info" : ready && resume ? " tag-accent" : "";
      return <article className="card al-job" key={job.id} aria-busy={busy === job.id}>
        <Preview imageId={job.thumbnail_image_id} />
        <div className="al-description">
          <div className="al-meta">
            <span className={`tag${tone}`}><span className="dot" />{running && !ready ? "추론 중" : autoLabelState(job)}</span>
            <span title={classNames.join(", ")}>{job.weight_source && job.weight_source.label + " · "}{classNames.slice(0, 2).join(", ")}
              {classNames.length > 2 && ` 외 ${classNames.length - 2}개`} · 신뢰도 임계값 {job.threshold.toFixed(2)}</span>
          </div>
          <h2>{ready ? <a href={href} onClick={followAppLink}>{name}</a> : name}</h2>
          <div className="al-progress">{ready ? "검수" : "추론"}<strong>{format(done)} / {format(job.total)}장</strong>
            <b>{done === job.total ? 100 : Math.min(99, Math.round(percent))}%</b>
          </div>
          <span className="bar al-bar"><i style={{ width: `${percent}%` }} /></span>
        </div>
        <div className="al-resume">
          {ready && <a className={`btn ${resume ? "btn-primary" : "btn-secondary"}`} onClick={followAppLink} href={href}>
            <Icon name="play" size={16} />{resume ? "이어서 검수" : "검수 시작"}
          </a>}
          {!ready && running && <button className="btn btn-secondary" type="button" disabled><Icon name="cpu" size={18} />추론 중</button>}
          {!ready && !progress && <button className="btn btn-secondary" disabled={busy !== null || Boolean(unsupported)} onClick={() => void run([job])}>
            <Icon name="play" size={16} />추론 계속
          </button>}
          <small>{running && !ready ? "이 브라우저에서 추론 중" : resumeText(job)}</small>
        </div>
        {canDiscard && <button className="btn btn-ghost btn-sm icon-button al-trash" aria-label={`${name} 삭제`} title="임시 작업 삭제"
          disabled={busy !== null || Boolean(progress)} onClick={() => void discard(job)}><Icon name="trash" size={18} /></button>}
      </article>;
    })}</div> : null}
    {jobs?.length ? <p className="al-saved"><Icon name="cloud-check" size={19} />자동 저장</p> : null}
  </>;
}
