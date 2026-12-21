import { useWorkspace } from "../store/workspace";
import { useEffect, useMemo, useRef, useState } from "react";

import { ApiError, invalidateStorageQuotaCache } from "../api/client";
import {
  cancelRun,
  deleteRunArtifacts,
  getRunStatus,
  getRunInferenceImages,
  getRunLog,
  getRunMetrics,
  inferRunImage,
  runInferenceThumbUrl,
  type InferenceImagePage,
  type RunStatus,
  type RunMetric,
  type RunState,
} from "../api/training";
import { AppShell } from "../components/AppShell";
import { AuthenticatedImage } from "../components/AuthenticatedImage";
import { Icon } from "../components/Icon";
import { appHref, followAppLink } from "../navigation";
import { createInferenceQueue } from "../utils/inferenceQueue";
import { useNearViewport } from "../utils/useNearViewport";
import { downloadArtifact } from "../utils/download";
import {
  formatMetricValue,
  latestMetricValue,
  positionMetricValueLabels,
} from "../utils/runMetricChart";

const ACTIVE_STATES = new Set<RunState>(["queued", "running", "canceling"]);
const INFERENCE_PAGE_SIZE = 16;
const CHART_PLOT_LEFT = 44;
const CHART_PLOT_RIGHT = 584;
const CHART_VIEW_WIDTH = 600;
const CHART_VALUE_X = 552;
const CHART_VALUE_CONNECT_X = 522;
const CHART_VALUE_GAP = 19;
const CHART_TOP = 14;
const CHART_BOTTOM = 186;

type MetricKey = "box_loss" | "cls_loss" | "dfl_loss" | "seg_loss" | "map50" | "map5095" | "mask_map50" | "mask_map5095";

interface MetricSeries {
  key: MetricKey;
  label: string;
  color: string;
}

const LOSS_SERIES: MetricSeries[] = [
  { key: "box_loss", label: "box", color: "var(--color-class-3)" },
  { key: "cls_loss", label: "cls", color: "var(--color-class-1)" },
  { key: "dfl_loss", label: "dfl", color: "var(--color-class-5)" },
];

const MAP_SERIES: MetricSeries[] = [
  { key: "map50", label: "mAP50", color: "var(--color-class-2)" },
  { key: "map5095", label: "mAP50-95", color: "var(--color-class-6)" },
];

const SEG_LOSS_SERIES: MetricSeries[] = [
  ...LOSS_SERIES,
  { key: "seg_loss", label: "seg", color: "var(--color-class-4)" },
];
const SEG_MAP_SERIES: MetricSeries[] = [
  ...MAP_SERIES,
  { key: "mask_map50", label: "mask mAP50", color: "var(--color-class-0)" },
  { key: "mask_map5095", label: "mask mAP50-95", color: "var(--color-class-4)" },
];

function errorMessage(reason: unknown, fallback: string) {
  return reason instanceof Error ? reason.message : fallback;
}

function statusTag(state: RunState | null) {
  if (state === null) return <span className="tag tag-neutral">불러오는 중</span>;
  if (state === "failed") return <span className="tag tag-danger"><span className="dot" />실패</span>;
  if (state === "canceled") return <span className="tag tag-warn"><span className="dot" />취소됨</span>;
  if (state === "done") return <span className="tag tag-ok"><span className="dot" />완료</span>;
  if (state === "canceling") return <span className="tag tag-warn"><span className="dot" />취소 중</span>;
  return <span className="tag tag-accent"><span className="dot dot-pulse" />{state === "queued" ? "대기" : "실행 중"}</span>;
}

function formatDuration(milliseconds: number) {
  const minutes = Math.max(0, Math.round(milliseconds / 60_000));
  if (minutes < 60) return `${minutes}분`;
  return `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
}

function timingText(run: RunStatus | null) {
  if (!run?.started_at) return run?.state === "queued" ? "시작 대기 중" : "—";
  const end = run.finished_at ? new Date(run.finished_at).getTime() : Date.now();
  const elapsed = Math.max(0, end - new Date(run.started_at).getTime());
  if (!ACTIVE_STATES.has(run.state)) return formatDuration(elapsed);
  if (run.epoch <= 0 || run.epochs <= 0) return <>{formatDuration(elapsed)}<small>예상 계산 중</small></>;
  const estimatedTotal = elapsed * run.epochs / Math.min(run.epoch, run.epochs);
  return <>{formatDuration(elapsed)}<small>예상 {formatDuration(estimatedTotal)}</small></>;
}

function lossAxisMax(maxValue: number) {
  if (maxValue <= 0) return 1;
  const padded = maxValue * 1.05;
  const magnitude = 10 ** Math.floor(Math.log10(padded));
  const normalized = padded / magnitude;
  const rounded = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 4 ? 4 : normalized <= 5 ? 5 : 10;
  return rounded * magnitude;
}

function chartModel(metrics: RunMetric[], series: MetricSeries[], type: "loss" | "map", totalEpochs: number) {
  let maxValue = 0;
  for (const metric of metrics) {
    for (const { key } of series) {
      const value = metric[key];
      if (value !== null && Number.isFinite(value)) maxValue = Math.max(maxValue, value);
    }
  }
  const lastEpoch = metrics.at(-1)?.epoch ?? 0;
  const xMax = Math.max(1, totalEpochs, lastEpoch);
  const yMax = type === "map" ? Math.max(1, maxValue) : lossAxisMax(maxValue);
  const chartWidth = CHART_PLOT_RIGHT - CHART_PLOT_LEFT;
  const chartHeight = CHART_BOTTOM - CHART_TOP;

  const lines = series.map((entry) => {
    const points = metrics.flatMap((metric) => {
      const value = metric[entry.key];
      if (value === null || !Number.isFinite(value)) return [];
      const x = CHART_PLOT_LEFT + metric.epoch / xMax * chartWidth;
      const y = CHART_BOTTOM - value / yMax * chartHeight;
      return [{ x, y }];
    });
    return { ...entry, points, currentValue: latestMetricValue(metrics, entry.key) };
  });

  return { lines, xMax, yMax };
}

function ChartCard({ type, metrics, totalEpochs, segmentation = false }: { type: "loss" | "map"; metrics: RunMetric[]; totalEpochs: number; segmentation?: boolean }) {
  const loss = type === "loss";
  const series = loss ? (segmentation ? SEG_LOSS_SERIES : LOSS_SERIES) : (segmentation ? SEG_MAP_SERIES : MAP_SERIES);
  const { lines, xMax, yMax } = useMemo(
    () => chartModel(metrics, series, type, totalEpochs),
    [metrics, series, type, totalEpochs],
  );
  const hasPoints = lines.some((line) => line.points.length > 0);
  const yTicks = Array.from({ length: 5 }, (_, index) => ({
    value: yMax * (4 - index) / 4,
    y: CHART_TOP + index * (CHART_BOTTOM - CHART_TOP) / 4,
  }));
  const xTicks = Array.from(new Set(Array.from(
    { length: 6 },
    (_, index) => Math.round(xMax * index / 5),
  )));
  const currentValuePositions = useMemo(() => positionMetricValueLabels(
    lines.flatMap((line) => {
      const current = line.points.at(-1);
      return current && line.currentValue !== null ? [{ key: line.key, y: current.y }] : [];
    }),
    CHART_TOP,
    CHART_BOTTOM,
    CHART_VALUE_GAP,
  ), [lines]);

  return (
    <section className="card card-pad chart-card">
      <header className="chart-card-header">
        <div className="chart-card-heading">
          <h2>{loss ? "Loss" : "mAP (valid)"}</h2>
          <p className="sr-only">{loss ? "Training loss by epoch" : "Validation mAP by epoch"}</p>
        </div>
        <div className="chart-legend" aria-label="최신 측정값">
          {lines.map(({ key, label, color, currentValue }) => (
            <span className="chart-latest-value" key={key}>
              <i style={{ background: color }} />{label}
              <strong className="code-text">{currentValue === null ? "—" : formatMetricValue(currentValue)}</strong>
            </span>
          ))}
        </div>
      </header>
      <svg className="metric-chart" viewBox="0 0 600 218" tabIndex={0} role="img" aria-label={loss ? "실제 loss 차트" : "실제 mAP 차트"}>
        {yTicks.map(({ value, y }) => (
          <g key={`y-${value}`}>
            <line className="chart-grid-line" x1={CHART_PLOT_LEFT} x2={CHART_PLOT_RIGHT} y1={y} y2={y} />
            <text className="chart-axis-label" x={CHART_PLOT_LEFT - 8} y={y} textAnchor="end" dominantBaseline="middle">
              {value.toFixed(2)}
            </text>
          </g>
        ))}
        {xTicks.map((value) => {
          const x = CHART_PLOT_LEFT + value / xMax * (CHART_PLOT_RIGHT - CHART_PLOT_LEFT);
          return <text className="chart-axis-label" x={x} y={CHART_BOTTOM + 25} textAnchor="middle" key={`x-${value}`}>{value}</text>;
        })}
        {lines.map((line) => line.points.length > 1
          ? <polyline key={line.key} points={line.points.map(({ x, y }) => `${x},${y}`).join(" ")} stroke={line.color} />
          : line.points.length === 1
            ? <circle key={line.key} cx={line.points[0].x} cy={line.points[0].y} r="3" fill={line.color} />
            : null)}
        {lines.map((line) => {
          const point = line.points.at(-1);
          const labelY = currentValuePositions.find((position) => position.key === line.key)?.labelY;
          const current = point && labelY !== undefined && line.currentValue !== null
            ? { ...point, labelY, value: line.currentValue }
            : null;
          return current ? (
            <g key={`${line.key}-current`}>
              <circle className="chart-current-point" cx={current.x} cy={current.y} r="4" fill={line.color} />
              <path className="chart-current-connector" d={`M${current.x + 3} ${current.y}L${CHART_VALUE_CONNECT_X} ${current.labelY}`} stroke={line.color} />
              <rect className="chart-current-badge" x={CHART_VALUE_CONNECT_X} y={current.labelY - 9} width="60" height="18" rx="4" stroke={line.color} />
              <text className="chart-current-value" x={CHART_VALUE_X} y={current.labelY} textAnchor="middle" dominantBaseline="middle" fill={line.color}>
                {formatMetricValue(current.value)}
              </text>
            </g>
          ) : null;
        })}
        {!hasPoints ? <text x={CHART_VIEW_WIDTH / 2} y="90" textAnchor="middle" fill="var(--color-muted)" fontSize="11">측정값 없음</text> : null}
      </svg>
    </section>
  );
}

interface ParsedLogLine {
  key: string;
  timestamp: string;
  text: string;
  isError: boolean;
}

function parseLog(log: string): ParsedLogLine[] {
  return log.split(/\r?\n/).flatMap((line, index) => {
    if (line.length === 0) return [];
    const timestamp = line.match(/^\[?(\d{2}:\d{2}:\d{2}|\d+\/\d+)\]?\s*(.*)$/);
    const text = timestamp?.[2] ?? line;
    return [{
      key: `${index}-${line}`,
      timestamp: timestamp?.[1] ?? "",
      text,
      isError: /warning|error|traceback|fail/i.test(text),
    }];
  });
}

export function RunDetailPage({ runId }: { runId: number }) {
  const { active } = useWorkspace();
  const canManage = active?.role === "admin" || active?.role === "owner";
  const [run, setRun] = useState<RunStatus | null>(null);
  const [metrics, setMetrics] = useState<RunMetric[]>([]);
  const [log, setLog] = useState("");
  const [loadError, setLoadError] = useState<string | 404 | null>(null);
  const [metricError, setMetricError] = useState<string | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [follow, setFollow] = useState(true);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const [canceling, setCanceling] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const consoleRef = useRef<HTMLDivElement>(null);
  const statusRequest = useRef<AbortController | null>(null);
  const lastMetric = useRef<number | undefined>(undefined);
  const requestMetrics = useRef<((epoch: number) => void) | null>(null);
  const observedRunStateRef = useRef<RunState | null>(null);

  const [inferencePage, setInferencePage] = useState<InferenceImagePage | null>(null);
  const [inferenceTotal, setInferenceTotal] = useState<number | null>(null);
  const [inferenceCursors, setInferenceCursors] = useState<Array<number | null>>([null]);
  const [inferencePageIndex, setInferencePageIndex] = useState(0);
  const [selectedImage, setSelectedImage] = useState(0);
  const [inferenceLoading, setInferenceLoading] = useState(false);
  const [inferenceError, setInferenceError] = useState<string | null>(null);
  const [prediction, setPrediction] = useState<{ id: number; url: string } | null>(null);
  const [pageAttempt, setPageAttempt] = useState(0);
  const [predictionAttempt, setPredictionAttempt] = useState(0);
  const queueRef = useRef<ReturnType<typeof createInferenceQueue> | null>(null);
  const [predictionLoading, setPredictionLoading] = useState(false);
  const selectedThumb = useRef<HTMLButtonElement>(null);
  const [inferenceZoom, setInferenceZoom] = useState(100);
  const pendingInferenceSelectionRef = useRef<"first" | "last">("first");

  useEffect(() => {
    setRun(null);
    setMetrics([]);
    setLog("");
    setLoadError(null);
    setActionError(null);
    setNotice(null);
    observedRunStateRef.current = null;
    lastMetric.current = undefined;
    setMetricError(null);
    setLogError(null);
  }, [runId]);

  useEffect(() => {
    const controller = new AbortController();
    statusRequest.current = controller;
    const { signal } = controller;
    let timer: number | undefined;
    let delay = 2500;
    const refresh = async () => {
      if (signal.aborted) return;
      try {
        const next = await getRunStatus(runId, signal);
        if (signal.aborted) return;
        const previous = observedRunStateRef.current;
        if (previous && ACTIVE_STATES.has(previous) && !ACTIVE_STATES.has(next.state)) {
          invalidateStorageQuotaCache();
        }
        observedRunStateRef.current = next.state;
        setRun(next);
        setLoadError(null);
        delay = 2500;
        if (!ACTIVE_STATES.has(next.state)) return;
      } catch (reason) {
        if (signal.aborted) return;
        if (reason instanceof ApiError && reason.status === 404) {
          setRun(null);
          setLoadError(404);
          return;
        }
        setLoadError(errorMessage(reason, "run 정보를 불러오지 못했습니다."));
        if (reason instanceof ApiError && [401, 403].includes(reason.status)) return;
        delay = Math.min(30000, delay * 2);
      }
      timer = window.setTimeout(() => void refresh(), delay);
    };
    void refresh();
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [refreshVersion, runId]);

  useEffect(() => {
    if (run?.id !== runId) return;
    const controller = new AbortController();
    const { signal } = controller;
    // A long history read may span several status polls. Finish that read
    // and coalesce intervening epochs into one incremental follow-up.
    let pending: number | undefined;
    let reading = false;
    const drain = async () => {
      reading = true;
      while (!signal.aborted && pending !== undefined) {
        const from = lastMetric.current !== undefined && pending >= lastMetric.current
          ? lastMetric.current : undefined;
        pending = undefined;
        try {
          const rows = await getRunMetrics(runId, signal, from);
          if (signal.aborted) return;
          lastMetric.current = rows.at(-1)?.epoch;
          // The boundary epoch is inclusive so corrected values replace it.
          setMetrics(current => from === undefined ? rows : [
            ...current.filter(row => row.epoch < (rows[0]?.epoch ?? from)), ...rows,
          ]);
          setMetricError(null);
        } catch (reason) {
          if (!signal.aborted) setMetricError(errorMessage(reason, "학습 metrics를 불러오지 못했습니다."));
        }
      }
      reading = false;
    };
    requestMetrics.current = epoch => {
      pending = epoch;
      if (!reading) void drain();
    };
    return () => {
      requestMetrics.current = null;
      controller.abort();
    };
  }, [runId, run?.id, refreshVersion]);

  useEffect(() => {
    if (run?.id === runId) requestMetrics.current?.(run.epoch);
  }, [runId, run?.id, run?.epoch, run?.state, refreshVersion]);

  useEffect(() => {
    if (!run || run.id !== runId) return;
    if (run.artifacts_deleted_at) {
      setLog("");
      setLogError(null);
      return;
    }
    const running = ACTIVE_STATES.has(run.state);
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | undefined;
    const read = async () => {
      try {
        const next = await getRunLog(runId, signal);
        if (signal.aborted) return;
        setLog(next);
        setLogError(null);
      } catch (reason) {
        if (signal.aborted) return;
        setLogError(errorMessage(reason, "학습 로그를 불러오지 못했습니다."));
      }
      if (running) timer = window.setTimeout(() => void read(), 2500);
    };
    void read();
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [runId, run?.id, run?.state, run?.artifacts_deleted_at, refreshVersion]);

  const parsedLogs = useMemo(() => parseLog(log), [log]);
  const visibleLogs = useMemo(() => {
    const query = search.trim().toLowerCase();
    return query.length === 0
      ? parsedLogs
      : parsedLogs.filter((row) => `${row.timestamp} ${row.text}`.toLowerCase().includes(query));
  }, [parsedLogs, search]);

  useEffect(() => {
    if (!follow || !consoleRef.current) return;
    consoleRef.current.scrollTop = consoleRef.current.scrollHeight;
  }, [follow, visibleLogs]);

  const canInfer = run?.id === runId
    && run.state === "done"
    && run.artifacts_deleted_at === null;

  const { ref: inferenceSection, ready: nearViewer } = useNearViewport<HTMLElement>(canInfer);
  useEffect(() => {
    setInferencePage(null);
    setInferenceTotal(null);
    setInferenceCursors([null]);
    setInferencePageIndex(0);
    setSelectedImage(0);
    setInferenceError(null);
    setInferenceZoom(100);
    pendingInferenceSelectionRef.current = "first";
    if (!canInfer) return;
    const queue = createInferenceQueue((id, signal) => inferRunImage(runId, id, signal));
    queueRef.current = queue;
    return () => {
      queue.close();
      queueRef.current = null;
    };
  }, [canInfer, runId]);

  const inferenceCursor = inferenceCursors[inferencePageIndex] ?? null;

  useEffect(() => {
    if (!canInfer || !nearViewer) return;
    const controller = new AbortController();
    const { signal } = controller;
    setInferenceLoading(true);
    setInferenceError(null);
    setInferencePage(null);
    void getRunInferenceImages(runId, inferenceCursor, INFERENCE_PAGE_SIZE, signal)
      .then((page) => {
        if (signal.aborted) return;
        setInferencePage(page);
        if (page.total !== null) setInferenceTotal(page.total);
        setSelectedImage(
          pendingInferenceSelectionRef.current === "last"
            ? Math.max(0, page.items.length - 1)
            : 0,
        );
        pendingInferenceSelectionRef.current = "first";
      })
      .catch((reason: unknown) => {
        if (!signal.aborted) setInferenceError(errorMessage(reason, "추론 이미지 목록을 불러오지 못했습니다."));
      })
      .finally(() => {
        if (!signal.aborted) setInferenceLoading(false);
      });
    return () => controller.abort();
  }, [canInfer, nearViewer, inferenceCursor, runId, pageAttempt]);

  const selectedInferenceImage = inferencePage?.items[selectedImage];
  const imageId = selectedInferenceImage?.id;
  useEffect(() => {
    const thumb = selectedThumb.current;
    const strip = thumb?.parentElement;
    if (!thumb || !strip) return;
    if (thumb.offsetTop < strip.scrollTop) strip.scrollTop = thumb.offsetTop;
    else if (thumb.offsetTop + thumb.offsetHeight > strip.scrollTop + strip.clientHeight) {
      strip.scrollTop = thumb.offsetTop + thumb.offsetHeight - strip.clientHeight;
    }
  }, [imageId]);
  const inferenceImageUrl = prediction && prediction.id === imageId ? prediction.url : null;

  useEffect(() => {
    setInferenceZoom(100);
    setPrediction(null);
    const queue = queueRef.current;
    if (!canInfer || imageId === undefined || !queue) {
      setPredictionLoading(false);
      return;
    }
    const selection = new AbortController();
    let url: string | undefined;
    let timer: number | undefined;
    setPredictionLoading(true);
    setInferenceError(null);
    const show = (blob: Blob) => {
      if (selection.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setPrediction({ id: imageId, url });
      setPredictionLoading(false);
    };
    const cached = queue.cached(imageId);
    if (cached) show(cached);
    else timer = window.setTimeout(() => {
      void queue.request(imageId, selection.signal)
        .then(blob => { if (blob) show(blob); })
        .catch(reason => {
          if (selection.signal.aborted) return;
          setPredictionLoading(false);
          setInferenceError(errorMessage(reason, "이미지 추론에 실패했습니다."));
        });
    }, 150);
    return () => {
      selection.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [canInfer, runId, imageId, predictionAttempt]);

  const charts = useMemo(() => (
    <div className="chart-grid-layout">
      <ChartCard type="loss" metrics={metrics} totalEpochs={run?.epochs ?? 0} segmentation={run?.weights.endsWith("-seg.pt")} />
      <ChartCard type="map" metrics={metrics} totalEpochs={run?.epochs ?? 0} segmentation={run?.weights.endsWith("-seg.pt")} />
    </div>
  ), [metrics, run?.epochs, run?.weights]);

  if (loadError === 404) {
    return (
      <main className="not-found">
        <h1>학습 run을 찾을 수 없습니다.</h1>
        <a onClick={followAppLink} href={appHref("/runs")}>AI 학습 목록으로 돌아가기</a>
      </main>
    );
  }

  const progress = run && run.epochs > 0
    ? Math.min(100, Math.max(0, Math.round(run.epoch / run.epochs * 100)))
    : 0;
  const canCancel = canManage && run !== null && (run.state === "queued" || run.state === "running");
  const canDownload = run?.state === "done" && run.artifacts_deleted_at === null;
  const canClean = canManage && run !== null
    && !ACTIVE_STATES.has(run.state)
    && run.artifacts_deleted_at === null;

  const handleCancel = async () => {
    if (!canCancel || canceling) return;
    setCanceling(true);
    setActionError(null);
    setNotice(null);
    statusRequest.current?.abort();
    try {
      const result = await cancelRun(runId);
      setRun((current) => current === null ? null : { ...current, state: result.state });
      setNotice("학습을 취소했습니다.");
    } catch (reason: unknown) {
      setActionError(errorMessage(reason, "학습을 취소하지 못했습니다."));
    } finally {
      setCanceling(false);
      setRefreshVersion(value => value + 1);
    }
  };

  const handleDownload = async () => {
    if (!canDownload || downloading || cleaning) return;
    setDownloading(true);
    setActionError(null);
    setNotice(null);
    try {
      await downloadArtifact(runId, "best.pt");
      setNotice("best.pt 다운로드를 시작했습니다.");
    } catch (reason: unknown) {
      setActionError(errorMessage(reason, "best.pt를 다운로드하지 못했습니다."));
    } finally {
      setDownloading(false);
    }
  };

  const handleCleanup = async () => {
    if (!canClean || cleaning || downloading) return;
    setCleaning(true);
    setActionError(null);
    setNotice(null);
    try {
      await deleteRunArtifacts(runId);
      statusRequest.current?.abort();
      invalidateStorageQuotaCache();
      setRun((current) => current === null ? null : {
        ...current,
        artifacts_deleted_at: new Date().toISOString(),
      });
      setNotice("산출물을 정리했습니다.");
      setRefreshVersion((value) => value + 1);
    } catch (reason: unknown) {
      setActionError(errorMessage(reason, "산출물을 정리하지 못했습니다."));
    } finally {
      setCleaning(false);
    }
  };

  const previousInferencePage = () => {
    if (inferenceLoading || inferencePageIndex === 0) return;
    setInferencePage(null);
    setSelectedImage(0);
    pendingInferenceSelectionRef.current = "last";
    setInferencePageIndex((value) => value - 1);
  };

  const nextInferencePage = () => {
    if (inferenceLoading || inferencePage?.next_cursor === null || inferencePage?.next_cursor === undefined) return;
    const nextCursor = inferencePage.next_cursor;
    setInferencePage(null);
    setSelectedImage(0);
    pendingInferenceSelectionRef.current = "first";
    setInferenceCursors((current) => [
      ...current.slice(0, inferencePageIndex + 1),
      nextCursor,
    ]);
    setInferencePageIndex((value) => value + 1);
  };

  const pageStart = inferencePage && inferencePage.items.length > 0
    ? inferencePageIndex * INFERENCE_PAGE_SIZE + 1
    : 0;
  const pageEnd = inferencePage ? pageStart + inferencePage.items.length - 1 : 0;
  const selectedPosition = selectedInferenceImage ? pageStart + selectedImage : 0;
  const hasPreviousInference = selectedImage > 0 || inferencePageIndex > 0;
  const hasNextInference = inferencePage !== null && (
    selectedImage < inferencePage.items.length - 1
    || inferencePage.next_cursor !== null
  );
  const inferenceProgress = inferenceTotal !== null && inferenceTotal > 1
    ? Math.max(0, Math.min(100, (selectedPosition - 1) / (inferenceTotal - 1) * 100))
    : 0;

  const navigateInferenceImage = (offset: -1 | 1) => {
    if (inferenceLoading) return;
    if (!inferencePage) {
      if (offset === -1) previousInferencePage();
      return;
    }
    if (offset === -1) {
      if (selectedImage > 0) {
        setSelectedImage((value) => value - 1);
      } else {
        previousInferencePage();
      }
      return;
    }
    if (selectedImage < inferencePage.items.length - 1) {
      setSelectedImage((value) => value + 1);
    } else {
      nextInferencePage();
    }
  };

  return (
    <AppShell active="runs" mainClassName="run-detail">
      <header className="page-head">
        <div>
          <p className="kicker" aria-hidden="true">AI Training / Run details</p>
          <div className="run-title-row"><h1>run {runId}</h1>{statusTag(run?.state ?? null)}</div>
        </div>
        <div className="page-head-actions">
          <a className="btn btn-ghost" href={appHref("/runs")} onClick={followAppLink}><Icon name="chevron-left" size={16} />AI 학습으로 돌아가기</a>
          {canManage ? <button className="btn btn-danger" type="button" disabled={!canCancel || canceling} onClick={() => void handleCancel()}>{canceling ? "취소 중…" : "취소"}</button> : null}
          {canManage ? <button className="btn btn-secondary" type="button" disabled={!canClean || cleaning || downloading} onClick={() => void handleCleanup()}><Icon name="broom" size={17} />{run?.artifacts_deleted_at ? "정리됨" : cleaning ? "정리 중…" : "산출물 정리"}</button> : null}
          <button className="btn btn-primary" type="button" disabled={!canDownload || downloading || cleaning} onClick={() => void handleDownload()}><Icon name="download" size={17} />{downloading ? "다운로드 중…" : "best.pt 다운로드"}</button>
        </div>
      </header>
      {loadError ? <div className="run-notice" role="alert">{loadError}</div> : null}
      {metricError ? <div className="run-notice" role="alert">{metricError}</div> : null}
      {logError ? <div className="run-notice" role="alert">{logError}</div> : null}
      {loadError || metricError || logError ? <button className="btn btn-ghost btn-sm" type="button"
        disabled={canceling || cleaning} onClick={() => setRefreshVersion(value => value + 1)}>다시 시도</button> : null}
      {actionError ? <div className="run-notice" role="alert">{actionError}</div> : null}
      {run?.error ? <div className="run-notice" role="alert">{run.error}</div> : null}
      {notice ? <div className="run-notice" role="status">{notice}</div> : null}

      <section className="card card-pad run-progress-card">
        <span className="icon-tile"><Icon name="cpu" size={27} /></span>
        <div className="run-stat">학습 진행률<strong>{progress}%</strong></div>
        <div className="run-progress-line">
          <strong>{run?.epoch ?? 0} / {run?.epochs ?? 0} epoch</strong>
          <span className="code-text">{run?.weights?.replace(".pt", "")}</span>
          <span className="bar"><i style={{ width: `${progress}%` }} /></span>
        </div>
        <div className="run-stat">소요 시간<strong>{timingText(run)}</strong></div>
        <div className="run-stat">데이터셋<strong title={run?.dataset_name}>{run?.dataset_name ?? "—"}</strong></div>
      </section>

      {canInfer ? <section ref={inferenceSection} className="card card-pad inference-section" aria-labelledby="inference-title">
        <header className="sec inference-heading">
          <h2 id="inference-title">best.pt 추론</h2>
          <span className="tag tag-accent">{inferencePage?.split ?? (run?.split_mode === "3way" ? "test" : "valid")} · {inferenceTotal?.toLocaleString() ?? "—"}장</span>
        </header>
        <p className="sr-only">{inferencePage?.split ?? (run?.split_mode === "3way" ? "test" : "valid")} 분할 이미지를 선택하면 실제 {run?.weights.endsWith("-seg.pt") ? "세그멘테이션" : "bbox"} 추론 결과를 표시합니다</p>
        {inferenceError ? <div className="run-notice" role="alert">{inferenceError}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
            if (selectedInferenceImage) setPredictionAttempt(value => value + 1);
            else setPageAttempt(value => value + 1);
          }}>다시 시도</button>
        </div> : null}
        <article className="inference-viewer" aria-busy={inferenceLoading || predictionLoading}>
          <div className="inference-stage" aria-busy={predictionLoading}>
            <div className="inference-image-viewport">
              {inferenceImageUrl && selectedInferenceImage ? <img key={selectedInferenceImage.id} className="inference-result-image" src={inferenceImageUrl} alt={`${selectedInferenceImage.filename} best.pt 추론 결과`} style={{ width: `${inferenceZoom}%`, height: `${inferenceZoom}%` }} /> : <span>{inferenceError ? "추론 결과를 불러오지 못했습니다."
                : inferencePage?.items.length === 0 ? "추론할 이미지가 없습니다." : "추론 중…"}</span>}
            </div>
          </div>
          <div className="inference-timeline">
            <div className="inference-selection-meta">
              <h3>추론 이미지</h3>
              <span>{selectedPosition} / {inferenceTotal?.toLocaleString() ?? "—"}</span>
            </div>
            <div className="inference-thumb-strip">
              {inferencePage?.items.map((item, index) => (
                <button
                  type="button"
                  className={`inference-thumb${selectedImage === index ? " is-selected" : ""}`}
                  key={item.id}
                  ref={selectedImage === index ? selectedThumb : null}
                  aria-label={`${item.filename} 추론`}
                  aria-current={selectedImage === index ? "true" : undefined}
                  onClick={() => setSelectedImage(index)}
                ><AuthenticatedImage resourcePath={runInferenceThumbUrl(runId, item.id)} alt="" /></button>
              ))}
            </div>
            <div className="inference-controls">
              <button type="button" aria-label="축소" disabled={inferenceZoom <= 50} onClick={() => setInferenceZoom(value => Math.max(50, value - 10))}><Icon name="minus" size={16} /></button>
              <button type="button" aria-label="화면 초기화" title="화면 초기화" onClick={() => setInferenceZoom(100)}>{inferenceZoom}%</button>
              <button type="button" aria-label="확대" disabled={inferenceZoom >= 200} onClick={() => setInferenceZoom(value => Math.min(200, value + 10))}><Icon name="plus" size={16} /></button>
              <span className="viewer-divider" />
              <button type="button" aria-label="전체 화면" onClick={async event => {
                try {
                  if (document.fullscreenElement) await document.exitFullscreen();
                  else await event.currentTarget.closest(".inference-section")?.requestFullscreen();
                } catch { setActionError("전체 화면으로 전환할 수 없습니다."); }
              }}><Icon name="expand" size={17} /></button>
              <button className="inference-arrow left" type="button" aria-label="이전 이미지" disabled={!hasPreviousInference || inferenceLoading} onClick={() => navigateInferenceImage(-1)}><Icon name="chevron-left" size={18} /></button>
              <button className="inference-arrow right" type="button" aria-label="다음 이미지" disabled={!hasNextInference || inferenceLoading} onClick={() => navigateInferenceImage(1)}><Icon name="chevron-right" size={18} /></button>
            </div>
            <div className="inference-scrub" role="progressbar" aria-label="추론 이미지 위치" aria-valuemin={1} aria-valuemax={(inferenceTotal ?? pageEnd) || 1} aria-valuenow={selectedPosition || 1}>
              <i style={{ width: `${inferenceProgress}%` }} />
            </div>
            <span className="code-text">{selectedInferenceImage?.filename}</span>
          </div>
        </article>
      </section> : null}
      {charts}
      <div className="run-output">
        {run?.class_map?.length ? (
          <section className="card card-pad run-class-section" aria-labelledby="run-classes-title">
            <div className="sec"><h2 id="run-classes-title">결과 클래스</h2><span>{run.class_map.length}개</span></div>
            <table className="table run-class-table">
              <thead><tr><th>번호</th><th>결과 클래스</th><th>원본 클래스</th></tr></thead>
              <tbody>
                {run.class_map.map((row, index) => (
                  <tr key={index}>
                    <td className="mono">{index}</td>
                    <td><i className="run-class-dot" style={{ background: `var(--color-class-${index % 8})` }} />{row.name}</td>
                    <td>{row.sources.map(source => `${source.project_name} · ${source.class_name}`).join(", ")}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        ) : null}

        <section className="card card-pad log-card">
          <header className="log-toolbar">
            <h2>로그 <span>마지막 200줄</span></h2>
            <label className="search-field log-search"><Icon name="search" size={14} /><span className="sr-only">로그 검색</span><input type="search" placeholder="로그 검색" value={search} onChange={(event) => setSearch(event.target.value)} /></label>
            <button className="log-follow" type="button" aria-pressed={follow} onClick={() => setFollow((current) => !current)}><span className="follow-dot" />따라가기</button>
          </header>
          <div className="console code-text" aria-live="polite" ref={consoleRef}>
            {visibleLogs.map((row) => <div className={row.isError ? "line-error" : undefined} key={row.key}><span className="ts">{row.timestamp}</span>{row.text}</div>)}
            {visibleLogs.length === 0 ? <div>{search.trim() ? "검색 결과가 없습니다." : "로그가 없습니다."}</div> : null}
          </div>
        </section>
      </div>
    </AppShell>
  );
}
