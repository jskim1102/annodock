import type { AutoLabelFrame, AutoLabelReviewData, AutoLabelUpdate, Decision, Detection, ReviewBox, ReviewClass } from "../api/autoLabel";
import type { EditorClass } from "../components/BboxCanvas";
import type { EditorBox } from "../hooks/useAnnotationEdit";

export type ReviewFilter = "all" | "pending" | NonNullable<Decision>;
export type Vote = NonNullable<AutoLabelUpdate["vote"]>;

export function predictionBoxes(job: AutoLabelReviewData, detections: Detection[]): ReviewBox[] {
  const classes = new Map(job.model_classes.map(c => [c.class_id, c.name]));
  return detections.map(({ class_id = job.model_class_id, ...box }) => ({
    ...box, name: classes.get(class_id) ?? `#${class_id}`,
  }));
}

export function makeReviewCanvas(
  source: ReviewBox[], catalog: ReviewClass[], threshold: number, width: number, height: number,
) {
  const classes: EditorClass[] = [];
  const byName = new Map<string, EditorClass>();
  for (const { class_id: id, name, color, model_name } of catalog) {
    const row = { id, name: name === "0" && model_name === "person" ? model_name : name, color, count: 0 };
    classes.push(row);
    byName.set(name, row);
    if (model_name) byName.set(model_name, row);
  }
  const boxes: EditorBox[] = [];
  let missingClass: string | undefined;
  for (const [index, box] of source.entries()) {
    let row = byName.get(box.name);
    if (!row) {
      missingClass ??= box.name;
      row = { id: -classes.length - 1, name: box.name, color: "#ff838b", count: 0 };
      classes.push(row);
      byName.set(box.name, row);
    }
    if (box.confidence !== undefined && box.confidence < threshold) continue;
    row.count++;
    boxes.push({
      id: index + 1, classId: row.id, score: box.confidence?.toFixed(2),
      x: (box.cx - box.w / 2) * width, y: (box.cy - box.h / 2) * height,
      width: box.w * width, height: box.h * height,
    });
  }
  return { source, boxes, classes, width, height, missingClass };
}

export function applyCanvasEdit(canvas: ReturnType<typeof makeReviewCanvas>, next: EditorBox[]): ReviewBox[] {
  const result = canvas.source.slice();
  // Only visible IDs belong to the editor. A new ID may coincide with a hidden prediction.
  const remaining = new Map(canvas.boxes.map(box => [box.id, box]));
  const names = new Map(canvas.classes.map(row => [row.id, row.name]));
  for (const box of next) {
    const old = remaining.get(box.id);
    remaining.delete(box.id);
    const source = canvas.source[box.id - 1];
    const name = old?.classId === box.classId ? source.name : names.get(box.classId)!;
    if (old && old.x === box.x && old.y === box.y && old.width === box.width && old.height === box.height) {
      // The API checks unchanged predictions exactly, so never round-trip them through pixels.
      if (old.classId !== box.classId) {
        const { cx, cy, w, h } = source;
        result[box.id - 1] = { name, cx, cy, w, h };
      }
      continue;
    }
    const left = clamp(box.x / canvas.width), top = clamp(box.y / canvas.height);
    const right = clamp((box.x + box.width) / canvas.width), bottom = clamp((box.y + box.height) / canvas.height);
    const edited = { name, cx: (left + right) / 2, cy: (top + bottom) / 2, w: right - left, h: bottom - top };
    if (old) result[box.id - 1] = edited;
    else result.push(edited);
  }
  return result.filter((_, index) => !remaining.has(index + 1));
}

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
  if (update.edit || vote) next.frames = job.frames.slice();
  if (update.edit) {
    // A previous decision was made against different boxes.
    const { position } = update.edit;
    undo = undo.filter(entry => entry.position !== position);
    if (next.frames[position].decision !== null) next.reviewed--;
    next.frames[position] = { ...next.frames[position], decision: null, threshold: null };
  }
  if (vote) {
    const { position, decision, threshold: level } = vote;
    const prior = next.frames[position];
    if (undoing) undo = undo.slice(0, -1);
    else if (prior.decision !== decision || prior.threshold !== level) {
      undo = [...undo, { position, decision: prior.decision, threshold: prior.threshold }];
    }
    next.reviewed += Number(decision !== null) - Number(prior.decision !== null);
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
    if (!classIds.has(classId) || confidence < MIN_CONFIDENCE || confidence > 1) continue;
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

// Raw YOLO outputs cx, cy, w, h, then one score per class. Ignore padded YOLO-World prompts.
export function readWorldDetections(rows: Float32Array, classIds: number[], input: Letterbox, anchors = WORLD_ANCHORS): Detection[] {
  const candidates: Detection[] = [];
  for (let i = 0; i < anchors; i++) {
    let best = -1;
    let confidence = 0;
    for (let c = 0; c < classIds.length; c++) {
      const score = rows[(4 + c) * anchors + i];
      if (score > confidence) {
        best = c;
        confidence = score;
      }
    }
    if (confidence < MIN_CONFIDENCE || confidence > 1) continue;
    const cx = rows[i], cy = rows[anchors + i];
    const dx = rows[2 * anchors + i] / 2, dy = rows[3 * anchors + i] / 2;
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
