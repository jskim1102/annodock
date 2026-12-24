import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { ApiError } from "../api/client";
import {
  getLabelingTask, getLabelingTaskImage, saveLabelingDraft, skipLabelingTask, startLabelingTask, submitLabelingTask,
  type WorkBox, type WorkTask,
} from "../api/labelingWork";
import { Brand } from "../components/AppShell";
import { BboxCanvas, type EditorClass } from "../components/BboxCanvas";
import { Icon } from "../components/Icon";
import { ThemeToggle } from "../components/ThemeToggle";
import { WorkspaceDialog } from "../components/WorkspaceDialog";
import { type EditorBox, useAnnotationEdit } from "../hooks/useAnnotationEdit";
import { useBboxShortcuts } from "../hooks/useBboxShortcuts";
import { useAuthSession } from "../store/auth";
import { appHref, followAppLink } from "../navigation";
import { CLASS_COLOR_PRESETS } from "../utils/classColors";
import { toBoxDto, toEditorBox } from "./Viewer";

// resume — 받지 못한 그림 (?task= 로 고른 그림이면 그 번호). 「다시 시도」 가 같은 그림을 다시 받는다
type Empty = { kind: "none_left" | "missing" | "error"; message?: string; submitted?: boolean; resume?: number | null };
// version_conflict 의 current — 다른 창에서 먼저 저장한 임시 저장본
type SavedDraft = { version: number; boxes: WorkBox[]; changed: boolean };

const HOUR = 3_600_000;
const count = (value: number) => value.toLocaleString("ko-KR");
const errorText = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;
const errorCode = (reason: unknown) => reason instanceof ApiError
  ? (reason.detail as { code?: string } | undefined)?.code : undefined;
const savedDraft = (reason: unknown) => errorCode(reason) === "version_conflict"
  ? ((reason as ApiError).detail as { current?: SavedDraft }).current ?? null : null;
// 이 창에서 더 할 수 없는 그림: 24시간이 지났거나(410), 다른 창에서 이미 냈거나 건너뛰었다(404)
const stopOf = (reason: unknown) => reason instanceof ApiError
  ? reason.status === 410 ? "expired" as const : reason.status === 404 ? "gone" as const : null : null;
const deadline = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
// 같은 도형인가 — 서버가 다각형의 cx · cy · w · h 를 points 에서 다시 계산하므로 다각형은 points 로 비교한다
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9;
const sameShape = (a: WorkBox, b: WorkBox) => a.class_id === b.class_id && (a.points?.length || b.points?.length
  ? a.points?.length === b.points?.length && a.points!.every((value, index) => near(value, b.points![index]))
  : near(a.cx, b.cx) && near(a.cy, b.cy) && near(a.w, b.w) && near(a.h, b.h));
const sameBoxes = (a: WorkBox[], b: WorkBox[]) => a.length === b.length && a.every((shape, index) => sameShape(shape, b[index]));

export function timeLeft(ms: number): string {
  if (ms <= 0) return "제출 시간이 지났어요";
  // 내림, 24시간까지 — 받은 직후에도 24시간을 넘겨 보이지 않는다 (이 PC 시계가 서버보다 조금 늦어도)
  const minutes = Math.min(Math.floor(ms / 60_000), 24 * 60);
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours}시간 ${minutes % 60}분 남음` : `${minutes}분 남음`;
}

function editorBoxes(boxes: WorkBox[], { width, height }: WorkTask["image"]): EditorBox[] {
  // 서버 id 는 쓰지 않는다 — 편집기 안에서 고르는 번호만 있으면 된다
  return boxes.map((box, index) => toEditorBox({ ...box, id: index + 1 }, width, height));
}

/** 라벨링 스튜디오 항목에서 그림 한 장을 받아 지금 편집기로 그리고 낸다. 저장은 그 사람의 임시 저장본에만 한다. */
export function LabelingWorkPage({ listingId, taskId = null }: { listingId: number; taskId?: number | null }) {
  const [task, setTask] = useState<WorkTask | null>(null);
  const { user } = useAuthSession();
  const shortcuts = useBboxShortcuts(task ? user?.id : undefined, task?.label_type);
  const [empty, setEmpty] = useState<Empty | null>(null);
  const [loading, setLoading] = useState(true);
  const [image, setImage] = useState<{ taskId: number; src?: string; error?: string }>();
  const [imageAttempt, setImageAttempt] = useState(0);
  const [stopped, setStopped] = useState<"expired" | "gone" | null>(null);
  // 제출 · 건너뛰기가 받은 충돌 (저장이 받은 충돌은 annotation.conflict 에 있다)
  const [conflict, setConflict] = useState<SavedDraft | null>(null);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState("");
  const [busy, setBusy] = useState<"submit" | "skip" | null>(null);
  const [asking, setAsking] = useState<"empty" | "skip" | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [drawingClassId, setDrawingClassId] = useState<number>();
  const [now, setNow] = useState(() => Date.now());
  const taskRef = useRef<WorkTask | null>(null);
  const versionRef = useRef(0);
  const changedRef = useRef(false);
  // 보냈지만 성공 응답을 받지 못한 임시 저장본 — 서버에는 들어갔을 수 있다
  const unconfirmed = useRef<WorkBox[][]>([]);
  const mounted = useRef(true);

  const save = useCallback(async (boxes: EditorBox[], _workspaceId: number | null, version: number) => {
    const current = taskRef.current;
    if (!current) return;
    const { width, height } = current.image;
    const sent = boxes.map(box => toBoxDto(box, width, height));
    const mine = unconfirmed.current;
    mine.push(sent);
    try {
      let saved: { version: number; changed: boolean };
      try {
        saved = await saveLabelingDraft(current.task_id, sent, version);
      } catch (reason) {
        // 응답을 잃은 이 창의 저장이 먼저 들어가 있다 — 다른 창이 아니므로 묻지 않고 그 버전 위에 지금 그린 것을 다시 저장한다
        const draft = savedDraft(reason);
        if (!draft || !mine.some(earlier => sameBoxes(earlier, draft.boxes))) throw reason;
        saved = await saveLabelingDraft(current.task_id, sent, draft.version);
      }
      if (taskRef.current === current) {
        versionRef.current = saved.version;
        changedRef.current = saved.changed;
        unconfirmed.current = [];
      }
      return { version: saved.version };
    } catch (reason) {
      const stop = stopOf(reason);
      if (taskRef.current === current && stop) setStopped(stop);
      throw reason;
    }
  }, []);
  // 묻는 동안(asking)에는 편집을 막는다 — 대화상자 뒤에서 Delete · 숫자 키 · Ctrl+Z 가 라벨을 바꾸지 않게
  const annotation = useAnnotationEdit([], save, { keyboardUndo: !shortcuts && task?.label_type !== "polygon", readOnly: !!stopped, editBlocked: busy !== null || !task || !!conflict || asking !== null });
  const { reset, applyChange } = annotation;

  // 저장이 거부돼 화면에만 남은 라벨이 있으면 떠나기 전에 묻는다 — 편집기 훅은 다시 보낼 것이 없으면 묻지 않는다.
  // 만료 · 이미 낸 그림으로 멈춘 그림은 저장할 길이 없고 안내가 있으므로 묻지 않는다.
  const unsavedRef = useRef(false);
  unsavedRef.current = annotation.saveState === "rejected" && !stopped;
  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (event.defaultPrevented || !unsavedRef.current) return;
      event.preventDefault();
      event.returnValue = "";
    };
    const onNavigate = (event: Event) => {
      if (!event.defaultPrevented && unsavedRef.current
        && !window.confirm("저장하지 못한 라벨이 있어요. 이동하면 화면의 라벨이 사라져요. 그래도 이동할까요?")) event.preventDefault();
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    window.addEventListener("annodock:before-navigate", onNavigate);
    return () => {
      window.removeEventListener("beforeunload", onBeforeUnload);
      window.removeEventListener("annodock:before-navigate", onNavigate);
    };
  }, []);

  const open = useCallback((next: WorkTask | null, state: Empty | null = null) => {
    taskRef.current = next;
    versionRef.current = next?.version ?? 0;
    changedRef.current = next?.changed ?? false;
    unconfirmed.current = [];
    setTask(next);
    setEmpty(state);
    setStopped(null);
    setConflict(null);
    setAsking(null);
    setError("");
    reset(next ? editorBoxes(next.boxes, next.image) : [], next?.version ?? 0);
    // 주소의 ?task= 와 다른 그림으로 넘어가면 task 를 뺀다 — 새로고침이 이미 낸 그림을 다시 열지 않게.
    // 앱의 경로 상태는 그대로 두므로(navigateWithinApp 이 아니다) 화면을 다시 만들지 않고, 뒤로 가기 기록도 늘지 않는다.
    const params = new URLSearchParams(window.location.search);
    const shown = params.get("task");
    if (shown !== null && (next ? String(next.task_id) !== shown : state?.kind === "none_left")) {
      params.delete("task");
      const query = params.toString();
      window.history.replaceState(window.history.state, "", `${window.location.pathname}${query ? `?${query}` : ""}${window.location.hash}`);
    }
  }, [reset]);

  const load = useCallback(async (resume: number | null, signal?: AbortSignal) => {
    setLoading(true);
    setNotice("");
    try {
      const next = resume === null ? await startLabelingTask(listingId, signal) : await getLabelingTask(resume, signal);
      if (!signal?.aborted) open(next);
    } catch (reason) {
      if (signal?.aborted) return;
      open(null, errorCode(reason) === "none_left" ? { kind: "none_left" }
        : reason instanceof ApiError && reason.status === 404 ? { kind: "missing" }
          : { kind: "error", message: errorText(reason, "그림을 받지 못했어요."), resume });
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [listingId, open]);

  useEffect(() => {
    mounted.current = true;
    const controller = new AbortController();
    void load(taskId, controller.signal);
    return () => {
      mounted.current = false;
      controller.abort();
    };
  }, [load, taskId]);

  const shownTask = task?.task_id;
  useEffect(() => {
    if (shownTask === undefined) return;
    const controller = new AbortController();
    let url = "";
    setImage({ taskId: shownTask });
    void getLabelingTaskImage(shownTask, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setImage({ taskId: shownTask, src: url });
    }).catch(reason => {
      if (!controller.signal.aborted) setImage({ taskId: shownTask, error: errorText(reason, "그림을 불러오지 못했어요.") });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [shownTask, imageAttempt]);

  useEffect(() => {
    const timer = window.setTimeout(() => setNow(Date.now()), 30_000);
    return () => window.clearTimeout(timer);
  }, [now]);

  // 다음 그림 알림은 3초 뒤(useRunNotice 와 같다)나 첫 편집 때 닫는다
  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(""), 3000);
    return () => window.clearTimeout(timer);
  }, [notice]);
  const edit = useCallback((next: EditorBox[]) => {
    setNotice("");
    applyChange(next);
  }, [applyChange]);

  // 멈추거나 충돌이 나면 묻던 것을 닫는다 — 안내를 가리거나 헛도는 단추가 남지 않게
  useEffect(() => {
    if (stopped || conflict || annotation.conflict) setAsking(null);
  }, [stopped, conflict, annotation.conflict]);

  const classes = useMemo<EditorClass[]>(() => {
    const counts = new Map<number, number>();
    for (const box of annotation.boxes) counts.set(box.classId, (counts.get(box.classId) ?? 0) + 1);
    return (task?.classes ?? []).map((row, index) => ({
      id: row.class_id, name: row.name, count: counts.get(row.class_id) ?? 0,
      color: CLASS_COLOR_PRESETS[index % CLASS_COLOR_PRESETS.length].value,
    }));
  }, [annotation.boxes, task]);

  async function submit(confirmEmpty = false) {
    const current = taskRef.current;
    if (!current || busy || stopped) return;
    setAsking(null);
    setError("");
    setNotice("");
    setBusy("submit");
    try {
      // 마지막 편집까지 임시 저장본에 들어간 뒤에 낸다 — 못 했으면 저장 표시가 까닭을 보인다
      if (!await annotation.flush({ requireSaved: true }) || taskRef.current !== current) return;
      if (!confirmEmpty && !changedRef.current) {
        setAsking("empty");
        return;
      }
      const result = await submitLabelingTask(current.task_id, versionRef.current, confirmEmpty);
      if (!mounted.current) return;
      open(result.next, result.next ? null : { kind: "none_left", submitted: true });
      if (result.next) setNotice("제출했어요. 다음 그림을 열었어요.");
    } catch (reason) {
      if (!mounted.current || taskRef.current !== current) return;
      const saved = savedDraft(reason), stop = stopOf(reason);
      if (saved) setConflict(saved);
      else if (errorCode(reason) === "confirm_empty") setAsking("empty");
      else if (stop) setStopped(stop);
      else setError(errorText(reason, "제출하지 못했어요."));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  async function skip() {
    const current = taskRef.current;
    if (!current || busy || stopped) return;
    setAsking(null);
    setError("");
    setNotice("");
    setBusy("skip");
    try {
      // 저장 중인 것이 끝난 뒤의 버전으로 보낸다 — 자기 저장과 부딪히지 않게
      if (!await annotation.flush() || taskRef.current !== current) return;
      const result = await skipLabelingTask(current.task_id, versionRef.current);
      if (!mounted.current) return;
      open(result.next, result.next ? null : { kind: "none_left" });
      if (result.next) setNotice("건너뛰었어요. 다음 그림을 열었어요.");
    } catch (reason) {
      if (!mounted.current || taskRef.current !== current) return;
      const saved = savedDraft(reason), stop = stopOf(reason);
      if (saved) setConflict(saved);
      else if (stop) setStopped(stop);
      else setError(errorText(reason, "건너뛰지 못했어요."));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  async function reloadSaved() {
    const current = taskRef.current;
    const saved = (annotation.conflict?.current as SavedDraft | undefined) ?? conflict;
    if (!saved || !current || reloading) return;
    setReloading(true);
    setReloadError("");
    // 그새 관리자가 더한 클래스로 저장했을 수 있다 — 클래스 목록도 새로 받는다 (그림 · 편집기는 다시 만들지 않는다)
    let classes = current.classes;
    let stop: "expired" | "gone" | null = null;
    try {
      classes = (await getLabelingTask(current.task_id)).classes;
    } catch (reason) {
      stop = stopOf(reason);
      if (!stop) {
        if (mounted.current) {
          setReloading(false);
          setReloadError(errorText(reason, "저장한 라벨을 불러오지 못했어요."));
        }
        return;
      }
    }
    if (!mounted.current) return;
    setReloading(false);
    if (taskRef.current !== current) return;
    const boxes = editorBoxes(saved.boxes, current.image);
    if (annotation.conflict) {
      if (!await annotation.resolveConflict("server", { boxes, version: saved.version, catalog_version: 0 })) return;
    } else reset(boxes, saved.version);
    const next = { ...current, classes };
    taskRef.current = next;
    setTask(next);
    versionRef.current = saved.version;
    changedRef.current = saved.changed;
    unconfirmed.current = [];
    setConflict(null);
    // 그새 다른 창에서 냈거나 24시간이 지났으면 지금의 멈춤 안내로 간다
    if (stop) setStopped(stop);
  }

  // 저장된 변경(다른 창에서 저장한 것 포함) · 이번에 그린 것 · 아직 저장되지 않은 것이 있으면 먼저 묻는다
  const askSkip = () => {
    if (changedRef.current || annotation.undoDepth > 0 || annotation.saveState !== "saved") setAsking("skip");
    else void skip();
  };
  const title = task?.listing_title ?? "";
  const left = task ? Date.parse(task.expires_at) - now : 0;
  const ready = task && image?.taskId === task.task_id ? image : undefined;
  const editing = !!task && !!ready?.src;
  // 그림을 불러오는 동안은 건너뛰지 않는다 — 두 번 누름이 아직 못 본 다음 그림까지 넘기지 않게 (못 불러왔으면 건너뛸 수 있다)
  const imageLoading = !!task && !ready?.src && !ready?.error;

  return (
    <main className="viewer-screen labeling-work" data-screen-label="라벨링 참여">
      <header className="viewer-header work-header">
        <a className="viewer-brand" href={appHref("/projects")} onClick={followAppLink}><Brand /></a>
        <nav className="breadcrumbs" aria-label="위치">
          <a href={appHref("/labeling-work")} onClick={followAppLink}>내 작업</a>
          <span aria-hidden="true">›</span>
          <strong title={title}>{title || "라벨링"}</strong>
        </nav>
        {task ? <div className="work-facts">
          {/* 만료로 멈추면 시간이 지났다고 하고, 다른 창에서 이미 낸 그림이면 시계를 숨긴다 */}
          {stopped === "gone" ? null : <span className={`tag ${stopped || left < HOUR ? "tag-warn" : "tag-neutral"}`}
            title={`${deadline.format(new Date(task.expires_at))}까지 제출`}>
            <Icon name="clock" size={14} />{timeLeft(stopped === "expired" ? 0 : left)}
          </span>}
          <span className="tag tag-accent">객체 1개 {count(task.prices.object)}크레딧</span>
          <span className="tag">더 그릴 것 없음 {count(task.prices.empty)}크레딧</span>
        </div> : null}
        <div className="work-actions">
          <ThemeToggle />
          {task ? <>
            <button className="btn btn-secondary" type="button" disabled={busy !== null || !!stopped || imageLoading} onClick={askSkip}>
              {busy === "skip" ? "건너뛰는 중…" : "건너뛰기"}
            </button>
            <button className="btn btn-primary" type="button" disabled={busy !== null || !!stopped || !editing || !!annotation.conflict || !!conflict}
              onClick={() => void submit()}>
              {busy === "submit" ? "제출하는 중…" : "제출"}<Icon name="arrow-right" size={16} />
            </button>
          </> : null}
        </div>
      </header>

      {task?.reject_reason ? <div className="work-banner is-rejected" role="status">
        <span className="tag tag-danger">반려됨</span>
        <p><strong>고칠 점</strong>{task.reject_reason}</p>
      </div> : null}
      {stopped ? <div className="work-banner is-stopped" role="alert">
        <Icon name={stopped === "expired" ? "clock" : "info"} size={18} />
        <p>{stopped === "expired"
          ? "받은 지 24시간이 지나 이 그림은 다른 사람에게 넘어갔어요. 새 그림을 받아 다시 시작해 주세요."
          : "다른 창에서 이미 냈거나 건너뛴 그림이에요. 여기서 더 그린 것은 저장되지 않아요."}</p>
        <button className="btn btn-primary" type="button" disabled={loading} onClick={() => void load(null)}>
          {stopped === "expired" ? "새 그림 받기" : "이어서 할 그림 열기"}</button>
      </div> : null}
      {error ? <div className="work-banner is-error" role="alert"><p>{error}</p></div> : null}
      {annotation.saveError && !stopped ? <div className="work-banner is-error" role="alert"><p>{annotation.saveError}</p></div> : null}

      {editing ? <BboxCanvas
        key={task.task_id}
        labelType={task.label_type}
        shortcuts={shortcuts}
        readOnly={!!stopped || busy !== null || !!annotation.conflict || !!conflict || asking !== null}
        canManageClasses={false}
        imageSrc={ready.src!}
        imageAlt={`${task.listing_title} 그림`}
        imageWidth={task.image.width}
        imageHeight={task.image.height}
        boxes={annotation.boxes}
        classes={classes}
        drawingClassId={drawingClassId}
        onDrawingClassChange={setDrawingClassId}
        saveState={annotation.saveState}
        undoDepth={annotation.undoDepth}
        onChange={edit}
        onUndo={annotation.undo}
        onRetrySave={annotation.retry}
      /> : empty ? <WorkEmpty empty={empty} busy={loading} onRetry={() => void load(empty.resume ?? null)} />
        : <div className="viewer-body"><section className="viewer-stage work-stage">
          {ready?.error ? <div role="alert">{ready.error}
            <button className="btn btn-secondary" type="button" onClick={() => setImageAttempt(value => value + 1)}>다시 시도</button>
          </div> : <p role="status">{task ? "그림을 불러오는 중…" : "그림을 받는 중…"}</p>}
        </section></div>}

      {notice ? <div className="toast workspace-toast" role="status">{notice}
        <button className="toast-action" type="button" onClick={() => setNotice("")}>닫기</button></div> : null}
      {asking === "empty" && task ? <WorkspaceDialog title="바꾼 라벨이 없어요" busy={busy !== null} onClose={() => setAsking(null)}>
        <p className="work-dialog-text">이 그림을 <strong>더 그릴 것이 없는 그림</strong>으로 낼까요? 승인되면 {count(task.prices.empty)}크레딧이 쌓여요.</p>
        <div className="dialog-actions">
          <button className="btn btn-secondary" type="button" onClick={() => setAsking(null)}>돌아가서 그리기</button>
          <button className="btn btn-primary" type="button" onClick={() => void submit(true)}>더 그릴 것 없음으로 제출</button>
        </div>
      </WorkspaceDialog> : null}
      {asking === "skip" ? <WorkspaceDialog title="이 그림을 건너뛸까요?" busy={busy !== null} onClose={() => setAsking(null)}>
        <p className="work-dialog-text">그린 라벨은 사라지고, 이 그림은 다른 사람에게 넘어가요.</p>
        <div className="dialog-actions">
          <button className="btn btn-secondary" type="button" onClick={() => setAsking(null)}>계속 그리기</button>
          <button className="btn btn-danger" type="button" onClick={() => void skip()}>건너뛰기</button>
        </div>
      </WorkspaceDialog> : null}
      {annotation.conflict || conflict ? <WorkspaceDialog title="다른 창에서 먼저 저장했어요" busy={reloading} onClose={() => {}}>
        <p className="work-dialog-text">이 그림을 다른 창이나 탭에서 먼저 저장했어요. 마지막으로 저장한 라벨을 불러와 이어서 그려 주세요. 이 창에서 저장하지 못한 라벨은 사라져요.</p>
        {reloadError ? <p className="error-text" role="alert">{reloadError}</p> : null}
        <div className="dialog-actions">
          {/* 불러오는 동안 disabled 로 막지 않는다 — 초점을 잃으면 실패한 뒤 Tab 이 대화상자 뒤로 빠진다 (두 번 누름은 reloadSaved 가 막는다) */}
          <button className="btn btn-primary" type="button" aria-disabled={reloading || undefined} onClick={() => void reloadSaved()}>
            {reloading ? "불러오는 중…" : "저장한 라벨 불러오기"}</button>
        </div>
      </WorkspaceDialog> : null}
    </main>
  );
}

function WorkEmpty({ empty, busy, onRetry }: { empty: Empty; busy: boolean; onRetry: () => void }) {
  const [title, text] = empty.kind === "none_left"
    ? empty.submitted
      ? ["제출했어요", "이 항목에서 지금 더 줄 그림이 없어요. 검수가 끝나면 내 작업에서 결과와 크레딧을 볼 수 있어요."]
      : ["지금 줄 그림이 없어요", "이 항목의 그림을 모두 나눠 줬어요. 낸 그림의 검수 결과와 크레딧은 내 작업에서 볼 수 있어요."]
    : empty.kind === "missing"
      ? ["이 그림은 지금 열 수 없어요", "항목이 닫혔거나 이미 끝난 그림이에요. 내 작업에서 진행 중인 그림을 확인해 주세요."]
      : ["그림을 받지 못했어요", empty.message ?? ""];
  return <div className="work-empty-wrap">
    <section className="card card-pad work-empty" aria-labelledby="work-empty-title">
      <span className="icon-tile" aria-hidden="true"><Icon name={empty.kind === "error" ? "warning" : "check-circle"} size={23} /></span>
      <h1 id="work-empty-title">{title}</h1>
      <p>{text}</p>
      <div className="work-empty-actions">
        <a className="btn btn-primary" href={appHref("/labeling-work")} onClick={followAppLink}>내 작업으로</a>
        {empty.kind === "missing" ? null : <button className="btn btn-secondary" type="button" disabled={busy} onClick={onRetry}>
          {empty.kind === "error" ? "다시 시도" : "다시 확인"}</button>}
      </div>
    </section>
  </div>;
}
