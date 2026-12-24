import { type MouseEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  ApiError, assignImage, claimDatasetImage, completeImage, uncompleteImage,
  getDataset,
  getDatasetClasses,
  getProject,
  getDatasetImages,
  getImageAnnotations,
  imageResourceUrl,
  renameDatasetClass,
  updateProjectClass,
  saveImageAnnotations,
  type UploadProject,
  type AnnotationResponse,
  type BoxDto,
  type ClassRow,
  type ClassCatalog,
  type DatasetDetail,
  type ImageRow,
} from "../api/client";
import { getWorkspaceMembers, type WorkspaceMemberRow } from "../api/workspaces";
import { useAuthSession } from "../store/auth";
import { EditProjectClassesDialog } from "../components/EditProjectClassesDialog";
import { WorkspaceDialog } from "../components/WorkspaceDialog";
import { Brand } from "../components/AppShell";
import {
  prefetchAuthenticatedResource,
  prepareAuthenticatedImage,
  type DecodedImage,
} from "../components/AuthenticatedImage";
import { BboxCanvas, type EditorClass } from "../components/BboxCanvas";
import { ThemeToggle } from "../components/ThemeToggle";
import { ThumbStrip } from "../components/ThumbStrip";
import { type EditorBox, useAnnotationEdit } from "../hooks/useAnnotationEdit";
import { useBboxShortcuts } from "../hooks/useBboxShortcuts";
import { appHref, isAppLinkClick, navigateWithinApp } from "../navigation";
import { getAccountPresentation } from "../utils/accountPresentation";
import { CLASS_COLOR_PRESETS } from "../utils/classColors";
import * as adminAccess from "../utils/adminAccess";

interface ViewerPageProps {
  datasetId: number;
}

type ActiveImage = ImageRow & { media: DecodedImage };

interface ImagePageEntry {
  controller: AbortController;
  imageIds: number[];
}

interface AnnotationFlight {
  controller: AbortController;
  generation: number;
  catalogVersion: number;
  promise: Promise<AnnotationResponse>;
}

const PREFETCH_RADIUS = 3;
const IMAGE_PAGE_SIZE = 64;
const MAX_IMAGE_PAGES = 8;
const MAX_ANNOTATION_SNAPSHOTS = 24;
const ANNOTATION_FRESH_MS = 15_000;
const completionTime = new Intl.DateTimeFormat("ko-KR", {
  month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

function imageState(response: Omit<AnnotationResponse, "width" | "height">) {
  const { version, label_status, assignee_id, labeled_by, labeled_at, is_modified } = response;
  return { version, label_status, assignee_id, labeled_by, labeled_at, is_modified, box_count: response.boxes.length };
}

function scheduleIdleWork(work: () => void): () => void {
  if (typeof window.requestIdleCallback === "function") {
    const request = window.requestIdleCallback(work, { timeout: 500 });
    return () => window.cancelIdleCallback(request);
  }
  const request = window.setTimeout(work, 50);
  return () => window.clearTimeout(request);
}

function clamp(value: number, minimum: number, maximum: number) {
  return Math.min(maximum, Math.max(minimum, value));
}

function fromDto(box: BoxDto, width: number, height: number): EditorBox {
  return {
    id: box.id,
    classId: box.class_id,
    x: (box.cx - box.w / 2) * width,
    y: (box.cy - box.h / 2) * height,
    width: box.w * width,
    height: box.h * height,
    ...(box.points ? { points: box.points.map((value, index) => value * (index % 2 ? height : width)) } : {}),
  };
}

function toDto(box: EditorBox, width: number, height: number): Omit<BoxDto, "id"> {
  const left = clamp(Math.min(box.x, box.x + box.width), 0, width);
  const top = clamp(Math.min(box.y, box.y + box.height), 0, height);
  const right = clamp(Math.max(box.x, box.x + box.width), 0, width);
  const bottom = clamp(Math.max(box.y, box.y + box.height), 0, height);
  return {
    class_id: box.classId,
    cx: (left + right) / (2 * width),
    cy: (top + bottom) / (2 * height),
    w: (right - left) / width,
    h: (bottom - top) / height,
    ...(box.points ? { points: box.points.map((value, index) => clamp(value / (index % 2 ? height : width), 0, 1)) } : {}),
  };
}

const CLASS_MAPPING_ERROR = "클래스 목록이 바뀌어 내 편집을 옮길 수 없어요. 서버 것으로 불러와 주세요.";

function hasClassCatalog(value: { classes?: ClassRow[]; catalog_version?: number } | undefined): value is ClassCatalog {
  return !!value && Array.isArray(value.classes)
    && Number.isInteger(value.catalog_version) && value.catalog_version! >= 0;
}

function isTypingTarget(target: EventTarget | null) {
  return target instanceof HTMLElement && (
    target.isContentEditable
    || target.tagName === "INPUT"
    || target.tagName === "TEXTAREA"
    || target.tagName === "SELECT"
  );
}

export function ViewerPage({ datasetId }: ViewerPageProps) {
  const { user } = useAuthSession();
  const annotationCacheRef = useRef(new Map<number, { response: AnnotationResponse; expires: number }>());
  const rememberAnnotations = useCallback((response: AnnotationResponse) => {
    const cache = annotationCacheRef.current;
    cache.delete(response.image_id);
    cache.set(response.image_id, { response, expires: Date.now() + ANNOTATION_FRESH_MS });
    if (cache.size > MAX_ANNOTATION_SNAPSHOTS) cache.delete(cache.keys().next().value!);
  }, []);
  const annotationFlightsRef = useRef(new Map<number, AnnotationFlight>());
  const annotationGenerationRef = useRef(0);
  const appliedCatalogVersionRef = useRef(-1);
  const datasetContextRef = useRef(0);
  const imagePagesRef = useRef(new Map<number, ImagePageEntry>());
  const resetImagePages = useCallback(() => {
    for (const { controller } of imagePagesRef.current.values()) controller.abort();
    imagePagesRef.current.clear();
  }, []);
  const navigationRef = useRef(0);
  const targetIndexRef = useRef(0);
  const directionRef = useRef(1);
  const visibleMediaRef = useRef<DecodedImage | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [dataset, setDataset] = useState<DatasetDetail | null>(null);
  const [datasetAttempt, setDatasetAttempt] = useState(0);
  const [projectAttempt, setProjectAttempt] = useState(0);
  const [projectError, setProjectError] = useState<string | null>(null);
  const [projectEmpty, setProjectEmpty] = useState(false);
  const [classProject, setClassProject] = useState<UploadProject | null>(null);
  const [classRows, setClassRows] = useState<ClassRow[]>([]);
  const [drawingClassId, setDrawingClassId] = useState<number>();
  const classRowsRef = useRef(classRows);
  classRowsRef.current = classRows;
  const [projectName, setProjectName] = useState<string | null>(null);
  const [labelType, setLabelType] = useState<"bbox" | "polygon" | null>(null);
  const shortcuts = useBboxShortcuts(labelType ? user?.id : undefined, labelType ?? "bbox");
  const [colors, setColors] = useState<Record<string, string>>({});
  const [items, setItems] = useState<Map<number, ImageRow>>(new Map());
  const [total, setTotal] = useState(0);
  const [split, setSplit] = useState<string | null>(null);
  const [imageIndex, setImageIndex] = useState(0);
  const [loadedImage, setLoadedImage] = useState<ActiveImage | null>(null);
  const currentImage = items.get(imageIndex);
  const currentImageId = currentImage?.id;
  // Selection follows the scrubber immediately. The editor remains bound to
  // its last complete image/annotations pair until the new pair is ready.
  const switching = loadedImage ? loadedImage.id !== currentImageId : total > 0;
  const [error, setError] = useState<string | null>(null);
  const [homePath, setHomePath] = useState("/projects");

  useEffect(() => {
    let active = true;
    void adminAccess.adminHomePath().then((path) => {
      if (active) setHomePath(path);
    });
    return () => { active = false; };
  }, []);

  const [members, setMembers] = useState<WorkspaceMemberRow[]>([]);
  const [forcedReadOnly, setForcedReadOnly] = useState(false);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const [reloadPending, setReloadPending] = useState(false);
  const reloadRef = useRef<(() => Promise<void>) | null>(null);
  const [claimEmpty, setClaimEmpty] = useState(false);
  const [changingAssignee, setChangingAssignee] = useState(false);
  const canManage = dataset?.my_role === "owner";
  const canEdit = canManage || dataset?.my_role === "editor";
  const readOnly = forcedReadOnly || !canEdit || (loadedImage?.label_status === "in_progress"
    && loadedImage.assignee_id !== user?.id && !canManage);
  const memberName = (id: number | null | undefined) => members.find((member) => member.user_id === id)?.username
    || members.find((member) => member.user_id === id)?.email || "";
  const updateImage = useCallback((id: number, update: Partial<ImageRow>) => {
    setItems((current) => {
      for (const [index, item] of current) {
        if (item.id === id) return new Map(current).set(index, { ...item, ...update });
      }
      return current;
    });
    setLoadedImage((current) => current?.id === id ? { ...current, ...update } : current);
  }, []);

  const applyClassCatalog = useCallback((snapshot: ClassCatalog) => {
    if (!hasClassCatalog(snapshot) || snapshot.catalog_version <= appliedCatalogVersionRef.current) return;
    appliedCatalogVersionRef.current = snapshot.catalog_version;
    const next = snapshot.classes;
    const previous = classRowsRef.current;
    setDrawingClassId(id => {
      if (id === undefined) return;
      const name = previous.find(row => row.class_id === id)?.name;
      return next.find(row => row.name === name)?.class_id;
    });
    setColors((current) => Object.fromEntries(next.map((row, index) => [String(row.class_id),
      current[row.class_id] ?? CLASS_COLOR_PRESETS[index % CLASS_COLOR_PRESETS.length].value])));
    classRowsRef.current = next;
    setClassRows(next);
    for (const [id, cached] of annotationCacheRef.current) {
      if (cached.response.catalog_version < snapshot.catalog_version) annotationCacheRef.current.delete(id);
    }
    // An older in-flight read may return pre-change IDs. Its identity check
    // prevents a late response from repopulating the cache after invalidation.
    for (const [id, flight] of annotationFlightsRef.current) {
      if (flight.catalogVersion < snapshot.catalog_version) {
        flight.controller.abort();
        annotationFlightsRef.current.delete(id);
      }
    }
  }, []);

  const resetAnnotationRequests = useCallback(() => {
    annotationGenerationRef.current += 1;
    annotationFlightsRef.current.forEach(({ controller }) => controller.abort());
    annotationFlightsRef.current.clear();
    annotationCacheRef.current.clear();
  }, []);

  const invalidateImageAnnotations = useCallback((imageId: number) => {
    annotationFlightsRef.current.get(imageId)?.controller.abort();
    annotationFlightsRef.current.delete(imageId);
    annotationCacheRef.current.delete(imageId);
  }, []);

  const loadImageAnnotations = useCallback((imageId: number): Promise<AnnotationResponse> => {
    const cached = annotationCacheRef.current.get(imageId);
    if (cached && cached.expires > Date.now() && cached.response.catalog_version >= appliedCatalogVersionRef.current) {
      return Promise.resolve(cached.response);
    }
    annotationCacheRef.current.delete(imageId);

    const existing = annotationFlightsRef.current.get(imageId);
    if (existing) return existing.promise;

    const controller = new AbortController();
    const generation = annotationGenerationRef.current;
    const flight: AnnotationFlight = {
      controller,
      generation,
      catalogVersion: appliedCatalogVersionRef.current,
      promise: Promise.resolve(null as never),
    };
    flight.promise = getImageAnnotations(imageId, controller.signal)
      .then((response) => {
        if (generation !== annotationGenerationRef.current || annotationFlightsRef.current.get(imageId) !== flight) {
          throw new DOMException("어노테이션 요청이 취소되었습니다.", "AbortError");
        }
        if (response.image_id !== imageId) throw new Error("선택한 이미지와 라벨이 일치하지 않습니다.");
        if (!hasClassCatalog(response) || response.catalog_version < appliedCatalogVersionRef.current) {
          throw new Error("클래스 목록이 바뀌었습니다. 다시 불러와 주세요.");
        }
        rememberAnnotations(response);
        return response;
      })
      .finally(() => {
        if (annotationFlightsRef.current.get(imageId) === flight) {
          annotationFlightsRef.current.delete(imageId);
        }
      });
    annotationFlightsRef.current.set(imageId, flight);
    return flight.promise;
  }, [rememberAnnotations]);

  const saveAnnotations = useCallback(async (boxes: EditorBox[], workspaceId: number | null, expectedVersion: number, expectedCatalogVersion: number) => {
    const active = loadedImage;
    if (!active) return;
    const generation = annotationGenerationRef.current;
    try {
      const response = await saveImageAnnotations(active.id,
        boxes.map((box) => toDto(box, active.width, active.height)), workspaceId, expectedVersion, expectedCatalogVersion);
      if (generation === annotationGenerationRef.current) {
        invalidateImageAnnotations(active.id);
        if (response.catalog_version >= appliedCatalogVersionRef.current) {
          rememberAnnotations({ ...response, width: active.width, height: active.height });
        }
        updateImage(active.id, imageState(response));
      }
      return response;
    } catch (reason) {
      if (generation === annotationGenerationRef.current && reason instanceof ApiError && reason.status === 409) {
        const detail = reason.detail as {code?: string; assignee_id?: number;
          current?: Pick<AnnotationResponse, "version" | "boxes" | "classes" | "catalog_version" | "label_status" | "assignee_id">};
        if (detail?.code === "image_assigned_to_other") {
          invalidateImageAnnotations(active.id);
          updateImage(active.id, { label_status: "in_progress", assignee_id: detail.assignee_id });
        }
        if (detail?.code === "version_conflict" || detail?.code === "class_catalog_changed") {
          // This read must bypass prefetch/cache and preserve the write's workspace.
          invalidateImageAnnotations(active.id);
          let current = detail.current;
          if (hasClassCatalog(current)) {
            try {
              current = await getImageAnnotations(active.id, undefined, workspaceId);
            } catch {
              // Keep the original conflict if the fresh read fails.
            }
          }
          if (current) throw new ApiError(409, reason.message, { code: detail.code, current });
        }
      }
      throw reason;
    }
  }, [invalidateImageAnnotations, loadedImage, rememberAnnotations, updateImage]);

  const annotation = useAnnotationEdit([], saveAnnotations, {
    keyboardUndo: labelType !== "polygon" && !shortcuts, readOnly, editBlocked: switching || busy || reloadPending, onAssignmentConflict: () => setForcedReadOnly(true),
  });
  const { flush, reset, setCatalogVersion } = annotation;
  const actionBlocked = busy || switching || reloadPending || labelType === null || !!annotation.conflict
    || annotation.saveState === "rejected";

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    resetAnnotationRequests();
    datasetContextRef.current += 1;
    reloadRef.current = null;
    setReloadPending(false);
    busyRef.current = false;
    setBusy(false);
    appliedCatalogVersionRef.current = -1;
    classRowsRef.current = [];
    setDataset(null);
    setMembers([]);
    setForcedReadOnly(false);
    setClaimEmpty(false);
    setClassRows([]);
    setItems(new Map());
    setTotal(0);
    setSplit(null);
    targetIndexRef.current = 0;
    directionRef.current = 1;
    setImageIndex(0);
    setLoadedImage(null);
    setLoadError(null);
    setColors({});
    setProjectName(null);
    setProjectError(null);
    setLabelType(null);
    setProjectEmpty(false);
    setClassProject(null);
    setError(null);
    reset([]);
    void Promise.all([getDataset(datasetId, undefined, signal), getDatasetClasses(datasetId, undefined, signal)])
      .then(([detail, classes]) => {
        if (signal.aborted) return;
        setDataset(detail);
        void getWorkspaceMembers(detail.workspace_id).then(({ items: rows }) => {
          if (!signal.aborted) setMembers(rows);
        }).catch(() => {});
        applyClassCatalog(classes);
        setTotal(detail.image_count);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (signal.aborted) return;
        controller.abort();
        setError(reason instanceof Error ? reason.message : "데이터셋을 불러오지 못했습니다.");
      });
    return () => {
      controller.abort();
      datasetContextRef.current += 1;
      navigationRef.current += 1;
      visibleMediaRef.current?.release();
      visibleMediaRef.current = null;
      resetAnnotationRequests();
      resetImagePages();
    };
  }, [applyClassCatalog, datasetId, datasetAttempt, reset, resetAnnotationRequests, resetImagePages]);

  // Image loads must not clear a failed label-type lookup or reset edits on retry.
  useEffect(() => {
    if (!dataset || dataset.id !== datasetId) return;
    const controller = new AbortController();
    const { signal } = controller;
    setProjectError(null);
    void getProject(dataset.project_id, "summary", signal).then((project) => {
      if (signal.aborted) return;
      setProjectEmpty(project.classes.length === 0);
      setProjectName(project.name);
      setLabelType(project.label_type ?? "bbox");
      const colorByClass = new Map(project.classes.map((row) => [row.class_id, row.color]));
      setColors(Object.fromEntries(classRowsRef.current.map((item, index) => [String(item.class_id),
        colorByClass.get(item.class_id) ?? CLASS_COLOR_PRESETS[index % CLASS_COLOR_PRESETS.length].value])));
    }).catch((reason: unknown) => {
      if (!signal.aborted) setProjectError(reason instanceof Error ? reason.message : "프로젝트 유형을 불러오지 못했습니다.");
    });
    return () => controller.abort();
  }, [dataset, datasetId, projectAttempt]);

  const clearVisibleImage = useCallback(() => {
    visibleMediaRef.current?.release();
    visibleMediaRef.current = null;
    setLoadedImage(null);
    reset([]);
  }, [reset]);

  const activePage = Math.floor(imageIndex / IMAGE_PAGE_SIZE) * IMAGE_PAGE_SIZE;
  useEffect(() => {
    for (const [start, page] of imagePagesRef.current) {
      if (page.imageIds.length || Math.abs(start - activePage) <= IMAGE_PAGE_SIZE) continue;
      page.controller.abort();
      imagePagesRef.current.delete(start);
    }
  }, [activePage]);

  const requestRange = useCallback((from: number, to: number) => {
    if (dataset?.id !== datasetId || to <= from) return;
    // The thumbnail strip and the editor share both pending and loaded pages.
    const pages = imagePagesRef.current;
    const first = Math.floor(from / IMAGE_PAGE_SIZE) * IMAGE_PAGE_SIZE;
    for (let start = first; start < to; start += IMAGE_PAGE_SIZE) {
      const existing = pages.get(start);
      if (existing) {
        pages.delete(start);
        pages.set(start, existing);
        continue;
      }
      if (pages.size >= MAX_IMAGE_PAGES) {
        // A range can request adjacent pages before touching the editor's page.
        const oldest = [...pages.keys()].find((offset) => offset !== activePage)!;
        const evicted = pages.get(oldest)!;
        evicted.controller.abort();
        evicted.imageIds.forEach(invalidateImageAnnotations);
        pages.delete(oldest);
        setItems((current) => {
          const next = new Map(current);
          for (let i = oldest; i < oldest + IMAGE_PAGE_SIZE; i++) next.delete(i);
          return next;
        });
      }
      const controller = new AbortController();
      const entry: ImagePageEntry = { controller, imageIds: [] };
      pages.set(start, entry);
      void getDatasetImages(datasetId, start, IMAGE_PAGE_SIZE, split, {
        includeTotal: start === 0,
        signal: controller.signal,
      }).then((page) => {
        if (controller.signal.aborted) return;
        entry.imageIds = page.items.map((item) => item.id);
        if (page.total != null) setTotal(page.total);
        if (page.total === 0) {
          resetImagePages();
          setItems(new Map());
          targetIndexRef.current = 0;
          setImageIndex(0);
          setLoadError(null);
          clearVisibleImage();
          return;
        }
        const target = targetIndexRef.current;
        if (target >= start + page.items.length && target < start + IMAGE_PAGE_SIZE) {
          pages.delete(start);
          setLoadError("선택한 이미지가 목록에 없습니다.");
        }
        setItems((current) => {
          const next = new Map(current);
          page.items.forEach((item, offset) => {
            const index = start + offset;
            const previous = current.get(index);
            // A claim or save can finish before the surrounding page arrives.
            if (previous?.id === item.id && previous.version >= item.version) return;
            next.set(index, item);
          });
          return next;
        });
      }).catch((reason: unknown) => {
        if (controller.signal.aborted) return;
        pages.delete(start);
        const target = targetIndexRef.current;
        if (target >= start && target < start + IMAGE_PAGE_SIZE) {
          setLoadError(reason instanceof Error ? reason.message : "이미지 목록을 불러오지 못했습니다.");
        }
      });
    }
  }, [activePage, clearVisibleImage, dataset?.id, datasetId, invalidateImageAnnotations, resetImagePages, split]);

  useEffect(() => {
    if (!dataset || total === 0) return;
    requestRange(Math.max(0, imageIndex - 20), Math.min(total, imageIndex + 21));
  }, [dataset, imageIndex, requestRange, total]);

  useEffect(() => {
    // A selected neighbor can take over its existing prefetch. Discard
    // requests for positions we skipped, including on a distant page jump.
    for (const id of annotationFlightsRef.current.keys()) {
      if (id !== currentImageId) invalidateImageAnnotations(id);
    }
    if (!currentImage || currentImageId === undefined || loadedImage?.id === currentImageId) return;
    const controller = new AbortController();
    const { signal } = controller;
    const generation = annotationGenerationRef.current;
    const isCurrent = () => !signal.aborted && generation === annotationGenerationRef.current
      && targetIndexRef.current === imageIndex;
    let prepared: DecodedImage | undefined;
    const load = async () => {
      try {
        const [response, media] = await Promise.all([
          loadImageAnnotations(currentImageId),
          prepareAuthenticatedImage(imageResourceUrl(currentImageId), signal).then((value) => {
            if (signal.aborted) value.release();
            else prepared = value;
            return value;
          }),
        ]);
        if (!isCurrent()) return;
        const boxes = response.boxes.map((box) => fromDto(box, response.width, response.height));
        applyClassCatalog(response);
        reset(boxes, response.version, appliedCatalogVersionRef.current);
        setForcedReadOnly(false);
        setChangingAssignee(false);
        visibleMediaRef.current?.release();
        visibleMediaRef.current = media;
        prepared = undefined;
        const state = imageState(response);
        if (currentImage.version !== response.version) {
          setItems(current => new Map(current).set(imageIndex, { ...currentImage, ...state }));
        }
        setLoadedImage({ ...currentImage, ...state, width: response.width, height: response.height, media });
        setLoadError(null);
        setError(null);
      } catch (reason) {
        if (!isCurrent()) return;
        controller.abort();
        invalidateImageAnnotations(currentImageId);
        setLoadError(reason instanceof Error ? reason.message : "이미지와 라벨을 불러오지 못했습니다.");
      } finally {
        prepared?.release();
        prepared = undefined;
      }
    };
    void load();
    return () => {
      controller.abort();
      prepared?.release();
      prepared = undefined;
    };
    // Metadata updates (save, assignment) must never reset the editor.
  }, [applyClassCatalog, currentImageId, imageIndex, invalidateImageAnnotations, loadImageAnnotations, reset, retry]);

  const neighborIds: number[] = [];
  if (loadedImage && !switching) {
    for (let distance = 1; distance <= PREFETCH_RADIUS; distance++) {
      const step = distance * directionRef.current;
      for (const offset of [step, -step]) {
        const image = items.get(imageIndex + offset);
        if (image) neighborIds.push(image.id);
      }
    }
  }
  const neighborKey = neighborIds.join(",");
  useEffect(() => {
    if (!neighborKey) return;
    const controller = new AbortController();
    const { signal } = controller;
    // At most two neighbors at once. A save or unrelated page arrival
    // should not restart this queue when its ordered IDs are unchanged.
    const queue = neighborKey.split(",").map(Number);
    const worker = async () => {
      while (!signal.aborted && queue.length) {
        const id = queue.shift()!;
        await Promise.allSettled([
          prefetchAuthenticatedResource(imageResourceUrl(id), signal),
          loadImageAnnotations(id),
        ]);
      }
    };
    const cancelIdle = scheduleIdleWork(() => { void worker(); void worker(); });
    return () => { cancelIdle(); controller.abort(); };
  }, [neighborKey, loadImageAnnotations]);

  const retryImage = () => {
    setLoadError(null);
    if (!currentImage) requestRange(imageIndex, imageIndex + 1);
    else setRetry((value) => value + 1);
  };

  const navigate = useCallback(async (target: number) => {
    if (busyRef.current || total === 0) return;
    const next = clamp(target, 0, total - 1);
    if (next === targetIndexRef.current) return;
    const request = ++navigationRef.current;
    targetIndexRef.current = next;
    const saved = await flush();
    if (request !== navigationRef.current) return;
    if (!saved || busyRef.current) {
      targetIndexRef.current = imageIndex;
      return;
    }
    directionRef.current = next >= imageIndex ? 1 : -1;
    setLoadError(null);
    setImageIndex(next);
  }, [flush, imageIndex, total]);

  const navigateOffset = useCallback((offset: -1 | 1) => {
    void navigate(targetIndexRef.current + offset);
  }, [navigate]);

  const leaveViewer = async (event: MouseEvent<HTMLAnchorElement>) => {
    if (!isAppLinkClick(event)) return;
    event.preventDefault();
    const context = datasetContextRef.current;
    // A committed change awaiting a failed refresh has no unsaved edits.
    if (busyRef.current && !(reloadPending && !busy)) return;
    if (await flush() && context === datasetContextRef.current) navigateWithinApp(appHref(homePath));
  };

  useEffect(() => {
    if (classProject || (shortcuts && loadedImage)) return; // The mounted canvas handles navigation.
    const onKeyDown = (event: KeyboardEvent) => {
      if (isTypingTarget(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        navigateOffset(event.key === "ArrowRight" ? 1 : -1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [classProject, loadedImage, navigateOffset, shortcuts]);

  const changeSplit = async (nextSplit: string | null) => {
    if (busyRef.current || !dataset || nextSplit === split) return;
    const request = ++navigationRef.current;
    const saved = await flush();
    if (request !== navigationRef.current) return;
    if (!saved || busyRef.current) {
      targetIndexRef.current = imageIndex;
      return;
    }
    targetIndexRef.current = 0;
    directionRef.current = 1;
    setLoadError(null);
    resetImagePages();
    resetAnnotationRequests();
    setItems(new Map());
    setSplit(nextSplit);
    setImageIndex(0);
    const count = nextSplit === null
      ? dataset.image_count
      : dataset.splits.find((item) => item.split === nextSplit)?.image_count ?? 0;
    setTotal(count);
    if (!count) clearVisibleImage();
  };

  // Once a write has committed, a failed read must retry only the read.
  // Keep editing blocked until the boxes and version belong to one snapshot.
  const reloadAnnotations = useCallback(async (
    imageId: number, workspaceId: number, failureMessage: string, successMessage: string | null = null,
  ) => {
    const context = datasetContextRef.current;
    const reload = async () => {
      if (context !== datasetContextRef.current) return;
      try {
        invalidateImageAnnotations(imageId);
        const response = await getImageAnnotations(imageId, undefined, workspaceId);
        if (context !== datasetContextRef.current) return;
        if (response.image_id !== imageId || response.catalog_version < appliedCatalogVersionRef.current) {
          throw new Error(failureMessage);
        }
        const boxes = response.boxes.map((box) => fromDto(box, response.width, response.height));
        applyClassCatalog(response);
        rememberAnnotations(response);
        reset(boxes, response.version, appliedCatalogVersionRef.current);
        updateImage(imageId, {
          width: response.width, height: response.height,
          ...imageState(response),
        });
        reloadRef.current = null;
        setReloadPending(false);
        setError(successMessage);
      } catch {
        if (context !== datasetContextRef.current) return;
        setError(failureMessage);
        throw new Error(failureMessage);
      }
    };
    reloadRef.current = reload;
    setReloadPending(true);
    await reload();
  }, [applyClassCatalog, invalidateImageAnnotations, rememberAnnotations, reset, updateImage]);

  const retryReload = useCallback(async () => {
    const reload = reloadRef.current;
    if (!reload || busy) return;
    const context = datasetContextRef.current;
    busyRef.current = true;
    setBusy(true);
    try {
      await reload();
    } catch {
      // The reload retains its recovery action and reports the failure inline.
    } finally {
      if (context === datasetContextRef.current) {
        busyRef.current = reloadRef.current !== null;
        setBusy(false);
      }
    }
  }, [busy]);

  const renameClass = useCallback(async (classId: number, name: string) => {
    const failure = "저장하지 못해 이름을 바꾸지 않았어요";
    if (!canManage || !dataset || !loadedImage || switching || busyRef.current) throw new Error(failure);
    const context = datasetContextRef.current;
    const image = loadedImage;
    const workspaceId = dataset.workspace_id;
    const expectedCatalogVersion = annotation.catalogVersion;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const saved = await flush({ requireSaved: true });
      if (context !== datasetContextRef.current) return;
      if (!saved) throw new Error(failure);
      let renamed: ClassCatalog;
      try {
        renamed = await renameDatasetClass(datasetId, classId, name, expectedCatalogVersion, workspaceId);
      } catch (reason) {
        if (context !== datasetContextRef.current) return;
        if (reason instanceof ApiError && reason.status === 409
          && (reason.detail as { code?: string } | undefined)?.code === "class_catalog_changed") {
          const message = "클래스 목록이 바뀌어 새로 불러왔어요. 이름 변경을 다시 열어 주세요.";
          await reloadAnnotations(image.id, workspaceId, "클래스 목록을 새로 불러오지 못했어요. 다시 시도해 주세요.", message);
          if (context !== datasetContextRef.current) return;
          throw new Error(message);
        }
        throw reason;
      }
      if (context !== datasetContextRef.current) return;
      applyClassCatalog(renamed);
      setCatalogVersion(appliedCatalogVersionRef.current);
      await reloadAnnotations(image.id, workspaceId, "이름은 바꿨지만 새로 불러오지 못했어요. 다시 시도해 주세요.");
    } finally {
      if (context === datasetContextRef.current) {
        busyRef.current = reloadRef.current !== null;
        setBusy(false);
      }
    }
  }, [annotation.catalogVersion, applyClassCatalog, canManage, dataset, datasetId,
    flush, loadedImage, reloadAnnotations, setCatalogVersion, switching]);

  const changeClassColor = useCallback((classId: number, color: string) => {
    if (!canManage) return;
    setColors((current) => ({ ...current, [classId]: color }));
    const projectId = dataset?.project_id;
    if (projectId === undefined) return;
    void updateProjectClass(projectId, classId, { color }).catch(() => {
      setError("클래스 색을 저장하지 못했습니다.");
    });
  }, [canManage, dataset?.project_id]);

  const classes = useMemo<EditorClass[]>(() => {
    const counts = new Map<number, number>();
    for (const box of annotation.boxes) counts.set(box.classId, (counts.get(box.classId) ?? 0) + 1);
    return classRows.map((row, index) => ({
      id: row.class_id,
      name: row.name,
      color: colors[row.class_id] ?? CLASS_COLOR_PRESETS[index % CLASS_COLOR_PRESETS.length].value,
      count: counts.get(row.class_id) ?? 0,
    }));
  }, [annotation.boxes, classRows, colors]);

  const runImageAction = async (
    operation: (workspaceId: number) => Promise<{ image: ImageRow | null; position?: number }>,
  ) => {
    if (!dataset || !canEdit || switching || busyRef.current) return;
    const context = datasetContextRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      // A terminal rejection permits navigation, but must never authorize a write.
      const saved = await flush({ requireSaved: true });
      if (!saved || context !== datasetContextRef.current) return;
      const { image, position = imageIndex } = await operation(dataset.workspace_id);
      if (context !== datasetContextRef.current) return;
      setClaimEmpty(!image);
      if (!image) return;

      navigationRef.current += 1;
      targetIndexRef.current = position;
      setChangingAssignee(false);
      setForcedReadOnly(false);
      setItems((current) => new Map(current).set(position, image));
      setImageIndex(position);
      if (!loadedImage || image.id !== loadedImage.id) {
        invalidateImageAnnotations(image.id);
        directionRef.current = position >= imageIndex ? 1 : -1;
        setLoadError(null);
        return;
      }
      setLoadedImage({ ...loadedImage, ...image });
      await reloadAnnotations(image.id, dataset.workspace_id, "변경 사항은 반영됐지만 라벨을 불러오지 못했어요.");
    } catch (reason) {
      if (context === datasetContextRef.current) {
        setError(reason instanceof Error ? reason.message : "요청하지 못했어요");
      }
    } finally {
      if (context === datasetContextRef.current) {
        busyRef.current = reloadRef.current !== null;
        setBusy(false);
      }
    }
  };
  const claimNext = () => runImageAction((workspaceId) => claimDatasetImage(datasetId, split, workspaceId));
  const complete = (undo: boolean) => loadedImage && runImageAction(async (workspaceId) => ({
    image: await (undo ? uncompleteImage : completeImage)(loadedImage.id, workspaceId),
  }));
  const changeAssignee = (assignee: number | null) => loadedImage && canManage && runImageAction(async (workspaceId) => ({
    image: await assignImage(loadedImage.id, assignee, workspaceId),
  }));
  const localClassesMatch = annotation.conflict?.code === "version_conflict"
    && hasClassCatalog(annotation.conflict.current)
    && annotation.conflict.current.catalog_version === annotation.catalogVersion;
  const resolveConflict = async (choice: "server" | "local") => {
    if (!loadedImage || !dataset || !annotation.conflict || busyRef.current) return;
    if (choice === "local" && !localClassesMatch) { setError(CLASS_MAPPING_ERROR); return; }
    const context = datasetContextRef.current;
    busyRef.current = true; setBusy(true); setError(null);
    try {
      invalidateImageAnnotations(loadedImage.id);
      const response = await getImageAnnotations(loadedImage.id, undefined, dataset.workspace_id);
      if (context !== datasetContextRef.current) return;
      if (response.image_id !== loadedImage.id || response.version < annotation.conflict.current.version) {
        setError("조회 중 이미지 상태가 바뀌었어요. 다시 선택해 주세요.");
        return;
      }
      if (!hasClassCatalog(response)) { setError(CLASS_MAPPING_ERROR); return; }
      const server = { version: response.version, catalog_version: response.catalog_version,
        boxes: response.boxes.map((box) => fromDto(box, response.width, response.height)) };
      if (choice === "local" && response.label_status === "in_progress" && response.assignee_id !== user?.id && !canManage) {
        setForcedReadOnly(true);
        setError("다른 사람이 작업 중이에요. 서버 것으로 불러와 주세요.");
        updateImage(loadedImage.id, imageState(response));
        return;
      }
      if (choice === "local" && response.catalog_version !== annotation.catalogVersion) {
        setError(CLASS_MAPPING_ERROR);
        return;
      }
      const adopted = await annotation.resolveConflict(choice, server);
      if (!adopted || context !== datasetContextRef.current) return;
      // Adoption and catalog application belong to the same dataset context;
      // cache invalidation must never skip the latter after the hook resets.
      applyClassCatalog(response);
      if (choice === "server") {
        rememberAnnotations(response);
        updateImage(loadedImage.id, imageState(response));
        setForcedReadOnly(false);
      }
    } catch (reason) {
      if (context === datasetContextRef.current) {
        setError(reason instanceof Error ? reason.message : "최신 라벨을 불러오지 못했어요");
      }
    } finally {
      if (context === datasetContextRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };
  const showClassReminder = loadedImage && !readOnly && !switching && projectEmpty && classes.length === 0;
  const openFirstClasses = async () => {
    if (!showClassReminder || !canManage || !dataset || actionBlocked || busyRef.current) return;
    const context = datasetContextRef.current;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      if (!await flush({ requireSaved: true }) || context !== datasetContextRef.current) return;
      const project = await getProject(dataset.project_id, "upload-summary");
      if (context !== datasetContextRef.current) return;
      if (project.classes.length) {
        // Another owner already set up this project. Refresh instead of opening an editor.
        const catalog = await getDatasetClasses(datasetId, dataset.workspace_id);
        if (context !== datasetContextRef.current) return;
        applyClassCatalog(catalog);
        setCatalogVersion(appliedCatalogVersionRef.current);
        setProjectEmpty(false);
        setColors(Object.fromEntries(project.classes.map(row => [row.class_id, row.color])));
        return;
      }
      setClassProject(project);
    } catch (reason) {
      if (context === datasetContextRef.current) setError(reason instanceof Error ? reason.message : "프로젝트를 불러오지 못했어요.");
    } finally {
      if (context === datasetContextRef.current) {
        busyRef.current = false;
        setBusy(false);
      }
    }
  };

  const status = loadedImage?.label_status;
  const completedName = memberName(loadedImage?.labeled_by);
  const completedAt = loadedImage?.labeled_at ? new Date(loadedImage.labeled_at) : null;
  const canComplete = !readOnly && (status === "unlabeled" || (status === "in_progress" && loadedImage?.assignee_id === user?.id));
  const canUncomplete = status === "labeled" && canEdit && (canManage || loadedImage?.labeled_by === user?.id);
  const assignee = memberName(loadedImage?.assignee_id) || "이름 없음";
  const imageInspector = status === "labeled" ? (
    loadedImage?.labeled_by != null || completedAt ? (
      <div className="image-completion" title={[completedName, completedAt?.toLocaleString("ko-KR")].filter(Boolean).join(" · ")}>
        <strong>✓ 완료</strong>
        {completedName && <span>{completedName}</span>}
        {completedAt && <time dateTime={loadedImage?.labeled_at ?? undefined}>{completionTime.format(completedAt)}</time>}
      </div>
    ) : null
  ) : <div className="image-assignment">
    {status === "in_progress" ? <p title={assignee}>
      <span className="assignee-avatar" aria-hidden="true">{loadedImage?.assignee_id === user?.id
        ? getAccountPresentation(user).initials : Array.from(assignee)[0]}</span>
      <span className="sr-only">담당 </span>{assignee}
    </p> : null}
    {canManage ? <button className="btn btn-ghost btn-sm" disabled={actionBlocked} onClick={() => setChangingAssignee(!changingAssignee)}>바꾸기 ⌄</button> : null}
    {canManage && changingAssignee ? <select className="select" aria-label="이미지 담당 변경" disabled={actionBlocked} value={loadedImage?.assignee_id ?? ""} onChange={(event) => void changeAssignee(event.target.value ? Number(event.target.value) : null)}>
      <option value="">회수</option>{members.filter((member) => ["owner", "editor"].includes(member.role)).map((member) => <option key={member.user_id} value={member.user_id}>{memberName(member.user_id)}</option>)}</select> : null}
  </div>;

  return (
    <main className="viewer-screen" data-screen-label="07 라벨링 에디터">
      <header className="viewer-header">
        <a className="viewer-brand" href={appHref(homePath)} onClick={(event) => void leaveViewer(event)}><Brand /></a>
        <div className="breadcrumbs"><span title={projectName ?? ""}>{projectName ?? ""}</span><span aria-hidden="true">›</span><strong title={dataset?.name}>{dataset?.name ?? `데이터셋 ${datasetId}`}</strong></div>
        <div className="seg viewer-filters" role="group" aria-label="데이터 분할">
          <button className="seg-opt" type="button" aria-pressed={split === null} onClick={() => void changeSplit(null)}>전체 <b>{(dataset?.image_count ?? 0).toLocaleString()}</b></button>
          {dataset?.splits.map((item) => <button className="seg-opt" type="button" key={item.split} aria-pressed={split === item.split} onClick={() => void changeSplit(item.split)}>{item.split} <b>{item.image_count.toLocaleString()}</b></button>)}
        </div>
        <span className="viewer-divider" />
        <ThemeToggle />
        {canEdit ? <button className="btn btn-primary" disabled={actionBlocked} onClick={() => void claimNext()}>다음 이미지 →</button> : null}
      </header>

      {showClassReminder ? (
        <div className="viewer-class-reminder" role="status">
          <strong>등록된 클래스가 없어요.</strong>
          {canManage ? (
            <button type="button" className="btn btn-secondary btn-sm" disabled={actionBlocked || !!classProject}
              onClick={() => void openFirstClasses()}>클래스 추가</button>
          ) : "라벨링을 시작하려면 프로젝트 관리자에게 클래스 추가를 요청해 주세요."}
        </div>
      ) : null}
      {classProject ? (
        <EditProjectClassesDialog
          addFirst
          project={classProject}
          onClose={() => setClassProject(null)}
          onSaved={({ classes: saved, catalog_versions }) => {
            setClassProject(null);
            setProjectEmpty(false);
            const version = catalog_versions.find(row => row.dataset_id === datasetId);
            if (!version || version.catalog_version <= appliedCatalogVersionRef.current) {
              setDatasetAttempt(n => n + 1);
              return;
            }
            applyClassCatalog({ classes: saved, catalog_version: version.catalog_version });
            setCatalogVersion(appliedCatalogVersionRef.current);
            setColors(Object.fromEntries(saved.map(row => [row.class_id, row.color])));
            setDrawingClassId(saved[0]?.class_id);
          }}
        />
      ) : null}
      {claimEmpty ? <div className="banner-info" role="status">지금 가져올 이미지가 없어요 <button className="btn btn-ghost" disabled={actionBlocked} onClick={() => void claimNext()}>다시 시도</button></div> : null}
      {loadedImage && canEdit && readOnly ? <div className="banner-info">{`${memberName(loadedImage.assignee_id) || "다른 작업자"} 님이 작업 중인 이미지예요 — 보기만 할 수 있어요`}</div> : null}
      {loadedImage ? (
        <BboxCanvas
          labelType={labelType}
          shortcuts={shortcuts}
          key={loadedImage.id}
          readOnly={switching || readOnly || labelType === null || busy || reloadPending || !!annotation.conflict}
          catalogVersion={appliedCatalogVersionRef.current}
          canManageClasses={canManage && labelType !== null && !switching && !reloadPending}
          statusBadge={status === "labeled" ? null : status === "in_progress" ? (
            <span className={`tag ${loadedImage.assignee_id === user?.id ? "tag-accent" : "tag-warn"}`}>
              <span className="dot" />{loadedImage.assignee_id === user?.id ? "나" : memberName(loadedImage.assignee_id) || "다른 작업자"} · 작업 중
            </span>
          ) : <span className="tag tag-neutral">미배정</span>}
          imageInspector={imageInspector}
          completionAction={canComplete || canUncomplete ? (
            <button
              className={canUncomplete ? "btn btn-tint" : "btn btn-primary"}
              disabled={actionBlocked}
              aria-label={canUncomplete ? "완료됨, 누르면 완료 취소" : undefined}
              title={canUncomplete ? "클릭하면 완료를 취소하고 내 작업으로 가져옵니다" : undefined}
              onClick={() => void complete(canUncomplete)}
            >
              <span aria-hidden="true">✓</span> {canUncomplete ? "완료됨" : "완료"}
            </button>
          ) : null}
          imageSrc={loadedImage.media.image.src}
          imageAlt={loadedImage.filename}
          decodedImage={loadedImage.media.image}
          imageWidth={loadedImage.width}
          imageHeight={loadedImage.height}
          boxes={annotation.boxes}
          classes={classes}
          drawingClassId={drawingClassId}
          onDrawingClassChange={setDrawingClassId}
          saveState={annotation.saveState}
          undoDepth={annotation.undoDepth}
          onChange={annotation.applyChange}
          onUndo={annotation.undo}
          onRetrySave={annotation.retry}
          onNavigate={navigateOffset}
          onRenameClass={renameClass}
          onChangeClassColor={changeClassColor}
        />
      ) : (
        <div className="viewer-body"><section className="viewer-stage">
          {error ?? (loadError ? null : total === 0 && dataset ? "이미지가 없습니다." : "이미지를 불러오는 중…")}
          {error && !dataset ? <button className="btn btn-ghost" onClick={() => setDatasetAttempt(n => n + 1)}>데이터셋 다시 불러오기</button> : null}
        </section></div>
      )}

      {projectError ? <div className="viewer-inline-error" role="alert">{projectError}
        <button className="btn btn-ghost" onClick={() => setProjectAttempt(n => n + 1)}>프로젝트 다시 불러오기</button>
      </div> : null}
      {loadError ? <div className="viewer-load-notice" role="alert">
        {imageIndex + 1}번 이미지 · {loadError}
        <button className="btn btn-ghost btn-sm" onClick={retryImage}>다시 불러오기</button>
      </div> : loadedImage && switching ? <div className="viewer-load-notice is-pending" role="status">
        {imageIndex + 1}번 이미지 불러오는 중…
      </div> : null}
      {error && loadedImage ? <div className="viewer-inline-error" role="alert">{error}
        {reloadPending ? <button className="btn btn-ghost" disabled={busy} onClick={() => void retryReload()}>다시 불러오기</button> : null}
      </div> : null}
      {annotation.saveError ? <div className="viewer-inline-error" role="alert">{annotation.saveError}</div> : null}
      <ThumbStrip
        total={total}
        currentIndex={imageIndex}
        items={items}
        onSelect={(index) => void navigate(index)}
        onNavigate={navigateOffset}
        onRangeRequest={requestRange}
        statusLabel={(image) => image.label_status === "labeled" ? "✓" : image.label_status === "in_progress" ? (image.assignee_id === user?.id ? "나" : memberName(image.assignee_id) || "작업 중") : "—"}
      />
      {annotation.conflict ? <WorkspaceDialog title="그사이 다른 저장이 있었어요" busy={busy} onClose={() => {}}>
        <p>같은 이미지를 다른 탭이나 다른 사람이 먼저 저장했어요. 어느 쪽을 남길까요?</p>
        <div className="compare"><p>내 편집 박스 {annotation.boxes.length}개</p><p>서버 박스 {annotation.conflict.current.boxes.length}개</p></div>
        {!localClassesMatch ? <p role="alert">{CLASS_MAPPING_ERROR}</p> : error ? <p role="alert">{error}</p> : null}
        <div className="dialog-actions"><button className="btn btn-secondary" disabled={busy} onClick={() => void resolveConflict("server")}>서버 것으로</button>
          <button className="btn btn-primary" disabled={busy || readOnly || !localClassesMatch || error === CLASS_MAPPING_ERROR} onClick={() => void resolveConflict("local")}>내 것 유지</button></div>
      </WorkspaceDialog> : null}
    </main>
  );
}

export { fromDto as toEditorBox, toDto as toBoxDto };
