import { useWorkspace } from "../store/workspace";
import { useEffect, useMemo, useRef, useState } from "react";

import { ApiError, invalidateStorageQuotaCache } from "../api/client";
import {
  cancelRun,
  getRunStatus,
  getRunInferenceImages,
  getRunLog,
  getRunMetrics,
  inferRunBatch,
  inferRunImage,
  type InferenceImagePage,
  type RunStatus,
  type RunMetric,
  type RunState,
} from "../api/training";
import { AppShell } from "../components/AppShell";
import { RunCreatorTag, useRunCreators } from "../components/RunCreatorTag";
import { Icon } from "../components/Icon";
import { useRunNotice } from "../hooks/useRunNotice";
import { appHref, followAppLink } from "../navigation";
import { terminalRows } from "../utils/runTerminal";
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

function InferenceThumbnail({ id, queue, paused }: {
  id: number;
  queue: ReturnType<typeof createInferenceQueue> | null;
  paused: boolean;
}) {
  const [result, setResult] = useState<Blob | null>(null);
  const [url, setUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!queue || result || (paused && !queue.cached(id, true))) return;
    setFailed(false);
    const controller = new AbortController();
    void queue.request(id, controller.signal, true).then(blob => {
      if (!blob || controller.signal.aborted) return;
      setResult(blob);
    }).catch(() => {
      if (!controller.signal.aborted) setFailed(true);
    });
    return () => controller.abort();
  }, [id, queue, result, paused]);

  useEffect(() => {
    if (!result) return;
    const src = URL.createObjectURL(result);
    setUrl(src);
    return () => URL.revokeObjectURL(src);
  }, [result]);

  return url ? <img src={url} alt="" /> : <span>{failed ? "추론 실패" : "추론 중…"}</span>;
}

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

export function RunDetailPage({ runId, marketWorkspaceId }: { runId: number; marketWorkspaceId?: number }) {
  const { active } = useWorkspace();
  // 마켓 관리가 연 마켓 모델 run: run 이 든 워크스페이스로 읽고 마켓 관리로 돌아간다.
  const market = marketWorkspaceId !== undefined;
  const canManage = market || active?.role === "owner";
  const back = market ? { href: appHref("/admin/market?tab=dataset"), label: "마켓 관리로 돌아가기" }
    : { href: appHref("/runs"), label: "AI 학습으로 돌아가기" };
  const [run, setRun] = useState<RunStatus | null>(null);
  const [metrics, setMetrics] = useState<RunMetric[]>([]);
  const [log, setLog] = useState("");
  const [loadError, setLoadError] = useState<string | 404 | null>(null);
  const [metricError, setMetricError] = useState<string | null>(null);
  const [logError, setLogError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [notice, setNotice] = useRunNotice();
  const [search, setSearch] = useState("");
  const [follow, setFollow] = useState(true);
  const [refreshVersion, setRefreshVersion] = useState(0);
  const creators = useRunCreators(!market && run?.created_by != null, refreshVersion);
  const [canceling, setCanceling] = useState(false);
  const [downloading, setDownloading] = useState(false);
  const consoleRef = useRef<HTMLDivElement>(null);
  const statusRequest = useRef<AbortController | null>(null);
  const lastMetric = useRef<number | undefined>(undefined);
  const requestMetrics = useRef<((epoch: number) => void) | null>(null);
  const observedRunStateRef = useRef<RunState | null>(null);

  useEffect(() => {
    setRun(null);
    setMetrics([]);
    setLog("");
    setSearch("");
    setFollow(true);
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
        const next = await getRunStatus(runId, signal, marketWorkspaceId);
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
          const rows = await getRunMetrics(runId, signal, from, marketWorkspaceId);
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
    const show = (text: string) => {
      if (signal.aborted) return;
      setLog(text);
      setLogError(null);
    };
    const read = async () => {
      let delay = 500;
      try {
        show(await getRunLog(runId, signal, show, marketWorkspaceId));
      } catch (reason) {
        if (signal.aborted) return;
        setLogError(errorMessage(reason, "학습 출력을 불러오지 못했습니다."));
        if (reason instanceof ApiError && [401, 403, 404].includes(reason.status)) return;
        delay = 2500;
      }
      if (running && !signal.aborted) timer = window.setTimeout(() => void read(), delay);
    };
    void read();
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [runId, run?.id, run?.state, run?.artifacts_deleted_at, refreshVersion]);

  const rows = useMemo(() => log ? terminalRows(log) : [], [log]);
  const visibleRows = useMemo(() => {
    const query = search.trim().toLowerCase();
    return query ? rows.filter(row => row.text.toLowerCase().includes(query)) : rows;
  }, [rows, search]);
  const live = run && ACTIVE_STATES.has(run.state) && !run.artifacts_deleted_at && !logError;

  useEffect(() => {
    if (!follow || !consoleRef.current) return;
    consoleRef.current.scrollTop = consoleRef.current.scrollHeight;
  }, [follow, visibleRows]);

  const canInfer = run?.id === runId
    && run.state === "done"
    && run.artifacts_deleted_at === null;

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
        <a onClick={followAppLink} href={back.href}>{market ? back.label : "AI 학습 목록으로 돌아가기"}</a>
      </main>
    );
  }

  const progress = run && run.epochs > 0
    ? Math.min(100, Math.max(0, Math.round(run.epoch / run.epochs * 100)))
    : 0;
  const canCancel = canManage && run !== null && (run.state === "queued" || run.state === "running");
  const canDownload = !run?.market_trial && run?.state === "done" && run.artifacts_deleted_at === null;

  const handleCancel = async () => {
    if (!canCancel || canceling) return;
    setCanceling(true);
    setActionError(null);
    setNotice(null);
    statusRequest.current?.abort();
    try {
      const result = await cancelRun(runId, marketWorkspaceId);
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
    if (!canDownload || downloading) return;
    setDownloading(true);
    setActionError(null);
    setNotice(null);
    try {
      await downloadArtifact(runId, "best.pt", marketWorkspaceId);
      setNotice("best.pt 다운로드를 시작했습니다.");
    } catch (reason: unknown) {
      setActionError(errorMessage(reason, "best.pt를 다운로드하지 못했습니다."));
    } finally {
      setDownloading(false);
    }
  };

  return (
    <AppShell active={market ? "admin-market" : "runs"} mainClassName="run-detail" trainingActive={run && ACTIVE_STATES.has(run.state) ? true : undefined}>
      <header className="page-head">
        <div>
          <p className="kicker" aria-hidden={!run?.run_name}>{market ? "Market Training" : "AI Training"} / {run?.run_name ? `run ${runId}` : "Run details"}</p>
          <div className="run-title-row">
            <h1 title={run?.run_name ?? undefined}>{run?.run_name ?? `run ${runId}`}</h1>
            {statusTag(run?.state ?? null)}
            {!market && run?.created_by != null && <RunCreatorTag id={run.created_by} names={creators} />}
          </div>
        </div>
        <div className="page-head-actions">
          <a className="btn btn-ghost" href={back.href} onClick={followAppLink}><Icon name="chevron-left" size={16} />{back.label}</a>
          {canManage ? <button className="btn btn-danger" type="button" disabled={!canCancel || canceling} onClick={() => void handleCancel()}>{canceling ? "취소 중…" : "취소"}</button> : null}
          {run?.market_trial ? <span className="tag tag-accent">구매 전 테스트</span> :
          <button className="btn btn-primary" type="button" disabled={!canDownload || downloading} onClick={() => void handleDownload()}><Icon name="download" size={17} />{downloading ? "다운로드 중…" : "best.pt 다운로드"}</button>}
        </div>
      </header>
      {loadError ? <div className="run-notice" role="alert">{loadError}</div> : null}
      {metricError ? <div className="run-notice" role="alert">{metricError}</div> : null}
      {logError ? <div className="run-notice" role="alert">{logError}</div> : null}
      {loadError || metricError || logError ? <button className="btn btn-ghost btn-sm" type="button"
        disabled={canceling} onClick={() => setRefreshVersion(value => value + 1)}>다시 시도</button> : null}
      {actionError ? <div className="run-notice" role="alert">{actionError}</div> : null}
      {run?.error ? <div className="run-notice" role="alert">{run.error}</div> : null}
      {notice}
      {run?.market_trial && <p className="banner banner-info">내 데이터에서 따로 남긴 이미지만 테스트합니다. 결과 이미지와 가중치는 학습 종료 후 최대 24시간 동안 유지되며 다운로드할 수 없습니다.</p>}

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

      {canInfer ? <InferenceViewer key={runId} runId={runId} split={run.split_mode === "3way" ? "test" : "valid"}
        segmentation={run.weights.endsWith("-seg.pt")} workspaceId={marketWorkspaceId} /> : null}
      {charts}
      <section className="card training-terminal" aria-labelledby="terminal-title">
        <header className="terminal-toolbar">
          <h2 id="terminal-title"><span aria-hidden="true">&gt;_</span>학습 터미널</h2>
          <label className="search-field">
            <Icon name="search" size={14} /><span className="sr-only">출력 검색</span>
            <input type="search" placeholder="출력 검색" value={search} onChange={event => setSearch(event.target.value)} />
          </label>
          <button className="log-follow" type="button" aria-pressed={follow} onClick={() => setFollow(current => !current)}>
            <span className="follow-dot" />자동 스크롤
          </button>
        </header>
        <div className={`terminal-screen${live && !search.trim() ? " is-live" : ""}`}
          role="log" aria-live="off" aria-label="학습 터미널 출력" tabIndex={0} ref={consoleRef}
          onScroll={({ currentTarget }) => {
            const { scrollTop, clientHeight, scrollHeight } = currentTarget;
            setFollow(scrollTop + clientHeight >= scrollHeight - 4);
          }}>
          {visibleRows.map(({ text, spans }, index) => (
            <div key={index} className={/error|traceback|failed/i.test(text) ? "line-error" : undefined}>
              {spans.map((span, i) => span.color || span.bold
                ? <span key={i} style={{ color: span.color, fontWeight: span.bold ? 700 : undefined }}>{span.text}</span>
                : span.text)}
            </div>
          ))}
          {!visibleRows.length && <div>{search.trim() ? "검색 결과가 없습니다."
            : run?.artifacts_deleted_at ? "학습 산출물이 정리되었습니다."
            : !run || live ? "학습 출력을 기다리는 중…" : "학습 출력이 없습니다."}</div>}
        </div>
      </section>
    </AppShell>
  );
}


export function InferenceViewer({ runId, split, segmentation, trial, workspaceId }: {
  runId: number;
  split: "valid" | "test";
  segmentation: boolean;
  trial?: string;
  workspaceId?: number;
}) {
  const [inferencePage, setInferencePage] = useState<InferenceImagePage | null>(null);
  const [inferenceTotal, setInferenceTotal] = useState<number | null>(null);
  const [imageIndex, setImageIndex] = useState(0);
  const [scrubIndex, setScrubIndex] = useState<number | null>(null);
  const [inferenceLoading, setInferenceLoading] = useState(false);
  const [inferenceError, setInferenceError] = useState<string | null>(null);
  const [prediction, setPrediction] = useState<{ id: number; url: string } | null>(null);
  const [pageAttempt, setPageAttempt] = useState(0);
  const [predictionAttempt, setPredictionAttempt] = useState(0);
  const queueRef = useRef<ReturnType<typeof createInferenceQueue> | null>(null);
  const [predictionLoading, setPredictionLoading] = useState(false);
  const [visibleThumbs, setVisibleThumbs] = useState([0, 1, 2, 3]);
  const selectedThumb = useRef<HTMLButtonElement>(null);
  const [inferenceZoom, setInferenceZoom] = useState(100);

  const { ref: inferenceSection, ready: nearViewer } = useNearViewport<HTMLElement>(true);
  useEffect(() => {
    setInferencePage(null);
    setInferenceTotal(null);
    setImageIndex(0);
    setScrubIndex(null);
    setInferenceError(null);
    setInferenceZoom(100);
    const queue = createInferenceQueue(
      (id, signal) => inferRunImage(runId, id, signal, workspaceId),
      (ids, selected, signal) => inferRunBatch(runId, ids, selected, signal, trial, workspaceId),
    );
    queueRef.current = queue;
    return () => {
      queue.close();
      queueRef.current = null;
    };
  }, [runId, trial, workspaceId]);

  const selectedImage = imageIndex % INFERENCE_PAGE_SIZE;
  const pageOffset = imageIndex - selectedImage;

  useEffect(() => {
    if (!nearViewer) return;
    const controller = new AbortController();
    const { signal } = controller;
    setInferenceLoading(true);
    setInferenceError(null);
    setInferencePage(null);
    void getRunInferenceImages(runId, pageOffset, INFERENCE_PAGE_SIZE, signal, trial, workspaceId)
      .then((page) => {
        if (signal.aborted) return;
        setInferencePage(page);
        const total = page.total;
        if (total !== null) {
          setInferenceTotal(total);
          setImageIndex(current => Math.min(current, Math.max(0, total - 1)));
        }
      })
      .catch((reason: unknown) => {
        if (!signal.aborted) setInferenceError(errorMessage(reason, "추론 이미지 목록을 불러오지 못했습니다."));
      })
      .finally(() => {
        if (!signal.aborted) setInferenceLoading(false);
      });
    return () => controller.abort();
  }, [nearViewer, pageOffset, runId, pageAttempt, trial, workspaceId]);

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
  useEffect(() => {
    const strip = selectedThumb.current?.parentElement;
    if (!strip) return;
    const buttons = Array.from(strip.querySelectorAll("button"));
    const updateVisible = () => {
      const top = strip.scrollTop;
      const bottom = top + strip.clientHeight;
      const indices = buttons.flatMap((button, index) =>
        button.offsetTop < bottom && button.offsetTop + button.offsetHeight > top ? [index] : []
      );
      setVisibleThumbs(previous => previous.length === indices.length
        && indices.every((index, i) => previous[i] === index) ? previous : indices);
    };
    updateVisible();
    strip.addEventListener("scroll", updateVisible);
    const observer = new ResizeObserver(updateVisible);
    observer.observe(strip);
    return () => {
      strip.removeEventListener("scroll", updateVisible);
      observer.disconnect();
    };
  }, [inferencePage]);
  useEffect(() => {
    queueRef.current?.setVisible(inferencePage?.supports_batch
      ? inferencePage.items.filter((_, index) => visibleThumbs.includes(index)).map(item => item.id)
      : null);
  }, [inferencePage, visibleThumbs]);
  const inferenceImageUrl = prediction && prediction.id === imageId ? prediction.url : null;

  useEffect(() => {
    setInferenceZoom(100);
    setPrediction(null);
    const queue = queueRef.current;
    if (imageId === undefined || !queue) {
      setPredictionLoading(false);
      return;
    }
    const selection = new AbortController();
    let url: string | undefined;
    let timer: number | undefined;
    setPredictionLoading(true);
    setInferenceError(null);
    const show = (blob: Blob, preview = false) => {
      if (selection.signal.aborted) return;
      if (url) URL.revokeObjectURL(url);
      url = URL.createObjectURL(blob);
      setPrediction({ id: imageId, url });
      setPredictionLoading(preview);
    };
    const cached = queue.cached(imageId);
    if (cached) show(cached);
    else {
      const preview = queue.cached(imageId, true);
      if (preview) show(preview, true);
      timer = window.setTimeout(() => {
        void queue.request(imageId, selection.signal)
          .then(blob => { if (blob) show(blob); })
          .catch(reason => {
            if (selection.signal.aborted) return;
            setPredictionLoading(false);
            setInferenceError(errorMessage(reason, "이미지 추론에 실패했습니다."));
          });
      }, inferencePage?.supports_batch ? 40 : 150);
    }
    return () => {
      selection.abort();
      if (timer !== undefined) window.clearTimeout(timer);
      if (url) URL.revokeObjectURL(url);
    };
  }, [runId, imageId, predictionAttempt, inferencePage?.supports_batch]);

  const imageCount = inferenceTotal ?? 0;
  const position = scrubIndex ?? imageIndex;
  const inferenceProgress = imageCount > 1 ? position / (imageCount - 1) * 100 : 0;

  const selectInferenceImage = (index: number) => {
    if (index < 0 || index >= imageCount) return;
    if (index < pageOffset || index >= pageOffset + INFERENCE_PAGE_SIZE) setInferencePage(null);
    setImageIndex(index);
  };
  const commitScrub = () => {
    if (scrubIndex !== null) selectInferenceImage(scrubIndex);
    setScrubIndex(null);
  };

  return (
    <section ref={inferenceSection} className="card card-pad inference-section" aria-labelledby="inference-title">
        <header className="sec inference-heading">
          <h2 id="inference-title">테스트 결과</h2>
          <span className="tag tag-accent">{inferencePage?.split ?? split} · {inferenceTotal?.toLocaleString() ?? "—"}장</span>
        </header>
        <p className="sr-only">{inferencePage?.split ?? split} 분할 이미지를 선택하면 실제 {segmentation ? "세그멘테이션" : "bbox"} 추론 결과를 표시합니다</p>
        {inferenceError ? <div className="run-notice" role="alert">{inferenceError}
          <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
            if (selectedInferenceImage) setPredictionAttempt(value => value + 1);
            else setPageAttempt(value => value + 1);
          }}>다시 시도</button>
        </div> : null}
        <article className="inference-viewer" aria-busy={inferenceLoading || predictionLoading}>
          <div className="inference-stage" aria-busy={predictionLoading}>
            <div className="inference-image-viewport">
              {inferenceImageUrl && selectedInferenceImage ? <img key={selectedInferenceImage.id} className="inference-result-image" src={inferenceImageUrl} alt={`${selectedInferenceImage.filename} 테스트 결과`} style={{ width: `${inferenceZoom}%`, height: `${inferenceZoom}%` }} /> : <span>{inferenceError ? "추론 결과를 불러오지 못했습니다."
                : inferencePage?.items.length === 0 ? "추론할 이미지가 없습니다." : "추론 중…"}</span>}
            </div>
          </div>
          <div className="inference-timeline">
            <div className="inference-thumb-strip">
              {inferencePage?.items.map((item, index) => (
                <button
                  type="button"
                  className={`inference-thumb${selectedImage === index ? " is-selected" : ""}`}
                  key={item.id}
                  ref={selectedImage === index ? selectedThumb : null}
                  aria-label={`${item.filename} 추론`}
                  aria-current={selectedImage === index ? "true" : undefined}
                  onClick={() => selectInferenceImage(pageOffset + index)}
                >
                  {selectedImage === index ? (
                    inferenceImageUrl ? <img src={inferenceImageUrl} alt="" />
                      : <span>{inferenceError ? "추론 실패" : "추론 중…"}</span>
                  ) : visibleThumbs.includes(index) ? (
                    <InferenceThumbnail
                      id={item.id}
                      queue={queueRef.current}
                      paused={!inferenceError && (!inferenceImageUrl || predictionLoading)}
                    />
                  ) : null}
                </button>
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
                } catch { setInferenceError("전체 화면으로 전환할 수 없습니다."); }
              }}><Icon name="expand" size={17} /></button>
              <button className="inference-arrow left" type="button" aria-label="이전 이미지" disabled={imageIndex === 0} onClick={() => selectInferenceImage(imageIndex - 1)}><Icon name="chevron-left" size={18} /></button>
              <button className="inference-arrow right" type="button" aria-label="다음 이미지" disabled={imageIndex + 1 >= imageCount} onClick={() => selectInferenceImage(imageIndex + 1)}><Icon name="chevron-right" size={18} /></button>
            </div>
            <input
              className="thumb-scrub inference-scrub"
              type="range"
              min={1}
              max={Math.max(1, imageCount)}
              value={position + 1}
              disabled={imageCount <= 1}
              aria-label="추론 이미지 위치"
              style={{ backgroundImage: `linear-gradient(to right, var(--color-accent) ${inferenceProgress}%, var(--color-line) 0)` }}
              onChange={event => setScrubIndex(event.currentTarget.valueAsNumber - 1)}
              onPointerUp={commitScrub}
              onPointerCancel={() => setScrubIndex(null)}
              onKeyUp={commitScrub}
              onBlur={commitScrub}
            />
            <div className="inference-selection-meta">
              <span className="code-text" title={selectedInferenceImage?.filename}>{selectedInferenceImage?.filename}</span>
              <span>{imageCount ? (position + 1).toLocaleString() : 0} / {inferenceTotal?.toLocaleString() ?? "—"}</span>
            </div>
          </div>
        </article>
    </section>
  );
}
