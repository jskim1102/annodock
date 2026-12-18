import type { AutoLabelFrame, AutoLabelReviewData, AutoLabelUpdate, Decision, Detection } from "../api/autoLabel";

export type ReviewFilter = "all" | "pending" | NonNullable<Decision>;
export type Vote = NonNullable<AutoLabelUpdate["vote"]>;

export function matchesReviewFilter(frame: AutoLabelFrame, filter: ReviewFilter) {
  return filter === "all" || filter === (frame.decision ?? "pending");
}

// Manual navigation stops at the ends. Auto-advance also checks for skipped
// frames before the current one, without selecting the frame just voted on.
export function adjacentFrame(frames: AutoLabelFrame[], cursor: number, step: 1 | -1, filter: ReviewFilter) {
  for (let i = cursor + step; i >= 0 && i < frames.length; i += step) {
    if (matchesReviewFilter(frames[i], filter)) return i;
  }
  return -1;
}

export function nextPending(frames: AutoLabelFrame[], cursor: number) {
  const next = adjacentFrame(frames, cursor, 1, "pending");
  if (next >= 0) return next;
  for (let i = 0; i < cursor; i++) {
    if (frames[i].decision === null) return i;
  }
  return cursor;
}

// Build undo entries and apply the new cursor only after a successful PATCH.
// A vote and the threshold used to make it always move together.
export function applyReviewUpdate(
  job: AutoLabelReviewData,
  update: AutoLabelUpdate,
  saved: Pick<AutoLabelReviewData, "version" | "updated_at">,
  undo: Vote[],
  undoing: boolean,
) {
  const { cursor, threshold, vote } = update;
  const next = { ...job, ...saved, cursor, threshold };
  if (vote) {
    const { position, decision, threshold: level } = vote;
    const prior = job.frames[position];
    if (undoing) undo = undo.slice(0, -1);
    else if (prior.decision !== decision || prior.threshold !== level) {
      undo = [...undo, { position, decision: prior.decision, threshold: prior.threshold }];
    }
    next.reviewed += Number(decision !== null) - Number(prior.decision !== null);
    next.frames = job.frames.slice();
    next.frames[position] = { ...prior, decision, threshold: level };
  }
  return { job: next, undo };
}

const clamp = (v: number) => Math.max(0, Math.min(1, v));

// YOLO26 end-to-end rows are xyxy, confidence, class. Remove letterboxing before saving.
export function readDetections(rows: Float32Array, target: number,
  { x, y, w, h }: { x: number; y: number; w: number; h: number }): Detection[] {
  const boxes: Detection[] = [];
  for (let i = 0; i < rows.length; i += 6) {
    const confidence = rows[i + 4];
    if (rows[i + 5] !== target || confidence < 0.1) continue;
    const left = clamp((rows[i] - x) / w);
    const top = clamp((rows[i + 1] - y) / h);
    const right = clamp((rows[i + 2] - x) / w);
    const bottom = clamp((rows[i + 3] - y) / h);
    if (right <= left || bottom <= top) continue;
    boxes.push({ cx: (left + right) / 2, cy: (top + bottom) / 2,
      w: right - left, h: bottom - top, confidence });
  }
  return boxes;
}
