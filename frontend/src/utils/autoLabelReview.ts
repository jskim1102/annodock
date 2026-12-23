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

export const MAX_DETECTIONS = 300;
export const WORLD_ANCHORS = 8400;
const MIN_CONFIDENCE = 0.1;
type Letterbox = { x: number; y: number; w: number; h: number };
const clamp = (v: number) => Math.max(0, Math.min(1, v));

function addBox(boxes: Detection[], { x, y, w, h }: Letterbox, classId: number, confidence: number,
  x1: number, y1: number, x2: number, y2: number) {
  const left = clamp((x1 - x) / w);
  const top = clamp((y1 - y) / h);
  const right = clamp((x2 - x) / w);
  const bottom = clamp((y2 - y) / h);
  if (right <= left || bottom <= top) return;
  boxes.push({ class_id: classId, cx: (left + right) / 2, cy: (top + bottom) / 2,
    w: right - left, h: bottom - top, confidence });
}

// YOLO26 end-to-end rows are xyxy, confidence, class. Remove letterboxing before saving.
export function readDetections(rows: Float32Array, classIds: ReadonlySet<number>, input: Letterbox): Detection[] {
  const boxes: Detection[] = [];
  for (let i = 0; i < rows.length; i += 6) {
    const confidence = rows[i + 4];
    const classId = rows[i + 5];
    if (!classIds.has(classId) || confidence < MIN_CONFIDENCE) continue;
    addBox(boxes, input, classId, confidence, rows[i], rows[i + 1], rows[i + 2], rows[i + 3]);
  }
  return boxes;
}

function duplicate(a: Detection, b: Detection) {
  if (a.class_id !== b.class_id) return false;
  const width = Math.min(a.cx + a.w / 2, b.cx + b.w / 2) - Math.max(a.cx - a.w / 2, b.cx - b.w / 2);
  if (width <= 0) return false;
  const height = Math.min(a.cy + a.h / 2, b.cy + b.h / 2) - Math.max(a.cy - a.h / 2, b.cy - b.h / 2);
  const intersection = width * Math.max(0, height);
  return intersection > 0.5 * (a.w * a.h + b.w * b.h - intersection);
}

// YOLO-World outputs channels of cx, cy, w, h, then a score per prompt. Ignore padded channels.
export function readWorldDetections(rows: Float32Array, classIds: number[], input: Letterbox): Detection[] {
  const candidates: Detection[] = [];
  for (let i = 0; i < WORLD_ANCHORS; i++) {
    let best = -1;
    let confidence = 0;
    for (let c = 0; c < classIds.length; c++) {
      const score = rows[(4 + c) * WORLD_ANCHORS + i];
      if (score > confidence) {
        best = c;
        confidence = score;
      }
    }
    if (confidence < MIN_CONFIDENCE) continue;
    const cx = rows[i], cy = rows[WORLD_ANCHORS + i];
    const dx = rows[2 * WORLD_ANCHORS + i] / 2, dy = rows[3 * WORLD_ANCHORS + i] / 2;
    addBox(candidates, input, classIds[best], confidence, cx - dx, cy - dy, cx + dx, cy + dy);
  }
  const boxes: Detection[] = [];
  for (const candidate of candidates.sort((a, b) => b.confidence - a.confidence)) {
    if (boxes.some(box => duplicate(box, candidate))) continue;
    boxes.push(candidate);
    if (boxes.length === MAX_DETECTIONS) break;
  }
  return boxes;
}
