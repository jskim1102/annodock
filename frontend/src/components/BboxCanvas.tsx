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
    }
  | {
      kind: "pan";
      pointerId: number;
      startClientX: number;
      startClientY: number;
      originX: number;
      originY: number;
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
  const frameRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<DragState | null>(null);
  const moveFrameRef = useRef<number | null>(null);
  const pointerRef = useRef({ x: 0, y: 0 });
  const polygonDraftRef = useRef<number[]>([]);
  const [polygonDraft, setPolygonDraft] = useState<number[]>([]);
  const nextId = useMemo(() => boxes.reduce((next, box) => Math.max(next, box.id + 1), 1), [boxes]);
  const nextBoxIdRef = useRef(nextId);
  const classById = useMemo(() => new Map(classes.map((item) => [item.id, item])), [classes]);
  const spaceDownRef = useRef(false);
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
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [spaceDown, setSpaceDown] = useState(false);
  const [isPanning, setIsPanning] = useState(false);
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
  const creationLabel = labelType === "polygon" ? "다각형 생성" : "박스 생성";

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
    setPan({ x: 0, y: 0 });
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
    const drag = dragRef.current;
    if (!drag) return;
    clearPointer();
    if (drag.kind === "pan") {
      setPan({ x: drag.originX, y: drag.originY });
      setIsPanning(false);
    } else {
      setPreviewBox(null);
      setDraft(null);
    }
  }, [clearPointer]);

  useLayoutEffect(() => clearPointer, [clearPointer]);
  useLayoutEffect(() => {
    // Undo, deletion or a read-only transition invalidates the drag snapshot.
    const drag = dragRef.current;
    if (drag && drag.kind !== "pan" && (readOnly || drag.boxes !== boxes)) cancelDrag();
  }, [boxes, readOnly, cancelDrag]);

  useLayoutEffect(() => {
    if (dragRef.current?.kind === "draw") cancelDrag();
    if (review?.hidden) {
      setSelectedId(0);
      setTool("select");
    }
  }, [imageSrc, imageWidth, imageHeight, labelType, catalogVersion, tool, cancelDrag, review?.hidden]);

  const beginPan = (event: ReactPointerEvent) => {
    dragRef.current = {
      kind: "pan",
      pointerId: event.pointerId,
      startClientX: event.clientX,
      startClientY: event.clientY,
      originX: pan.x,
      originY: pan.y,
    };
    setIsPanning(true);
    capturePointer(event.pointerId);
  };

  const beginBoxDrag = (event: ReactPointerEvent, box: EditorBox) => {
    if (dragRef.current) return;
    if (inspection && event.button === 0 && !spaceDownRef.current) {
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
    if (spaceDownRef.current) {
      beginPan(event);
      return;
    }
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
    if (spaceDownRef.current) {
      beginPan(event);
      return;
    }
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
    if (spaceDownRef.current) { beginPan(event); return; }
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
    if (readOnly || tool !== "select" || !box.points || spaceDownRef.current) return;
    const point = pointOnEdge(box.points, index, pointInImage(clientX, clientY));
    const points = [...box.points.slice(0, index + 2), point.x, point.y, ...box.points.slice(index + 2)];
    onChange?.(boxes.map((item) => item.id === box.id ? withPolygonPoints(box, points) : item));
  };

  const onStageDoubleClick = (event: ReactMouseEvent<HTMLElement>) => {
    if (readOnly || tool !== "select" || spaceDownRef.current) return;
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
    if (spaceDownRef.current) {
      event.preventDefault();
      if (drag) cancelDrag();
      beginPan(event);
      return;
    }
    const inImage = event.target instanceof Node && frameRef.current?.contains(event.target);
    if (drag) {
      // A second corner may land on top of another box.
      if (inImage) {
        event.preventDefault();
        finishGesture(drag, event);
      }
      return;
    }
    // 버튼 등 UI 요소 위에서는 팬/선택해제를 시작하지 않는다 —
    // 스테이지가 포인터를 캡처하면 버튼 click 이 죽는다.
    if (event.target instanceof Element && event.target.closest("button, a, input, select, textarea")) {
      return;
    }
    // 경계상자 밖(배경) 클릭 = 선택 해제
    const onBackground = !(event.target instanceof Element) || !event.target.closest(".editor-box");
    if (onBackground) {
      setSelectedId(0);
    }
    // 마우스(select) 모드에서 배경 드래그 = 팬
    if (tool === "select" && onBackground) {
      event.preventDefault();
      beginPan(event);
      return;
    }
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
    if (drag.kind === "pan") {
      return { kind: "pan" as const, pan: {
        x: drag.originX + clientX - drag.startClientX,
        y: drag.originY + clientY - drag.startClientY,
      } };
    }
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
      if (preview.kind === "pan") setPan(preview.pan);
      else if (preview.kind === "draw") setDraft(preview.draft);
      else setPreviewBox(preview.next);
    });
  };

  function finishGesture(drag: DragState, event: ReactPointerEvent<HTMLElement>) {
    if (drag.kind !== "pan" && (readOnly || drag.boxes !== boxes)) {
      cancelDrag();
      return;
    }
    // The pointer may be released before the scheduled preview paints.
    clearPointer();
    const result = dragPosition(drag, event.clientX, event.clientY);
    if (result.kind === "pan") {
      setPan(result.pan);
      setIsPanning(false);
    } else if (result.kind === "draw") {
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
    setPan({ x: 0, y: 0 });
  }, []);

  const applyZoom = useCallback((nextValue: number, clientX?: number, clientY?: number) => {
    const next = clamp(nextValue, 50, 320);
    if (next === zoom) return;
    if (clientX !== undefined && clientY !== undefined) {
      const bounds = stageRef.current?.getBoundingClientRect();
      if (bounds) {
        const ratio = next / zoom;
        const anchorX = clientX - (bounds.left + bounds.width / 2 + pan.x);
        const anchorY = clientY - (bounds.top + bounds.height / 2 + pan.y);
        setPan({
          x: pan.x - anchorX * (ratio - 1),
          y: pan.y - anchorY * (ratio - 1),
        });
      }
    }
    setZoom(next);
  }, [pan, zoom]);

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
  }, [applyZoom, onNavigate, zoom]);

  const createDisabled = readOnly || labelType === null || (review?.nextBoxId ?? 0) > 1000;
  const startDrawing = () => {
    if (createDisabled) return;
    if (review?.hidden) review.onShow();
    setSelectedId(0);
    setTool("draw");
  };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (review && (event.defaultPrevented || event.isComposing || readOnly ||
        stageRef.current?.closest(".viewer-screen")?.querySelector("[role=listbox],dialog[open]"))) return;
      if (isTypingTarget(event.target)) return;
      if (inspection && event.code === "Space" && event.target instanceof Element && event.target.closest("button, a, [role=button]")) return;
      if (event.code === "Space") {
        event.preventDefault();
        if (!spaceDownRef.current) {
          spaceDownRef.current = true;
          setSpaceDown(true);
        }
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "Escape") cancelDrag();
      if (tool === "draw" && labelType === "polygon") {
        if (event.key === "Enter") {
          event.preventDefault(); finishPolygon(); return;
        }
        if (event.key === "Backspace") {
          event.preventDefault(); updatePolygonDraft(polygonDraftRef.current.slice(0, -2)); return;
        }
        if (event.key === "Escape") {
          event.preventDefault(); updatePolygonDraft([]); setTool("select"); return;
        }
      }
      // Idle review reserves 1/2 for voting and Backspace for undoing a vote.
      if (review && !editing && ["1", "2", "Backspace"].includes(event.key)) return;
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        deleteSelected();
      } else if (event.key === "Tab" && !event.shiftKey && !inspection && event.target === stageRef.current && boxes.length > 0) {
        if (dragRef.current?.kind === "draw") cancelDrag();
        const index = boxes.findIndex((box) => box.id === selectedId);
        // 마지막 라벨 다음부터는 브라우저의 기본 Tab 순서를 따른다 (키보드를 캔버스에 가두지 않는다).
        // 그때 초점이 가는 박스 단추는 onFocus 에서 고른 박스가 된다 — Delete 가 초점 박스를 지운다.
        const next = boxes[index + 1];
        if (!next) return;
        event.preventDefault();
        setSelectedId(next.id);
      } else if (/^[0-9]$/.test(event.key)) {
        const classId = Number(event.key);
        if (classById.has(classId)) chooseClass(classId);
      } else if (event.code === "KeyN") {
        startDrawing();
      } else if (event.key === "Escape") {
        if (review) setSelectedId(0);
        setTool("select");
      }
    };
    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === "Space") {
        spaceDownRef.current = false;
        setSpaceDown(false);
      }
    };
    const onBlur = () => {
      cancelDrag();
      spaceDownRef.current = false;
      setSpaceDown(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [boxes, cancelDrag, chooseClass, classById, deleteSelected, finishPolygon, inspection, labelType, readOnly, resetView, selectedId, tool, updatePolygonDraft, review]);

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
        <button className="rail-button" type="button" disabled={readOnly && !inspection} aria-label="선택·팬" title="선택·팬" aria-pressed={tool === "select"} onClick={() => { updatePolygonDraft([]); setTool("select"); }}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinejoin="round" aria-hidden="true">
            <path d="m4 3 16 9-7 1 4 7-3 1-4-7-5 5Z" />
          </svg>
        </button>
        {labelType !== null ? <button className="rail-button" type="button" disabled={createDisabled} aria-label={creationLabel} title={creationLabel} aria-pressed={tool === "draw"} onClick={startDrawing}><Icon name={labelType === "polygon" ? "polygon" : "box"} size={17} /></button> : null}
        {review && <button className="rail-button" type="button" aria-label="박스 삭제" title="박스 삭제 (Delete)"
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
        className={`viewer-stage${tool === "draw" ? " is-drawing" : ""}${draft ? " is-placing-box" : ""}${spaceDown ? " is-pan-ready" : ""}${isPanning ? " is-panning" : ""}`}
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
            transform: `translate3d(${pan.x}px, ${pan.y}px, 0)`,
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
        <section className="shortcut-section">
          <h2>단축키</h2>
          <dl className="shortcut-list">
            <div><dt>팬</dt><dd><kbd>Space</kbd></dd></div>
            <div><dt>줌</dt><dd><kbd>휠</kbd></dd></div>
            {labelType !== null ? <div><dt>{creationLabel}</dt><dd><kbd>N</kbd></dd></div> : null}
            {labelType === "bbox" ? <>
              <div><dt>박스 그리기</dt><dd>두 모서리 클릭 또는 드래그</dd></div>
              <div><dt>그리기 취소</dt><dd><kbd>Esc</kbd></dd></div>
            </> : null}
            {labelType === "polygon" ? <>
              <div><dt>다각형 닫기</dt><dd>첫 점 · <kbd>Enter</kbd></dd></div>
              <div><dt>마지막 점 삭제</dt><dd><kbd>Backspace</kbd></dd></div>
              <div><dt>그리기 취소</dt><dd><kbd>Esc</kbd></dd></div>
              <div><dt>꼭짓점 추가</dt><dd>변 더블클릭</dd></div>
              <div><dt>꼭짓점 삭제</dt><dd><kbd>Alt</kbd>+클릭</dd></div>
            </> : null}
            {onNavigate ? <div><dt>이전·다음 이미지</dt><dd><kbd>← →</kbd></dd></div> : null}
            {!inspection && <><div><dt>{labelType === "polygon" ? "다음 다각형" : "다음 박스"}</dt><dd><kbd>Tab</kbd></dd></div>
            <div><dt>{review ? "편집 중 클래스" : "클래스"}</dt><dd><kbd>0–9</kbd></dd></div>
            {review && <div><dt>PASS · FAIL</dt><dd><kbd>P</kbd> <kbd>F</kbd></dd></div>}
            <div><dt>삭제</dt><dd><kbd>Del</kbd></dd></div>
            <div><dt>실행취소 50단계</dt><dd><kbd>Ctrl + Z</kbd></dd></div></>}
          </dl>
        </section>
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
