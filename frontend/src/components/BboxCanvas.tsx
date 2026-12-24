import {
  type FormEvent,
  type ReactNode,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import type { AnnotationSaveState, EditorBox } from "../hooks/useAnnotationEdit";
import type { BboxShortcuts } from "../hooks/useBboxShortcuts";
import { shortcutForEvent } from "../utils/bboxShortcuts";
import { CanvasShortcuts } from "./CanvasShortcuts";
import { ClassColorPicker } from "./ClassColorPicker";
import { Icon } from "./Icon";

export interface EditorClass {
  id: number;
  sourceId?: number | null;
  name: string;
  count: number;
  color: string;
}

interface CanvasContent {
  shortcuts?: BboxShortcuts;
  labelType?: "bbox" | "polygon" | null;
  readOnly?: boolean;
  canManageClasses?: boolean;
  catalogVersion?: number;
  statusBadge?: ReactNode;
  imageInspector?: ReactNode;
  completionAction?: ReactNode;
  review?: {
    toolbar: ReactNode;
    nextBoxId: number;
    hidden: boolean;
    onShow: () => void;
    onEditing: (editing: boolean) => void;
    onDragging: (dragging: boolean) => void;
  };
  imageSrc: string;
  decodedImage?: HTMLImageElement;
  imageAlt?: string;
  imageWidth: number;
  imageHeight: number;
  boxes: EditorBox[];
  classes: EditorClass[];
  /** 없으면 넘길 이웃 그림이 없는 화면 (라벨링 참여) — 단축키 안내에서 이전·다음 줄을 뺀다 */
  onNavigate?: (offset: -1 | 1) => void;
}

interface CanvasEditing {
  drawingClassId?: number;
  onDrawingClassChange: (classId: number) => void;
  saveState: AnnotationSaveState;
  undoDepth: number;
  onChange: (boxes: EditorBox[]) => void;
  onUndo: () => void;
  onRetrySave: () => void;
  onRenameClass: (classId: number, name: string) => Promise<void>;
  onChangeClassColor: (classId: number, color: string) => void;
}

type BboxCanvasProps = CanvasContent & (
  | (CanvasEditing & { inspection?: false })
  | (Omit<CanvasEditing, "onRenameClass" | "onChangeClassColor"> & {
    inspection?: false; canManageClasses: false; onRenameClass?: never; onChangeClassColor?: never;
  })
  | (Partial<CanvasEditing> & { inspection: true; readOnly: true; canManageClasses: false })
);

type Tool = "select" | "draw";
type HandleName = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

type DragState =
  | {
      kind: "vertex";
      pointerId: number;
      vertexIndex: number;
      startX: number;
      startY: number;
      box: EditorBox;
      boxes: EditorBox[];
    }
  | {
      kind: "move";
      pointerId: number;
      startX: number;
      startY: number;
      box: EditorBox;
      boxes: EditorBox[];
    }
  | {
      kind: "resize";
      pointerId: number;
      startX: number;
      startY: number;
      handle: HandleName;
      box: EditorBox;
      boxes: EditorBox[];
    }
  | {
      kind: "draw";
      // null between corner clicks, when no pointer is captured.
      pointerId: number | null;
      startX: number;
      startY: number;
      boxes: EditorBox[];
    };

interface DraftBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const FIT_ZOOM = 148;
const MIN_BOX_SIZE = 4;
const HANDLES: readonly HandleName[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(maximum, Math.max(minimum, value));
}

function isTypingTarget(target: EventTarget | null) {
  return target instanceof HTMLElement && (
    target.isContentEditable
    || target.tagName === "INPUT"
    || target.tagName === "TEXTAREA"
    || target.tagName === "SELECT"
  );
}

function fixedCanvasAction(event: KeyboardEvent) {
  if (event.key === "Delete" || event.key === "Backspace") return "delete";
  if (event.key === "Tab" && !event.shiftKey) return "cycle";
  if (/^[0-9]$/.test(event.key)) return "class" + event.key;
  if (event.code === "KeyN") return "create";
}

function movedBox(
  box: EditorBox,
  deltaX: number,
  deltaY: number,
  imageWidth: number,
  imageHeight: number,
): EditorBox {
  const x = clamp(box.x + deltaX, 0, imageWidth - box.width);
  const y = clamp(box.y + deltaY, 0, imageHeight - box.height);
  return {
    ...box,
    x,
    y,
    ...(box.points ? { points: box.points.map((value, index) => value + (index % 2 ? y - box.y : x - box.x)) } : {}),
  };
}

function withPolygonPoints(box: EditorBox, points: number[]): EditorBox {
  const xs = points.filter((_, index) => index % 2 === 0);
  const ys = points.filter((_, index) => index % 2 === 1);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { ...box, points, x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function pointOnEdge(points: number[], index: number, point: { x: number; y: number }) {
  const nextIndex = (index + 2) % points.length;
  const x = points[index], y = points[index + 1];
  const dx = points[nextIndex] - x, dy = points[nextIndex + 1] - y;
  const lengthSquared = dx * dx + dy * dy;
  const fraction = lengthSquared ? clamp(((point.x - x) * dx + (point.y - y) * dy) / lengthSquared, 0, 1) : 0;
  return { x: x + fraction * dx, y: y + fraction * dy };
}

function resizedBox(
  box: EditorBox,
  handle: HandleName,
  deltaX: number,
  deltaY: number,
  imageWidth: number,
  imageHeight: number,
  minimumBoxSize: number,
): EditorBox {
  let left = box.x;
  let top = box.y;
  let right = box.x + box.width;
  let bottom = box.y + box.height;

  // A box may already be smaller than four screen pixels at this zoom.
  const minWidth = Math.min(minimumBoxSize, box.width);
  const minHeight = Math.min(minimumBoxSize, box.height);
  if (handle.includes("w")) left = clamp(box.x + deltaX, 0, right - minWidth);
  if (handle.includes("e")) right = clamp(box.x + box.width + deltaX, left + minWidth, imageWidth);
  if (handle.includes("n")) top = clamp(box.y + deltaY, 0, bottom - minHeight);
  if (handle.includes("s")) bottom = clamp(box.y + box.height + deltaY, top + minHeight, imageHeight);

  return { ...box, x: left, y: top, width: right - left, height: bottom - top };
}

function shapeChanged(box: EditorBox, next: EditorBox) {
  return box.x !== next.x || box.y !== next.y
    || box.width !== next.width || box.height !== next.height
    || box.points?.length !== next.points?.length
    || !!box.points?.some((value, index) => value !== next.points?.[index]);
}

export function BboxCanvas({
  labelType = "bbox",
  shortcuts: accountShortcuts,
  readOnly = false, canManageClasses = true, statusBadge, imageInspector, completionAction,
  review,
  catalogVersion,
  imageSrc,
  decodedImage,
  imageAlt = "도로 장면 라벨링 이미지",
  inspection = false,
  imageWidth,
  imageHeight,
  boxes,
  classes,
  drawingClassId,
  onDrawingClassChange,
  saveState,
  undoDepth,
  onChange,
  onUndo,
  onRetrySave,
  onNavigate,
  onRenameClass,
  onChangeClassColor,
}: BboxCanvasProps) {
  // Use the very node that finished decoding. Creating a new <img> here
  // can paint an empty frame underneath the already visible annotations.
  const mountImage = useCallback((host: HTMLDivElement | null) => {
    if (!host || !decodedImage) return;
    decodedImage.draggable = false;
    decodedImage.alt = imageAlt;
    host.replaceChildren(decodedImage);
  }, [decodedImage, imageAlt]);

  const stageRef = useRef<HTMLElement>(null);
  const capturedKey = useRef("");
  const frameRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const moveFrameRef = useRef<number | null>(null);
  const pointerRef = useRef({ x: 0, y: 0 });
  const polygonDraftRef = useRef<number[]>([]);
  const [polygonDraft, setPolygonDraft] = useState<number[]>([]);
  const nextId = useMemo(() => boxes.reduce((next, box) => Math.max(next, box.id + 1), 1), [boxes]);
  const nextBoxIdRef = useRef(nextId);
  const classById = useMemo(() => new Map(classes.map((item) => [item.id, item])), [classes]);
  const [tool, setTool] = useState<Tool>("select");
  const [selectedId, setSelectedId] = useState(0);
  const editing = tool === "draw" || selectedId !== 0;
  const onEditing = review?.onEditing, onDragging = review?.onDragging;
  useLayoutEffect(() => { onEditing?.(editing); }, [editing, onEditing]);
  const selectedBox = selectedId ? boxes.find(box => box.id === selectedId) : undefined;
  // Inspecting a box must not change the class remembered across images.
  const drawingClass = drawingClassId !== undefined && classById.has(drawingClassId)
    ? drawingClassId : boxes.find(box => box.classId >= 0)?.classId ?? classes[0]?.id ?? 0;
  const selectedClass = tool === "draw" ? drawingClass : selectedBox?.classId ?? drawingClass;
  const [previewBox, setPreviewBox] = useState<EditorBox | null>(null);
  const [draft, setDraft] = useState<DraftBox | null>(null);
  const [zoom, setZoom] = useState(FIT_ZOOM);
  const [zoomOffset, setZoomOffset] = useState({ x: 0, y: 0 });
  const [rename, setRename] = useState<{ id: number; value: string } | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState("");
  const [colorClassId, setColorClassId] = useState<number | null>(null);
  const [fullscreenError, setFullscreenError] = useState(false);
  const [fitScale, setFitScale] = useState(1);

  useEffect(() => {
    setRename(null);
    setRenameError("");
  }, [catalogVersion]);

  const visualScale = fitScale * (zoom / FIT_ZOOM);
  // Map geometry to screen pixels without scaling the box stroke, handles or label.
  const boxStyle = (box: DraftBox, color?: string) => ({
    left: box.x * visualScale,
    top: box.y * visualScale,
    width: box.width * visualScale,
    height: box.height * visualScale,
    color,
  });
  const imageViewBox = `0 0 ${imageWidth} ${imageHeight}`;
  const minimumBoxSize = MIN_BOX_SIZE / Math.max(visualScale, 0.001);
  const handleSize = 8 / Math.max(visualScale, 0.001);
  const creationLabel = labelType === "polygon" ? "다각형 생성" : "경계상자 생성";

  const updatePolygonDraft = useCallback((points: number[]) => {
    polygonDraftRef.current = points;
    setPolygonDraft(points);
  }, []);

  useEffect(() => {
    updatePolygonDraft([]);
  }, [imageSrc, labelType, readOnly, catalogVersion, updatePolygonDraft]);

  const finishPolygon = useCallback(() => {
    const points = polygonDraftRef.current;
    if (readOnly || labelType !== "polygon" || points.length < 6) return;
    let areaTwice = 0;
    for (let index = 0; index < points.length; index += 2) {
      const next = (index + 2) % points.length;
      areaTwice += (points[index] - points[0]) * (points[next + 1] - points[1])
        - (points[next] - points[0]) * (points[index + 1] - points[1]);
    }
    // Match the API's normalized-area tolerance for either winding direction.
    if (Math.abs(areaTwice) <= 1e-12 * imageWidth * imageHeight) return;
    const newBox = withPolygonPoints({
      id: nextBoxIdRef.current++, classId: selectedClass, x: 0, y: 0, width: 0, height: 0,
    }, points);
    onDrawingClassChange?.(selectedClass);
    onChange?.([...boxes, newBox]);
    updatePolygonDraft([]);
    setSelectedId(newBox.id);
    setTool("select");
  }, [boxes, imageHeight, imageWidth, labelType, onChange, onDrawingClassChange, readOnly, selectedClass, updatePolygonDraft]);

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const updateFit = () => {
      const bounds = stage.getBoundingClientRect();
      const next = Math.min(
        Math.max(1, bounds.width - 32) / imageWidth,
        Math.max(1, bounds.height - 32) / imageHeight,
      );
      setFitScale(Math.max(0.001, next));
    };
    updateFit();
    const observer = new ResizeObserver(updateFit);
    observer.observe(stage);
    setZoom(FIT_ZOOM);
    setZoomOffset({ x: 0, y: 0 });
    return () => observer.disconnect();
  }, [imageHeight, imageWidth]);

  useEffect(() => {
    nextBoxIdRef.current = Math.max(nextBoxIdRef.current, nextId);
    if (selectedId && !selectedBox) setSelectedId(0);
  }, [nextId, selectedBox, selectedId]);

  const pointInImage = useCallback((clientX: number, clientY: number) => {
    const bounds = frameRef.current?.getBoundingClientRect();
    if (!bounds || bounds.width === 0 || bounds.height === 0) return { x: 0, y: 0 };
    return {
      x: clamp((clientX - bounds.left) * imageWidth / bounds.width, 0, imageWidth),
      y: clamp((clientY - bounds.top) * imageHeight / bounds.height, 0, imageHeight),
    };
  }, [imageHeight, imageWidth]);

  const capturePointer = (pointerId: number) => {
    onDragging?.(true);
    try {
      stageRef.current?.setPointerCapture(pointerId);
    } catch {
      // A pointer can end before capture when the window loses focus.
      cancelDrag();
    }
  };

  const releasePointer = useCallback((pointerId: number) => {
    try {
      if (stageRef.current?.hasPointerCapture(pointerId)) stageRef.current.releasePointerCapture(pointerId);
    } catch {
      // The browser may already have released capture.
    }
  }, []);

  const clearPointer = useCallback(() => {
    if (moveFrameRef.current !== null) {
      window.cancelAnimationFrame(moveFrameRef.current);
      moveFrameRef.current = null;
    }
    const drag = dragRef.current;
    dragRef.current = null;
    if (drag && drag.pointerId !== null) {
      releasePointer(drag.pointerId);
      onDragging?.(false);
    }
  }, [releasePointer, onDragging]);

  const cancelDrag = useCallback(() => {
    if (!dragRef.current) return;
    clearPointer();
    setPreviewBox(null);
    setDraft(null);
  }, [clearPointer]);

  useLayoutEffect(() => clearPointer, [clearPointer]);
  useLayoutEffect(() => {
    // Undo, deletion or a read-only transition invalidates the drag snapshot.
    const drag = dragRef.current;
    if (drag && (readOnly || drag.boxes !== boxes)) cancelDrag();
  }, [boxes, readOnly, cancelDrag]);

  useLayoutEffect(() => {
    if (dragRef.current?.kind === "draw") cancelDrag();
    if (review?.hidden) {
      setSelectedId(0);
      setTool("select");
    }
  }, [imageSrc, imageWidth, imageHeight, labelType, catalogVersion, tool, cancelDrag, review?.hidden]);

  const beginBoxDrag = (event: ReactPointerEvent, box: EditorBox) => {
    if (dragRef.current) return;
    if (inspection && event.button === 0) {
      setSelectedId(box.id);
      return;
    }
    if (readOnly || event.button !== 0) return;
    // 상자 도구에서 기존 상자를 누르면 선택 도구로 바꿔 그 상자를 고른다 — 상자는 <button> 이라 스테이지도 무시해서
    // 고르지도 그리지도 않았고, 그래서 Delete 가 아무것도 지우지 않았다 (2026-12-14). 다각형은 그대로 점 찍기다.
    if (tool === "draw" && !box.points) setTool("select");
    else if (tool !== "select") return;
    event.preventDefault();
    event.stopPropagation();
    const point = pointInImage(event.clientX, event.clientY);
    setSelectedId(box.id);
    dragRef.current = {
      kind: "move",
      pointerId: event.pointerId,
      startX: point.x,
      startY: point.y,
      box,
      boxes,
    };
    capturePointer(event.pointerId);
  };

  const beginResize = (event: ReactPointerEvent, box: EditorBox, handle: HandleName) => {
    if (dragRef.current) return;
    if (readOnly || event.button !== 0 || tool !== "select") return;
    event.preventDefault();
    event.stopPropagation();
    const point = pointInImage(event.clientX, event.clientY);
    setSelectedId(box.id);
    dragRef.current = {
      kind: "resize",
      pointerId: event.pointerId,
      startX: point.x,
      startY: point.y,
      handle,
      box,
      boxes,
    };
    capturePointer(event.pointerId);
  };

  const beginVertexDrag = (event: ReactPointerEvent, box: EditorBox, vertexIndex: number) => {
    if (dragRef.current) return;
    if (readOnly || event.button !== 0 || tool !== "select" || !box.points) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.altKey) {
      if (box.points.length <= 6) return;
      const points = box.points.filter((_, index) => index < vertexIndex || index >= vertexIndex + 2);
      onChange?.(boxes.map((item) => item.id === box.id ? withPolygonPoints(box, points) : item));
      return;
    }
    const point = pointInImage(event.clientX, event.clientY);
    dragRef.current = { kind: "vertex", pointerId: event.pointerId, vertexIndex,
      startX: point.x, startY: point.y, box, boxes };
    capturePointer(event.pointerId);
  };

  const insertVertex = (box: EditorBox, index: number, clientX: number, clientY: number) => {
    if (readOnly || tool !== "select" || !box.points) return;
    const point = pointOnEdge(box.points, index, pointInImage(clientX, clientY));
    const points = [...box.points.slice(0, index + 2), point.x, point.y, ...box.points.slice(index + 2)];
    onChange?.(boxes.map((item) => item.id === box.id ? withPolygonPoints(box, points) : item));
  };

  const onStageDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (readOnly || tool !== "select") return;
    if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) return;
    const box = selectedBox;
    if (!box?.points) return;
    const bounds = frameRef.current?.getBoundingClientRect();
    if (!bounds || event.clientX < bounds.left || event.clientX > bounds.left + bounds.width
      || event.clientY < bounds.top || event.clientY > bounds.top + bounds.height) return;
    // Pointer capture can retarget the browser's double-click to the stage.
    // Hit-test the selected polygon so insertion still works after a drag setup.
    const point = pointInImage(event.clientX, event.clientY);
    let nearest = -1, distance = handleSize / 2;
    for (let index = 0; index < box.points.length; index += 2) {
      const projected = pointOnEdge(box.points, index, point);
      const nextDistance = Math.hypot(point.x - projected.x, point.y - projected.y);
      if (nextDistance <= distance) { nearest = index; distance = nextDistance; }
    }
    if (nearest >= 0) { event.preventDefault(); insertVertex(box, nearest, event.clientX, event.clientY); }
  };

  const onStagePointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.button !== 0) return;
    const drag = dragRef.current;
    if (drag && (drag.pointerId !== null || event.isPrimary === false)) return;
    const inImage = event.target instanceof Node && frameRef.current?.contains(event.target);
    if (drag) {
      // A second corner may land on top of another box.
      if (inImage) {
        event.preventDefault();
        finishGesture(drag, event);
      }
      return;
    }
    if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) {
      return;
    }
    if (!(event.target instanceof Element) || !event.target.closest(".editor-box")) setSelectedId(0);
    if (readOnly || labelType === null || tool !== "draw" || !inImage) return;
    event.preventDefault();
    const point = pointInImage(event.clientX, event.clientY);
    if (labelType === "polygon") {
      const points = polygonDraftRef.current;
      if (points.length >= 6 && Math.hypot(point.x - points[0], point.y - points[1]) <= handleSize) {
        finishPolygon();
      } else if (point.x !== points[points.length - 2] || point.y !== points[points.length - 1]) {
        updatePolygonDraft([...points, point.x, point.y]);
      }
      return;
    }
    const nextDraft = { x: point.x, y: point.y, width: 0, height: 0 };
    setDraft(nextDraft);
    dragRef.current = {
      kind: "draw",
      pointerId: event.pointerId,
      startX: point.x,
      startY: point.y,
      boxes,
    };
    capturePointer(event.pointerId);
  };

  const dragPosition = (drag: DragState, clientX: number, clientY: number) => {
    const point = pointInImage(clientX, clientY);
    const dx = point.x - drag.startX;
    const dy = point.y - drag.startY;
    if (drag.kind === "draw") {
      return { kind: "draw" as const, drag, draft: {
        x: Math.min(drag.startX, point.x),
        y: Math.min(drag.startY, point.y),
        width: Math.abs(dx), height: Math.abs(dy),
      } };
    }
    const { box } = drag;
    let next = box;
    if (dx !== 0 || dy !== 0) {
      if (drag.kind === "move") {
        next = movedBox(box, dx, dy, imageWidth, imageHeight);
      } else if (drag.kind === "vertex") {
        const points = box.points!.slice();
        const index = drag.vertexIndex;
        points[index] = clamp(points[index] + dx, 0, imageWidth);
        points[index + 1] = clamp(points[index + 1] + dy, 0, imageHeight);
        next = withPolygonPoints(box, points);
      } else {
        next = resizedBox(box, drag.handle, dx, dy, imageWidth, imageHeight, minimumBoxSize);
      }
    }
    return { kind: "edit" as const, box, next };
  };

  const onStagePointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (!drag || (drag.pointerId === null ? event.isPrimary === false : drag.pointerId !== event.pointerId)) return;
    pointerRef.current = { x: event.clientX, y: event.clientY };
    if (moveFrameRef.current !== null) return;
    moveFrameRef.current = window.requestAnimationFrame(() => {
      moveFrameRef.current = null;
      if (dragRef.current !== drag) return;
      const { x, y } = pointerRef.current;
      const preview = dragPosition(drag, x, y);
      if (preview.kind === "draw") setDraft(preview.draft);
      else setPreviewBox(preview.next);
    });
  };

  function finishGesture(drag: DragState, event: ReactPointerEvent<HTMLElement>) {
    if (readOnly || drag.boxes !== boxes) {
      cancelDrag();
      return;
    }
    // The pointer may be released before the scheduled preview paints.
    clearPointer();
    const result = dragPosition(drag, event.clientX, event.clientY);
    if (result.kind === "draw") {
      const { width, height } = result.draft;
      if (Math.min(width, height) < minimumBoxSize) {
        // Moving along just one axis while releasing a click still anchors the first corner.
        dragRef.current = { ...result.drag, pointerId: null };
        setDraft(result.draft);
        return;
      }
      setDraft(null);
      // The review list also contains predictions hidden by the confidence threshold.
      const newBox = { id: review?.nextBoxId ?? nextBoxIdRef.current++, classId: selectedClass, ...result.draft };
      onDrawingClassChange?.(selectedClass);
      onChange?.([...boxes, newBox]);
      setSelectedId(newBox.id);
      setTool("select");
    } else {
      setPreviewBox(null);
      if (shapeChanged(result.box, result.next)) {
        onChange?.(boxes.map((box) => box.id === result.box.id ? result.next : box));
      }
    }
  }

  const finishPointer = (event: ReactPointerEvent<HTMLElement>) => {
    const drag = dragRef.current;
    if (drag?.pointerId === event.pointerId) finishGesture(drag, event);
  };

  const cancelPointer = (event: ReactPointerEvent<HTMLElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) cancelDrag();
  };

  const deleteSelected = useCallback(() => {
    if (readOnly || !selectedId) return;
    const next = boxes.filter((box) => box.id !== selectedId);
    if (next.length === boxes.length) return;
    onChange?.(next);
    setSelectedId(0);
  }, [boxes, onChange, readOnly, selectedId]);

  const chooseClass = useCallback((classId: number) => {
    if (inspection) {
      setSelectedId(boxes.find(box => box.classId === classId)?.id ?? 0);
      return;
    }
    if (readOnly || (review && classId < 0)) return;
    onDrawingClassChange?.(classId);
    if (tool !== "draw" && selectedBox && selectedBox.classId !== classId) {
      onChange?.(boxes.map((box) => box.id === selectedId ? { ...box, classId } : box));
    }
  }, [boxes, inspection, onChange, onDrawingClassChange, readOnly, selectedBox, selectedId, tool, review]);

  const resetView = useCallback(() => {
    setZoom(FIT_ZOOM);
    setZoomOffset({ x: 0, y: 0 });
  }, []);

  const applyZoom = useCallback((nextValue: number, clientX?: number, clientY?: number) => {
    const next = clamp(nextValue, 50, 320);
    if (next === zoom) return;
    if (clientX !== undefined && clientY !== undefined) {
      const bounds = stageRef.current?.getBoundingClientRect();
      if (bounds) {
        const ratio = next / zoom;
        const anchorX = clientX - (bounds.left + bounds.width / 2 + zoomOffset.x);
        const anchorY = clientY - (bounds.top + bounds.height / 2 + zoomOffset.y);
        setZoomOffset({
          x: zoomOffset.x - anchorX * (ratio - 1),
          y: zoomOffset.y - anchorY * (ratio - 1),
        });
      }
    }
    setZoom(next);
  }, [zoomOffset, zoom]);

  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      if (Math.abs(event.deltaY) < Math.abs(event.deltaX)) return;
      event.preventDefault();
      applyZoom(zoom + (event.deltaY < 0 ? 8 : -8), event.clientX, event.clientY);
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, [applyZoom, zoom]);

  const shortcuts = labelType === "bbox" && !review && !inspection && onNavigate ? accountShortcuts : undefined;
  const createDisabled = readOnly || labelType === null || (review?.nextBoxId ?? 0) > 1000;
  const startDrawing = () => {
    if (createDisabled) return;
    if (review?.hidden) review.onShow();
    setSelectedId(0);
    setTool("draw");
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || isTypingTarget(event.target)) return;
      if (!shortcuts && (event.ctrlKey || event.metaKey || event.altKey)) return;
      if (shortcuts?.status === "loading") return;
      // Focus returns to the canvas on keydown. A held key still belongs to the recorder.
      if (!event.repeat) capturedKey.current = "";
      else if (capturedKey.current && event.code === capturedKey.current) {
        event.preventDefault();
        return;
      }
      const stage = stageRef.current;
      const screen = stage?.closest(".viewer-screen");
      if (review && (readOnly || screen?.querySelector("[role=listbox],dialog[open]"))) return;
      if (tool === "draw" && labelType === "polygon") {
        if (event.key === "Enter") {
          event.preventDefault(); finishPolygon(); return;
        }
        if (event.key === "Backspace") {
          event.preventDefault(); updatePolygonDraft(polygonDraftRef.current.slice(0, -2)); return;
        }
      }
      // Idle review reserves 1/2 for voting and Backspace for undoing a vote.
      if (review && !editing && ["1", "2", "Backspace"].includes(event.key)) return;
      const action = shortcuts ? shortcutForEvent(shortcuts.keys, event) : fixedCanvasAction(event);
      if (!action) return;
      if (shortcuts || (action === "cycle" && labelType === "bbox")) {
        if (screen?.querySelector('[role="dialog"], dialog[open], [role="listbox"]')) return;
        if (event.target instanceof Element && (event.target.closest("form") ||
          (screen && event.target !== document.body && !screen.contains(event.target)))) return;
        if ((event.key === "Enter" || event.key === " ") && event.target instanceof Element &&
          event.target.closest('button, a, [role="button"]')) return;
      }
      if (action === "cycle") {
        if (!stage || inspection) return;
        const index = boxes.findIndex((box) => box.id === selectedId);
        if (labelType !== "bbox") {
          if (event.target !== stage || !boxes[index + 1]) return;
          event.preventDefault();
          setSelectedId(boxes[index + 1].id);
          return;
        }
        event.preventDefault();
        if (!boxes.length) return;
        stage.focus({ preventScroll: true });
        setTool("select");
        setSelectedId(boxes[(index + 1) % boxes.length].id);
        return;
      }
      if (shortcuts || action === "delete") event.preventDefault();
      if (action === "previous" || action === "next") onNavigate?.(action === "previous" ? -1 : 1);
      else if (action === "zoomIn" || action === "zoomOut") applyZoom(zoom + (action === "zoomIn" ? 8 : -8));
      else if (action === "undo" && !readOnly) onUndo?.();
      else if (action === "delete" || action === "backspace") deleteSelected();
      else if (action === "create") startDrawing();
      else if (action.startsWith("class")) {
        const classId = Number(action.slice(5));
        if (classById.has(classId)) chooseClass(classId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("blur", cancelDrag);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("blur", cancelDrag);
    };
  }, [applyZoom, boxes, cancelDrag, chooseClass, classById, deleteSelected, finishPolygon, inspection, labelType, onNavigate, onUndo, readOnly, selectedId, shortcuts, tool, updatePolygonDraft, review, zoom]);

  const submitRename = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!rename || renameBusy) return;
    const value = rename.value.trim();
    if (!value) {
      setRenameError("클래스 이름을 입력하세요.");
      return;
    }
    setRenameBusy(true);
    setRenameError("");
    try {
      await onRenameClass?.(rename.id, value);
      setRename(null);
    } catch (reason) {
      setRenameError(reason instanceof Error ? reason.message : "이름을 저장하지 못했습니다.");
    } finally {
      setRenameBusy(false);
    }
  };

  async function toggleFullscreen() {
    setFullscreenError(false);
    try {
      if (document.fullscreenElement) await document.exitFullscreen();
      else await stageRef.current?.closest(".viewer-screen")?.requestFullscreen();
    } catch {
      setFullscreenError(true);
    }
  }

  const saveLabel = saveState === "saved" ? "저장됨" : saveState === "saving" ? "저장 중" : saveState === "rejected" ? "저장할 수 없음" : "재시도";

  return (
    <div className="viewer-body">
      <aside className="tool-rail" aria-label="라벨링 도구">
        <button className="rail-button" type="button" disabled={readOnly && !inspection} aria-label="선택" title="선택" aria-pressed={tool === "select"} onClick={() => { updatePolygonDraft([]); setTool("select"); }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" aria-hidden="true">
            <path d="m4 3 16 9-7 1 4 7-3 1-4-7-5 5Z" />
          </svg>
        </button>
        {labelType !== null ? <button className="rail-button" type="button" disabled={createDisabled} aria-label={creationLabel} title={creationLabel} aria-pressed={tool === "draw"} onClick={startDrawing}><Icon name={labelType === "polygon" ? "polygon" : "box"} size={17} /></button> : null}
        {review && <button className="rail-button" type="button" aria-label="박스 삭제" title="박스 삭제 (Del 또는 Backspace)"
          disabled={readOnly || !selectedId} onClick={deleteSelected}><Icon name="trash" size={17} /></button>}
      </aside>

      <div className="viewer-toolbar">
        {inspection && statusBadge}
        <strong className="code-text" title={imageAlt}>{imageAlt.split("/").at(-1)}</strong>
        {!inspection && <span>{imageWidth.toLocaleString()} × {imageHeight.toLocaleString()}</span>}
        {review?.toolbar}
        <div className="viewer-zoom">
          <button type="button" aria-label="축소" onClick={() => applyZoom(zoom - 8)}><Icon name="minus" size={16} /></button>
          <span>{Math.round(zoom / FIT_ZOOM * 100)}%</span>
          <button type="button" aria-label="확대" onClick={() => applyZoom(zoom + 8)}><Icon name="plus" size={16} /></button>
          <span className="viewer-divider" />
          <button type="button" aria-label="전체 화면" title="전체 화면" onClick={toggleFullscreen}><Icon name="expand" size={17} /></button>
          <span className="viewer-divider" />
          <button type="button" aria-label="화면 초기화" title="화면 초기화" onClick={resetView}><Icon name="refresh" size={17} /></button>
        </div>
      </div>
      {fullscreenError && <div className="viewer-load-notice" role="alert">
        전체 화면으로 전환할 수 없습니다.
        <button type="button" className="btn btn-secondary" onClick={() => setFullscreenError(false)}>닫기</button>
      </div>}

      <section
        ref={stageRef}
        className={`viewer-stage${tool === "draw" ? " is-drawing" : ""}${draft ? " is-placing-box" : ""}`}
        aria-label={inspection ? "이미지와 라벨" : "라벨 편집 캔버스"}
        tabIndex={0}
        onPointerDownCapture={event => event.currentTarget.focus({ preventScroll: true })}
        onPointerDown={onStagePointerDown}
        onPointerMove={onStagePointerMove}
        onPointerUp={finishPointer}
        onPointerCancel={cancelPointer}
        onLostPointerCapture={cancelPointer}
        onDoubleClick={onStageDoubleClick}
      >
        <div
          ref={frameRef}
          className="image-frame"
          style={{
            width: imageWidth * visualScale,
            height: imageHeight * visualScale,
            transform: `translate3d(${zoomOffset.x}px, ${zoomOffset.y}px, 0)`,
          }}
        >
          {decodedImage
            ? <div className="decoded-image" ref={mountImage} />
            : <img src={imageSrc} alt={imageAlt} draggable="false" />}
          {boxes.map((original) => {
            const box = previewBox?.id === original.id ? previewBox : original;
            const editorClass = classById.get(box.classId) ?? classes[0];
            const selected = box.id === selectedId;
            if (box.points) {
              const points = box.points;
              return <svg className={`editor-polygon${selected ? " is-selected" : ""}`} key={box.id}
                viewBox={imageViewBox} style={{ color: editorClass?.color }}>
                <polygon className={`editor-box polygon-shape${selected ? " is-selected" : ""}`}
                  aria-label={`${editorClass?.name ?? "미지정"} 다각형`} points={points.join(" ")}
                  onPointerDown={(event) => beginBoxDrag(event, box)} />
                {selected && !readOnly && tool === "select" ? <>
                  {points.map((value, index) => index % 2 ? null : <line key={`edge-${index}`} className="polygon-edge"
                    aria-label={`변 ${index / 2 + 1}`} x1={value} y1={points[index + 1]}
                    x2={points[(index + 2) % points.length]} y2={points[(index + 3) % points.length]}
                    strokeWidth={handleSize} onPointerDown={(event) => beginBoxDrag(event, box)}
                    onDoubleClick={(event) => { event.preventDefault(); event.stopPropagation(); insertVertex(box, index, event.clientX, event.clientY); }} />)}
                  {points.map((value, index) => index % 2 ? null : <rect key={`vertex-${index}`} className="polygon-handle"
                    aria-label={`꼭짓점 ${index / 2 + 1}`} x={value - handleSize / 2} y={points[index + 1] - handleSize / 2}
                    width={handleSize} height={handleSize} onPointerDown={(event) => beginVertexDrag(event, box, index)} />)}
                </> : null}
              </svg>;
            }
            return (
              <button
                className={`editor-box${selected ? " is-selected" : ""}`}
                type="button"
                key={box.id}
                aria-label={`${editorClass?.name ?? "미지정"} 바운딩 박스`}
                style={boxStyle(box, editorClass?.color)}
                // 키보드(Shift+Tab 등)로 초점이 온 박스를 고른다 — 초점 박스와 Delete 대상이 어긋나지 않게
                onFocus={() => {
                  if (inspection || box.id === selectedId) return;
                  setSelectedId(box.id);
                }}
                onPointerDown={(event) => beginBoxDrag(event, box)}
              >
                <span className="box-label" style={{
                  background: editorClass?.color,
                  transform: box.y * visualScale < 24 ? undefined : "translateY(-100%)",
                }}>{editorClass?.name ?? "미지정"}{box.score ? ` ${box.score}` : ""}</span>
                {selected && !readOnly ? HANDLES.map((handle) => (
                  <i
                    className={`resize-handle handle-${handle}`}
                    key={handle}
                    aria-hidden="true"
                    onPointerDown={(event) => beginResize(event, box, handle)}
                  />
                )) : null}
              </button>
            );
          })}
          {draft ? (
            <span
              className="editor-box draft-box"
              style={boxStyle(draft, classById.get(selectedClass)?.color)}
            />
          ) : null}
          {polygonDraft.length > 0 ? <svg className="polygon-draft" viewBox={imageViewBox}
            style={{ color: classById.get(selectedClass)?.color }}>
            <polyline points={polygonDraft.join(" ")} />
            {polygonDraft.map((value, index) => index % 2 ? null : <rect key={index} className="polygon-handle"
              x={value - handleSize / 2} y={polygonDraft[index + 1] - handleSize / 2} width={handleSize} height={handleSize} />)}
          </svg> : null}
        </div>
      </section>

      <aside className="inspector">
        <section>
          <h2>클래스 <span>{classes.length.toLocaleString()}개</span></h2>
          <div className="inspector-class-list">
            {classes.map((item) => rename?.id === item.id ? (
              <form className="inspector-class is-renaming" key={item.id} onSubmit={(event) => void submitRename(event)}>
                <span className="class-index">{item.id}</span>
                <input
                  autoFocus
                  value={rename.value}
                  aria-label={`${item.name} 클래스 이름`}
                  onChange={(event) => setRename({ id: item.id, value: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setRename(null);
                      setRenameError("");
                    }
                  }}
                />
                <button type="submit" aria-label="이름 저장" disabled={renameBusy}><Icon name="check" size={13} /></button>
                <button type="button" aria-label="이름 변경 취소" onClick={() => { setRename(null); setRenameError(""); }}><Icon name="x" size={13} /></button>
              </form>
            ) : (
              <div
                className="inspector-class"
                aria-pressed={selectedClass === item.id && (!inspection || selectedId !== 0)}
                aria-disabled={review && item.id < 0 ? true : undefined}
                role="button"
                tabIndex={0}
                key={item.id}
                onClick={() => chooseClass(item.id)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    chooseClass(item.id);
                  }
                }}
              >
                {canManageClasses ? <button
                  className="class-index class-color-trigger"
                  disabled={!canManageClasses}
                  type="button"
                  aria-label={`${item.name} 색상 변경`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setColorClassId((current) => current === item.id ? null : item.id);
                  }}
                >{item.id}</button> : <span className="class-index">{inspection ? item.sourceId : item.id < 0 ? "!" : item.id}</span>}
                <span className="viewer-class-name" title={item.name}><i style={{ background: item.color }} />{item.name}</span>
                {canManageClasses ? <button
                  className="class-rename-trigger"
                  type="button"
                  aria-label={`${item.name} 이름 변경`}
                  onClick={(event) => {
                    event.stopPropagation();
                    setRename({ id: item.id, value: item.name });
                    setRenameError("");
                  }}
                >✎</button> : null}
                <span className="mono">{item.count}</span>
                {colorClassId === item.id ? (
                  <ClassColorPicker
                    className={item.name}
                    color={item.color}
                    top={44}
                    onChange={(color) => onChangeClassColor?.(item.id, color)}
                    onClose={() => setColorClassId(null)}
                  />
                ) : null}
              </div>
            ))}
          </div>
          {renameError ? <p className="class-rename-error" role="alert">{renameError}</p> : null}
        </section>
        {imageInspector && <section className="image-inspector">
          {inspection || statusBadge ? <h2>이 이미지 {!inspection && statusBadge}</h2> : null}
          {imageInspector}
        </section>}
        <CanvasShortcuts shortcuts={shortcuts} classes={classes} labelType={labelType}
          canNavigate={!!onNavigate} review={!!review} inspection={inspection}
          finishCapture={code => {
            capturedKey.current = code;
            stageRef.current?.focus({ preventScroll: true });
          }} />
        {!inspection && <footer className="inspector-footer">
          <button
            className={`${saveState === "saved" ? "save-ok" : "save-pending"}${saveState === "error" || saveState === "rejected" ? " save-error" : ""}`}
            type="button"
            disabled={saveState !== "error"}
            onClick={onRetrySave}
          ><Icon name="cloud-check" size={19} />{saveLabel}</button>
          <button className="btn btn-secondary btn-sm" type="button" disabled={readOnly || undoDepth === 0} onClick={onUndo}><Icon name="undo" size={13} />실행취소</button>
          {completionAction ? <div className="viewer-completion-action">{completionAction}</div> : null}
        </footer>}
      </aside>
    </div>
  );
}
