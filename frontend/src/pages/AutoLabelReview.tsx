import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import {
  completeAutoLabel, getAutoLabel, getAutoLabelBoxes, saveAutoLabel,
  type AutoLabelReviewData, type Decision, type Detection,
} from "../api/autoLabel";
import { ApiError, imageResourceUrl, invalidateStorageQuotaCache } from "../api/client";
import { Brand } from "../components/AppShell";
import { prefetchAuthenticatedResource, prepareAuthenticatedImage } from "../components/AuthenticatedImage";
import { Icon } from "../components/Icon";
import { SelectMenu } from "../components/SelectMenu";
import { appHref, followAppLink, navigateWithinApp } from "../navigation";
import { useWorkspace } from "../store/workspace";
import {
  adjacentFrame, applyReviewUpdate, matchesReviewFilter, nextPending, type ReviewFilter, type Vote,
} from "../utils/autoLabelReview";
import { CLASS_COLOR_PRESETS } from "../utils/classColors";
import "../styles/autoLabelReview.css";

const labels = { all: "전체 이미지", pending: "미검수", pass: "PASS", fail: "FAIL" };
const number = (value: number) => value.toLocaleString("ko-KR");
const message = (reason: unknown) => reason instanceof Error ? reason.message : "서버에 연결할 수 없습니다.";
const list = () => navigateWithinApp(appHref("/auto-labeling"), true);

export function AutoLabelReview({ jobId }: { jobId: number }) {
  const { active, userId } = useWorkspace();
  if (active?.role !== "owner" && active?.role !== "editor") {
    return <main className="alr alr-notice" data-theme="dark">
      오토 라벨링 검수 권한을 확인해 주세요.
      <a href={appHref("/projects")} onClick={followAppLink}>프로젝트로 돌아가기</a>
    </main>;
  }
  return <LoadReview key={`${userId}:${active.id}:${jobId}`} jobId={jobId} />;
}

function LoadReview({ jobId }: { jobId: number }) {
  const [initial, setInitial] = useState<AutoLabelReviewData | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  function reload() {
    setError("");
    setInitial(null);
    setAttempt(value => value + 1);
  }
  useEffect(() => {
    const controller = new AbortController();
    void getAutoLabel(jobId, controller.signal).then(data => {
      if (controller.signal.aborted) return;
      if (data.status !== "ready") setError("추론을 마친 뒤 검수할 수 있습니다.");
      else if (!data.frames[data.cursor] || data.frames.length !== data.total) setError("검수할 이미지 목록이 올바르지 않습니다.");
      else setInitial(data);
    }).catch(reason => {
      if (!controller.signal.aborted) setError(message(reason));
    });
    return () => controller.abort();
  }, [jobId, attempt]);

  if (initial) return <Review initial={initial} reload={reload} />;
  return <main className="alr alr-notice" data-theme="dark">
    <div role="status">{error || "저장한 검수 위치를 불러오는 중…"}</div>
    <div className="alr-row">
      <button onClick={list}>검수 목록</button>
      {error && <button onClick={reload}>다시 시도</button>}
    </div>
  </main>;
}

// The image and its predictions can arrive in either order. Never display
// predictions from an earlier page or enable a vote on a partial frame.
function useReviewFrame(job: AutoLabelReviewData, previous: number, next: number, pending: number) {
  const { cursor, frames, id } = job;
  const imageId = frames[cursor].image_id;
  const start = Math.floor(cursor / 32) * 32;
  const [attempt, setAttempt] = useState(0);
  const [image, setImage] = useState<{ id: number; src?: string; error?: string }>();
  const [page, setPage] = useState<{ start: number; items?: Detection[][]; error?: string }>();

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let release: (() => void) | undefined;
    void prepareAuthenticatedImage(imageResourceUrl(imageId), signal).then(decoded => {
      if (signal.aborted) return decoded.release();
      release = decoded.release;
      setImage({ id: imageId, src: decoded.image.src });
    }).catch(reason => {
      if (!signal.aborted) setImage({ id: imageId, error: message(reason) });
    });
    return () => {
      controller.abort();
      release?.();
    };
  }, [imageId, attempt]);

  useEffect(() => {
    const controller = new AbortController();
    void getAutoLabelBoxes(id, start, controller.signal).then(({ items }) => {
      if (!controller.signal.aborted) setPage({ start, items });
    }).catch(reason => {
      if (!controller.signal.aborted) setPage({ start, error: message(reason) });
    });
    return () => controller.abort();
  }, [id, start, attempt]);

  useEffect(() => {
    const controller = new AbortController();
    for (const position of new Set([pending, previous, next])) {
      if (position >= 0 && position !== cursor) {
        void prefetchAuthenticatedResource(imageResourceUrl(frames[position].image_id), controller.signal)
          .catch(() => { /* Selecting the frame will retry the download. */ });
      }
    }
    return () => controller.abort();
  }, [frames, cursor, previous, next, pending]);

  const current = image?.id === imageId ? image : undefined;
  const batch = page?.start === start ? page : undefined;
  const boxes = batch?.items?.[cursor - start];
  const error = current?.error || batch?.error || (batch?.items && !boxes ? "탐지 결과가 없습니다." : "");
  return {
    src: current?.src, boxes, error,
    retry() {
      setImage(undefined);
      setPage(undefined);
      setAttempt(value => value + 1);
    },
  };
}

function ReviewImage({ job, src, boxes, zoom }: {
  job: AutoLabelReviewData; src: string; boxes: Detection[]; zoom: number;
}) {
  const frame = job.frames[job.cursor];
  const classes = useMemo(() => new Map(job.model_classes.map(({ class_id, name }, index) =>
    [class_id, { name, color: CLASS_COLOR_PRESETS[index % CLASS_COLOR_PRESETS.length].value }])), [job.model_classes]);
  const viewport = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const area = viewport.current!;
    area.scrollLeft = (area.scrollWidth - area.clientWidth) / 2;
    area.scrollTop = (area.scrollHeight - area.clientHeight) / 2;
  }, [zoom, src]);
  const aspect = frame.width / frame.height;
  return <div ref={viewport} className="alr-viewport" data-pan={zoom > 1}
    onPointerDown={event => {
      if (zoom > 1 && event.button === 0 && event.pointerType === "mouse") {
        event.currentTarget.setPointerCapture(event.pointerId);
      }
    }}
    onPointerMove={event => {
      if (event.currentTarget.hasPointerCapture(event.pointerId) && event.pointerType === "mouse") {
        event.currentTarget.scrollBy(-event.movementX, -event.movementY);
      }
    }}>
    <div className="alr-frame" style={{
      aspectRatio: aspect,
      width: `calc(min(100cqw, ${100 * aspect}cqh) * ${zoom})`,
    }}>
      <img src={src} alt={frame.filename} draggable={false} />
      {boxes.map(({ cx, cy, w, h, confidence, class_id = job.model_class_id }, i) => {
        const x = cx - w / 2, y = cy - h / 2;
        const label = classes.get(class_id);
        return <div key={i} className="alr-box" style={{
          borderColor: label?.color,
          left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%`,
        }}>
          <span style={{ backgroundColor: label?.color,
            [y < .06 ? "top" : "bottom"]: y < .06 ? 0 : "100%", [cx > .85 ? "right" : "left"]: -2 }}>
            {label?.name ?? `#${class_id}`} {confidence.toFixed(2)}
          </span>
        </div>;
      })}
    </div>
  </div>;
}

type Change = {
  cursor: number;
  vote?: Vote;
  undoing?: boolean;
  filter?: ReviewFilter;
  exit?: boolean;
};

function Review({ initial, reload }: { initial: AutoLabelReviewData; reload: () => void }) {
  const [{ job, undo }, setReview] = useState({ job: initial, undo: [] as Vote[] });
  const { cursor, frames, total } = job;
  const current = frames[cursor];
  const [filter, setFilter] = useState<ReviewFilter>("all");
  const [threshold, setThreshold] = useState(initial.threshold);
  const [auto, setAuto] = useState(true);
  const [visible, setVisible] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const leaving = useRef(false);
  const mounted = useRef(true);
  const [failure, setFailure] = useState<{ error: string; retry?: Change }>();
  const [fullscreenError, setFullscreenError] = useState("");
  const workspace = useRef<HTMLElement>(null);
  const dirty = threshold !== job.threshold;
  const locked = busy || !!failure;

  const counts = useMemo(() => {
    const values = { all: frames.length, pending: 0, pass: 0, fail: 0 };
    for (const row of frames) values[row.decision ?? "pending"]++;
    return values;
  }, [frames]);
  const reviewed = total - counts.pending;
  const percent = reviewed / total * 100;
  const previous = adjacentFrame(frames, cursor, -1, filter);
  const next = adjacentFrame(frames, cursor, 1, filter);
  const pending = nextPending(frames, cursor);
  const image = useReviewFrame(job, previous, next, pending);
  const canVote = !locked && !!image.src && !!image.boxes;
  const name = job.dataset_name + " (오토 라벨링)";
  const classNames = job.model_classes.map(item => item.name).join(", ");

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    const guard = (event: Event) => {
      if (!leaving.current && (writing.current || dirty)) event.preventDefault();
    };
    window.addEventListener("beforeunload", guard);
    window.addEventListener("annodock:before-navigate", guard);
    return () => {
      window.removeEventListener("beforeunload", guard);
      window.removeEventListener("annodock:before-navigate", guard);
    };
  }, [dirty]);

  async function save(change: Change) {
    if (writing.current) return;
    const { vote, filter: selected = filter, undoing = false } = change;
    const update = { version: job.version, threshold, cursor: change.cursor, vote };
    writing.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      const saved = await saveAutoLabel(job.id, update);
      if (!mounted.current) return;
      const result = applyReviewUpdate(job, update, saved, undo, undoing);
      setReview(result);
      setFilter(matchesReviewFilter(result.job.frames[change.cursor], selected) ? selected : "all");
    } catch (reason) {
      if (!mounted.current) return;
      const stale = reason instanceof ApiError && [404, 409].includes(reason.status);
      setFailure({ error: message(reason), retry: stale ? undefined : change });
      return;
    } finally {
      writing.current = false;
      if (mounted.current) setBusy(false);
    }
    if (change.exit) {
      leaving.current = true;
      list();
    }
  }

  useEffect(() => {
    if (!dirty || locked) return;
    const timer = window.setTimeout(() => void save({ cursor }), 300);
    return () => window.clearTimeout(timer);
  }, [dirty, threshold, cursor, locked]);

  function exit() {
    if (dirty) void save({ cursor, exit: true });
    else list();
  }

  function move(position: number, selected = filter) {
    if (locked || position < 0) return;
    if (position === cursor) setFilter(selected);
    else void save({ cursor: position, filter: selected });
  }
  function vote(decision: NonNullable<Decision>) {
    if (!canVote) return;
    void save({ cursor: auto ? pending : cursor, vote: { position: cursor, decision, threshold } });
  }
  function undoVote() {
    const last = undo.at(-1);
    if (!locked && last) void save({ cursor: last.position, vote: last, undoing: true });
  }

  useEffect(() => {
    function keydown(event: KeyboardEvent) {
      if (confirming || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey ||
        event.repeat || event.isComposing || workspace.current?.querySelector("[role=listbox]")) return;
      if (event.target instanceof HTMLInputElement && event.key.startsWith("Arrow")) return;
      switch (event.code === "KeyB" ? "b" : event.key.toLowerCase()) {
        case "1": vote("pass"); break;
        case "2": vote("fail"); break;
        case "b": setVisible(value => !value); break;
        case "arrowleft": move(previous); break;
        case "arrowright": move(next); break;
        case "backspace": undoVote(); break;
        default: return;
      }
      event.preventDefault();
    }
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  });

  async function complete() {
    if (writing.current || dirty || counts.pending) return;
    writing.current = true;
    setBusy(true);
    setFailure(undefined);
    try {
      const { pass_id, fail_id } = await completeAutoLabel(job.id, job.version);
      invalidateStorageQuotaCache();
      if (!mounted.current) return;
      writing.current = false;
      navigateWithinApp(appHref(`/projects?auto_label_pass=${pass_id}&auto_label_fail=${fail_id}`), true);
    } catch (reason) {
      if (!mounted.current) return;
      setFailure({ error: message(reason) });
      setBusy(false);
      writing.current = false;
      setConfirming(false);
    }
  }

  async function toggleFullscreen() {
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await workspace.current?.requestFullscreen();
    } catch {
      setFullscreenError("이 환경에서는 전체 화면으로 전환할 수 없습니다.");
    }
  }

  return <main ref={workspace} className="alr" data-theme="dark">
    <header className="alr-row alr-header">
      <Brand inverse /><span className="alr-divider" />
      <div className="alr-title">
        <button className="alr-plain alr-name" onClick={exit} disabled={locked} aria-label="검수 목록" title={name}>
          <span>오토 라벨링</span><Icon name="chevron-right" size={17} />
          <b>{name}</b>
        </button>
        {job.model_classes.length > 1 && <span className="alr-classes" title={classNames}>
          클래스 {job.model_classes.length}개 · {classNames}
        </span>}
      </div>
      <div className="alr-space" />
      <div className="alr-row alr-saved" role="status">
        <Icon name="cloud-check" size={19} />
        {failure ? "저장 확인 필요" : busy || dirty ? "저장 중…" : "자동 저장 완료"}
      </div>
      <span className="alr-divider" />
      <button className="btn btn-secondary" onClick={exit} disabled={locked}>저장 후 나가기</button>
      <button className="btn btn-primary alr-finish" onClick={() => setConfirming(true)}
        disabled={locked || dirty || counts.pending > 0}
        title={counts.pending ? `미검수 ${number(counts.pending)}장 남음` : "결과 확인"}><Icon name="check" size={16} />검수 완료</button>
    </header>
    {failure && <div className="alr-row alr-error" role="alert">
      <span>저장 결과를 확인하세요. {failure.error}</span>
      {failure.retry && <button onClick={() => void save(failure.retry!)}>다시 시도</button>}
      <button onClick={reload}>서버에서 다시 불러오기</button>
    </div>}
    {fullscreenError && <div className="alr-row alr-error" role="alert">
      {fullscreenError}<button onClick={() => setFullscreenError("")}>닫기</button>
    </div>}
    <div className="alr-row alr-tools">
      <div className="alr-filter">
        <SelectMenu ariaLabel="판정 필터" value={filter} disabled={locked}
          options={(Object.keys(labels) as ReviewFilter[]).filter(key => counts[key]).map(value => ({ value, label: labels[value] }))}
          onChange={value => {
            const selected = value as ReviewFilter;
            move(selected === "all" ? cursor : adjacentFrame(frames, -1, 1, selected), selected);
          }} />
      </div>
      <span className="alr-current">{number(cursor + 1)} <span>/ {number(total)}</span></span>
      <span className="alr-divider" />
      <span className="alr-file code-text" title={current.filename}>{current.filename}</span>
      <span aria-live="polite" className={`alr-chip alr-${current.decision ?? "pending"}`}
        title="판정 당시의 임계값을 변경하려면 다시 판정하세요.">
        {labels[current.decision ?? "pending"]}
        {current.threshold !== null && current.threshold !== threshold && ` · ${current.threshold.toFixed(2)}`}
      </span>
      <div className="alr-space" />
      <label className="alr-row alr-level" title="이 임계값 이상인 박스를 표시합니다. 이전 판정의 임계값은 그대로 유지합니다.">
        신뢰도 임계값
        <input type="range" aria-label="신뢰도 임계값" min={.1} max={1} step={.01} value={threshold}
          disabled={locked}
          onChange={event => setThreshold(event.currentTarget.valueAsNumber)}
          style={{ backgroundImage: `linear-gradient(to right, var(--pass) ${(threshold - .1) / .9 * 100}%, #414957 0)` }} />
        <output className="code-text">{threshold.toFixed(2)}</output>
      </label>
      <span className="alr-divider" />
      <button className="alr-plain alr-eye" onClick={() => setVisible(!visible)} aria-pressed={visible} aria-keyshortcuts="B">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
          aria-hidden="true">
          <path d="M2 12s3.1-7 10-7 10 7 10 7-3.1 7-10 7S2 12 2 12Z" /><circle cx="12" cy="12" r="3" />
        </svg>
        박스 표시 <kbd>B</kbd>
      </button>
      <span className="alr-divider" />
      <div className="alr-row alr-zoom">
        <button className="alr-plain" aria-label="축소" disabled={zoom <= .5} onClick={() => setZoom(zoom - .25)}>
          <Icon name="minus" size={16} />
        </button>
        <button className="alr-plain" aria-label="화면에 맞춤" onClick={() => setZoom(1)}>
          {zoom * 100}%
        </button>
        <button className="alr-plain" aria-label="확대" disabled={zoom >= 3} onClick={() => setZoom(zoom + .25)}>
          <Icon name="plus" size={16} />
        </button>
        <span className="alr-divider" />
        <button className="alr-plain" aria-label="전체 화면" onClick={() => void toggleFullscreen()}>
          <Icon name="expand" size={18} />
        </button>
      </div>
    </div>
    <section className="alr-stage" aria-label="오토 라벨링 검수">
      <button className="alr-prev" aria-label="이전 이미지" aria-keyshortcuts="ArrowLeft"
        disabled={locked || previous < 0} onClick={() => move(previous)}><Icon name="chevron-left" size={26} /></button>
      {image.error ? <div role="alert" className="alr-notice">{image.error}<button onClick={image.retry}>다시 시도</button></div>
        : image.src && image.boxes
          ? <ReviewImage job={job} src={image.src} zoom={zoom}
              boxes={visible ? image.boxes.filter(box => box.confidence >= threshold) : []} />
          : <div className="alr-notice" role="status">이미지와 탐지 결과를 불러오는 중…</div>}
      <button className="alr-next" aria-label="다음 이미지" aria-keyshortcuts="ArrowRight"
        disabled={locked || next < 0} onClick={() => move(next)}><Icon name="chevron-right" size={26} /></button>
    </section>
    <div className="alr-rail"><div style={{ width: `${percent}%` }} /></div>
    <footer className="alr-dock">
      <div>
        <div className="alr-row alr-progress">
          <span>검수</span><strong>{number(reviewed)} <em>/ {number(total)}장</em></strong>
          <b>{counts.pending ? Math.min(99, Math.round(percent)) : 100}%</b>
        </div>
        <div className="alr-row alr-sub">
          <i /> PASS {number(counts.pass)} <i /> FAIL {number(counts.fail)} <i /> 미검수 {number(counts.pending)}
        </div>
      </div>
      <div className="alr-row alr-votes">
        <button className="alr-accept" disabled={!canVote} onClick={() => vote("pass")} aria-keyshortcuts="1">
          <Icon name="check" size={23} /> PASS <kbd>1</kbd>
        </button>
        <button className="alr-reject" disabled={!canVote} onClick={() => vote("fail")} aria-keyshortcuts="2">
          <Icon name="x" size={22} /> FAIL <kbd>2</kbd>
        </button>
      </div>
      <div className="alr-row alr-more">
        <button className="btn btn-secondary" disabled={locked || !undo.length} onClick={undoVote}
          aria-keyshortcuts="Backspace" title="판정 취소 (Backspace)">
          <Icon name="undo" size={17} /> 판정 취소
        </button>
        <span className="alr-divider" />
        <button className="alr-plain" role="switch" aria-checked={auto} onClick={() => setAuto(!auto)}>
          다음 미검수로 자동 이동 <span className="alr-switch" />
        </button>
      </div>
    </footer>
    {confirming && <FinishDialog name={job.dataset_name} pass={counts.pass} fail={counts.fail}
      busy={busy} close={() => setConfirming(false)} submit={() => void complete()} />}
  </main>;
}

function FinishDialog({ name, pass, fail, busy, close, submit }: {
  name: string; pass: number; fail: number; busy: boolean; close: () => void; submit: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  const temporary = name + " (오토 라벨링)";
  return <dialog ref={dialog} className="alr-confirm" aria-labelledby="alr-confirm-title"
    onCancel={event => { event.preventDefault(); if (!busy) close(); }}>
    <div className="alr-row alr-top">
      <h2 id="alr-confirm-title">검수를 완료할까요?</h2>
      <div className="alr-space" />
      <button className="alr-plain" aria-label="닫기" disabled={busy} onClick={close}><Icon name="x" size={20} /></button>
    </div>
    <div className="alr-body">
      <div className="alr-row alr-recap">
        <strong>{temporary}</strong><div className="alr-space" /><span>{number(pass + fail)}장 모두 검수</span>
      </div>
      <div className="alr-split"><div style={{ width: `${100 * pass / (pass + fail)}%` }} /></div>
      <div className="alr-row alr-split-text">
        <b>PASS {number(pass)}장</b><div className="alr-space" /><b>FAIL {number(fail)}장</b>
      </div>
      <div className="alr-row alr-results-title">생성할 데이터셋<div className="alr-space" /><span>총 {number(pass + fail)}장</span></div>
      <div className="alr-results">
        {(["pass", "fail"] as const).map(decision => <div key={decision} className="alr-row">
          <span className={`alr-chip alr-${decision}`}>{labels[decision]}</span>
          <b>{name}_{decision}</b><div className="alr-space" /><span>{number(decision === "pass" ? pass : fail)}장</span>
        </div>)}
      </div>
      <div className="note alr-info">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8"
          strokeLinecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 11v5m0-9v.3" /></svg>
        <span>결과를 만들면 검수용 임시 데이터셋만 삭제됩니다.<br />원본 데이터셋과 다른 검수 작업은 그대로 유지됩니다.</span>
      </div>
    </div>
    <div className="alr-row alr-actions">
      <button className="btn btn-secondary" autoFocus onClick={close} disabled={busy}>검수로 돌아가기</button>
      <button className="btn btn-primary alr-finish" onClick={submit} disabled={busy}>
        <Icon name="check" size={18} />{busy ? "결과 만드는 중…" : "완료하고 결과 만들기"}
      </button>
    </div>
  </dialog>;
}
