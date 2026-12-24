import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";

import { ApiError } from "../api/client";
import {
  approveLabelingSubmission, getLabelingCreditUsers, getLabelingSubmission, getLabelingSubmissionImage,
  getLabelingSubmissions, rejectLabelingSubmission,
  type CreditUser, type ReviewChange, type ReviewDetail, type ReviewRow, type SubmissionStatus, type WorkBox,
} from "../api/labelingWork";
import { AppShell } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { WorkStatusTag } from "../components/WorkStatusTag";
import { appHref, followAppLink } from "../navigation";

const count = (value: number) => value.toLocaleString("ko-KR");
const when = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const errorText = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;
// 계정 목록에 이름이 없으면 이메일로 부른다
const who = (user: ReviewRow["user"]) => user.name || user.email;
const STATUSES: [SubmissionStatus, string, string][] = [
  ["pending", "검수 중", "검수할 그림이 없어요."],
  ["approved", "승인", "승인한 그림이 없어요."],
  ["rejected", "반려", "반려한 그림이 없어요."],
];
const KINDS: Record<ReviewChange["kind"], [string, string]> = {
  added: ["추가", "tag-ok"], changed: ["고침", "tag-warn"], deleted: ["지움", "tag-danger"], same: ["그대로", "tag-neutral"],
};

/** 라벨링 검수 — 참여자가 낸 그림을 원래 라벨과 비교해 승인 · 반려하고, 참여자별 크레딧을 본다 (관리자). */
export function LabelingReviewPage() {
  const [view, setView] = useState<"review" | "credits">("review");
  return (
    <AppShell active="admin-market" mainClassName="review-page fluid-shell">
      <header className="page-head">
        <div>
          <p className="kicker" aria-hidden="true">Labeling review</p>
          <h1>라벨링 검수</h1>
          <p className="page-head-sub">참여자가 낸 그림을 원래 라벨과 비교해 승인하거나 반려해요. 승인한 그림만 크레딧이 쌓여요.</p>
        </div>
        <div className="page-head-actions">
          <a className="btn btn-ghost" href={appHref("/admin/market")} onClick={followAppLink}>‹ 마켓 관리로 돌아가기</a>
        </div>
      </header>
      <div className="seg review-views" role="group" aria-label="검수 보기">
        <button className="seg-opt" type="button" aria-pressed={view === "review"} onClick={() => setView("review")}>낸 그림 검수</button>
        <button className="seg-opt" type="button" aria-pressed={view === "credits"} onClick={() => setView("credits")}>참여자 크레딧</button>
      </div>
      {view === "review" ? <ReviewQueue /> : <CreditTable />}
    </AppShell>
  );
}

function ReviewQueue() {
  const [status, setStatus] = useState<SubmissionStatus>("pending");
  const [rows, setRows] = useState<ReviewRow[] | null>(null);
  const [error, setError] = useState("");
  const [reload, setReload] = useState(0);
  const [selected, setSelected] = useState<number | null>(null);
  const [notice, setNotice] = useState("");
  // 승인 · 반려 응답이 늦게 와도(그새 다른 줄을 골라도) 지금 목록 · 고른 줄을 기준으로 바꾼다
  const latest = useRef({ rows, status, selected });
  useEffect(() => { latest.current = { rows, status, selected }; });

  useEffect(() => {
    const controller = new AbortController();
    setRows(null);
    setError("");
    void getLabelingSubmissions(status, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setRows(result.submissions);
      setSelected(current => result.submissions.some(row => row.submission_id === current)
        ? current : result.submissions[0]?.submission_id ?? null);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(errorText(reason, "낸 그림 목록을 불러오지 못했어요."));
    });
    return () => controller.abort();
  }, [status, reload]);

  // 검수 중 목록에서는 처리한 그림을 빼고, 그 그림을 보고 있었으면 다음 그림을 연다.
  const reviewed = (row: ReviewRow) => {
    setNotice(row.status === "approved"
      ? `승인했어요. ${who(row.user)} 님에게 ${count(row.credits)}크레딧이 쌓였어요.`
      : `반려했어요. ${who(row.user)} 님에게 이유와 함께 돌아가요.`);
    const { rows, status, selected } = latest.current;
    if (!rows) return;
    if (status !== "pending") {
      setRows(rows.map(item => item.submission_id === row.submission_id ? row : item));
      return;
    }
    const index = rows.findIndex(item => item.submission_id === row.submission_id);
    const rest = rows.filter(item => item.submission_id !== row.submission_id);
    setRows(rest);
    if (selected === row.submission_id) setSelected(rest[Math.min(index, rest.length - 1)]?.submission_id ?? null);
  };
  // 응답 전에 다른 줄로 옮겨 갔으면 실패를 위 안내로 알린다 (그 줄을 보고 있으면 그 자리에 보인다)
  const failed = (id: number, message: string) => {
    if (latest.current.selected !== id) setNotice(message);
  };
  const stale = (message: string) => {
    setNotice(message);
    setReload(value => value + 1);
  };
  const choose = (event: KeyboardEvent<HTMLTableRowElement>, id: number) => {
    if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
    event.preventDefault();
    setSelected(id);
  };
  const empty = STATUSES.find(([value]) => value === status)![2];

  return <>
    {notice ? <div className="note review-notice" role="status"><Icon name="info" size={18} /><span>{notice}</span>
      <button className="btn btn-ghost btn-sm" type="button" onClick={() => setNotice("")}>닫기</button></div> : null}
    <div className="review-layout">
      <section className="card review-list" aria-labelledby="review-list-title">
        <header className="review-list-head">
          <h2 id="review-list-title" className="sr-only">낸 그림 목록</h2>
          <div className="seg" role="group" aria-label="검수 상태">{STATUSES.map(([value, label]) =>
            <button className="seg-opt" type="button" key={value} aria-pressed={status === value}
              onClick={() => { setStatus(value); setNotice(""); }}>{label}</button>)}</div>
          <button className="btn btn-ghost btn-sm icon-button" type="button" aria-label="목록 새로고침" title="새로고침"
            onClick={() => setReload(value => value + 1)}><Icon name="refresh" size={17} /></button>
        </header>
        {error ? <div className="review-none" role="alert">{error}
          <button className="btn btn-ghost btn-sm" type="button" onClick={() => setReload(value => value + 1)}>다시 시도</button></div>
          : !rows ? <p className="review-none" role="status">불러오는 중…</p>
            : !rows.length ? <p className="review-none">{empty}</p>
              : <table className="table work-table review-table" aria-label={`${STATUSES.find(([value]) => value === status)![1]} 목록`}>
                <thead><tr><th>낸 그림</th><th className="num">센 객체</th><th className="num">크레딧</th></tr></thead>
                <tbody>{rows.map(row => <tr key={row.submission_id} tabIndex={0} aria-selected={row.submission_id === selected}
                  onClick={() => setSelected(row.submission_id)} onKeyDown={event => choose(event, row.submission_id)}>
                  <td data-label="낸 그림"><strong className="work-title">{row.listing_title}</strong>
                    <span className="review-sub">{who(row.user)} · {when.format(new Date(row.submitted_at))}</span></td>
                  <td data-label="센 객체" className="num">{row.counted_objects ? `${count(row.counted_objects)}개` : "없음"}</td>
                  <td data-label="크레딧" className="num">{row.status === "rejected" ? "—" : count(row.credits)}</td>
                </tr>)}</tbody>
              </table>}
      </section>
      {selected === null ? <section className="card card-pad review-detail review-idle">
        <span className="icon-tile" aria-hidden="true"><Icon name="check-circle" size={23} /></span>
        <p>{rows ? empty : "낸 그림을 고르면 여기에서 비교해 볼 수 있어요."}</p>
      </section> : <ReviewPanel key={selected} id={selected} onReviewed={reviewed} onStale={stale} onFailed={failed} />}
    </div>
  </>;
}

function bounds(box: WorkBox) {
  if (box.points?.length) {
    const xs = box.points.filter((_, index) => index % 2 === 0), ys = box.points.filter((_, index) => index % 2 === 1);
    return { x: Math.min(...xs), y: Math.min(...ys) };
  }
  return { x: box.cx - box.w / 2, y: box.cy - box.h / 2 };
}

function Shape({ box, width, height, className }: { box: WorkBox; width: number; height: number; className: string }) {
  if (box.points?.length) {
    return <polygon className={className} points={box.points.map((value, index) => value * (index % 2 ? height : width)).join(" ")} />;
  }
  return <rect className={className} x={(box.cx - box.w / 2) * width} y={(box.cy - box.h / 2) * height}
    width={box.w * width} height={box.h * height} />;
}

function ReviewPanel({ id, onReviewed, onStale, onFailed }: {
  id: number; onReviewed: (row: ReviewRow) => void; onStale: (message: string) => void; onFailed: (id: number, message: string) => void;
}) {
  const [detail, setDetail] = useState<ReviewDetail | null>(null);
  const [error, setError] = useState("");
  // shown — 그림이 실제로 화면에 떴다 (<img> onLoad). 받은 주소만으로는 승인하지 않는다.
  const [image, setImage] = useState<{ src?: string; error?: string; shown?: boolean }>({});
  const [attempt, setAttempt] = useState(0);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState<"approve" | "reject" | null>(null);
  const [actionError, setActionError] = useState("");
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void getLabelingSubmission(id, controller.signal).then(result => {
      if (!controller.signal.aborted) setDetail(result);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(errorText(reason, "낸 그림을 불러오지 못했어요."));
    });
    return () => controller.abort();
  }, [id, attempt]);
  useEffect(() => {
    const controller = new AbortController();
    let url = "";
    setImage({});
    void getLabelingSubmissionImage(id, controller.signal).then(blob => {
      if (controller.signal.aborted) return;
      url = URL.createObjectURL(blob);
      setImage({ src: url });
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setImage({ error: errorText(reason, "그림을 불러오지 못했어요.") });
    });
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [id, attempt]);

  // 그대로인 것을 뺀 바뀐 라벨에 그림과 표가 같이 쓰는 번호를 붙인다.
  const marked = useMemo(() => {
    let number = 0;
    return (detail?.diff ?? []).map(change => ({ ...change, number: change.kind === "same" ? 0 : ++number }));
  }, [detail]);

  async function act(kind: "approve" | "reject") {
    const text = reason.trim();
    if (!detail || busy || (kind === "reject" && !text)) return;
    setBusy(kind);
    setActionError("");
    try {
      const row = kind === "approve" ? await approveLabelingSubmission(id) : await rejectLabelingSubmission(id, text);
      if (mounted.current) setDetail({ ...detail, ...row });
      // 응답 전에 다른 줄로 옮겨 갔어도 목록과 안내는 바뀐다
      onReviewed(row);
    } catch (reason) {
      // 데이터셋에서 그림이 바뀐 제출(image_changed)은 서버의 안내를 그 자리에 보이고, 반려는 계속 할 수 있다
      if (reason instanceof ApiError && reason.status === 409 && (reason.detail as { code?: string } | undefined)?.code !== "image_changed") {
        onStale("이미 처리된 그림이에요. 목록을 새로 불러왔어요.");
        return;
      }
      const why = reason instanceof Error ? reason.message : "";
      const verb = kind === "approve" ? "승인" : "반려";
      if (mounted.current) setActionError(why || `${verb}하지 못했어요.`);
      onFailed(id, `${who(detail.user)} 님 그림을 ${verb}하지 못했어요.${why ? ` ${why}` : ""}`);
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  if (!detail) return <section className="card card-pad review-detail review-idle" aria-busy={!error}>
    {error ? <p role="alert">{error} <button className="btn btn-ghost btn-sm" type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></p>
      : <p role="status">낸 그림을 불러오는 중…</p>}
  </section>;

  const { width, height } = detail.image;
  const name = (classId: number) => detail.classes.find(row => row.class_id === classId)?.name ?? `클래스 ${classId}`;
  const changes = marked.filter(change => change.kind !== "same");
  const corners = changes.map(change => bounds(change.kind === "deleted" ? change.base! : change.submitted!));
  const totals = Object.fromEntries((Object.keys(KINDS) as ReviewChange["kind"][])
    .map(kind => [kind, marked.filter(change => change.kind === kind).length])) as Record<ReviewChange["kind"], number>;
  const classText = ({ kind, base, submitted }: ReviewChange) => kind === "added" ? name(submitted!.class_id)
    : kind === "deleted" ? name(base!.class_id)
      : base!.class_id !== submitted!.class_id ? `${name(base!.class_id)} → ${name(submitted!.class_id)}` : `${name(submitted!.class_id)} · 모양 바뀜`;
  const formula = detail.counted_objects
    ? `객체 ${count(detail.counted_objects)}개 × ${count(detail.prices.object)}크레딧`
    : `더 그릴 것 없음 ${count(detail.prices.empty)}크레딧`;
  const layers = (halo: boolean) => marked.map((change, index) => {
    const style = (kind: string) => halo ? "diff-halo" : `diff-${kind}`;
    return <g key={index}>
      {change.kind === "changed" && change.base ? <Shape box={change.base} width={width} height={height} className={style("before")} /> : null}
      {change.kind === "deleted" ? <Shape box={change.base!} width={width} height={height} className={style("deleted")} />
        : <Shape box={change.submitted!} width={width} height={height} className={style(change.kind)} />}
    </g>;
  });

  return <section className="card review-detail" aria-labelledby="review-title">
    <header className="review-detail-head">
      <WorkStatusTag status={detail.status} />
      <h2 id="review-title" title={detail.listing_title}>{detail.listing_title}</h2>
      <p>{[detail.user.name, detail.user.email, `${when.format(new Date(detail.submitted_at))} 제출`].filter(Boolean).join(" · ")}</p>
    </header>
    <figure className="review-figure">
      <div className="review-canvas" style={{ aspectRatio: `${width} / ${height}`, width: `min(100%, calc(62vh * ${width / height}))` }}>
        {image.src ? <img src={image.src} alt={`${detail.listing_title} — 낸 그림`}
          onLoad={() => setImage(current => ({ ...current, shown: true }))}
          onError={() => setImage({ error: "그림을 불러오지 못했어요." })} /> : null}
        {image.shown ? null : <p className="review-canvas-wait" role={image.error ? "alert" : "status"}>{image.error ?? "그림을 불러오는 중…"}
          {image.error ? <button className="btn btn-secondary btn-sm" type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button> : null}</p>}
        {/* 비교 층은 그림이 뜬 뒤에 그린다 — 불러오는 중 · 실패 안내와 「다시 시도」를 가리지 않게 */}
        {image.shown ? <>
          <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
            <g>{layers(true)}</g><g>{layers(false)}</g>
          </svg>
          {changes.map((change, index) => {
            const { x, y } = corners[index];
            // 앞 번호표와 거의 같은 자리면 그만큼 옆으로 비킨다
            const shift = corners.slice(0, index).filter(other => Math.abs(other.x - x) < .02 && Math.abs(other.y - y) < .03).length;
            return <span className={`diff-mark is-${change.kind}`} key={change.number} aria-hidden="true"
              style={{ left: `${Math.min(100, Math.max(0, x * 100))}%`, top: `${Math.min(100, Math.max(0, y * 100))}%`,
                ...(shift ? { "--mark-shift": shift } as CSSProperties : {}) }}>{change.number}</span>;
          })}
        </> : null}
      </div>
      <figcaption>
        <ul className="diff-legend" aria-label="그림 범례">
          {(["added", "changed", "deleted", "same"] as const).map(kind => <li key={kind}>
            <svg className="diff-swatch" viewBox="0 0 30 12" aria-hidden="true">
              {kind === "changed" ? <line className="diff-before" x1="1" y1="9" x2="29" y2="9" /> : null}
              <line className={`diff-${kind}`} x1="1" y1={kind === "changed" ? 3 : 6} x2="29" y2={kind === "changed" ? 3 : 6} />
            </svg>
            {KINDS[kind][0]} <strong>{count(totals[kind])}</strong>
          </li>)}
        </ul>
        <span className="diff-legend-note">굵은 실선 = 낸 라벨 · 점선 = 고치기 전 자리 · 긴 점선 = 지운 라벨 · 가는 선 = 그대로</span>
      </figcaption>
    </figure>

    <dl className="review-facts">
      <div><dt>센 객체</dt><dd>{count(detail.counted_objects)}<small>개</small></dd></div>
      <div className="is-credit"><dt>{detail.status === "approved" ? "준 크레딧" : "줄 크레딧"}</dt>
        <dd>{detail.status === "rejected" ? "—" : <>{count(detail.credits)}<small>크레딧</small></>}</dd></div>
      <div><dt>셈</dt><dd className="review-formula">{formula}</dd></div>
    </dl>

    {changes.length ? <table className="table review-changes">
      <caption className="sr-only">바뀐 라벨 {changes.length}개</caption>
      <thead><tr><th className="num">번호</th><th>바뀐 것</th><th>클래스</th><th>크레딧에</th></tr></thead>
      <tbody>{changes.map(change => <tr key={change.number}>
        <td className="num"><span className={`diff-mark is-${change.kind} is-inline`}>{change.number}</span></td>
        <td><span className={`tag ${KINDS[change.kind][1]}`}>{KINDS[change.kind][0]}</span></td>
        <td>{classText(change)}</td>
        <td>{change.counted ? <span className="review-counted"><Icon name="check" size={14} />셈</span>
          : change.kind === "deleted" ? "세지 않음" : "세지 않음 · 겹친 중복"}</td>
      </tr>)}</tbody>
    </table> : <p className="review-unchanged">원래 라벨에서 바뀐 것이 없어요 — 더 그릴 것이 없는 그림으로 냈어요.</p>}

    {detail.status === "pending" ? <div className="review-actions">
      <div className="field">
        <label htmlFor="review-reason">반려 이유</label>
        <textarea id="review-reason" className="input" rows={3} maxLength={500} value={reason} disabled={busy !== null}
          aria-describedby="review-reason-hint" onChange={event => setReason(event.currentTarget.value)} />
        <p className="hint" id="review-reason-hint">반려할 때만 적어요. 참여자에게 이 글이 그대로 보이고, 그림은 같은 사람에게 다시 24시간 돌아가요.</p>
      </div>
      <div className="review-buttons">
        <button className="btn btn-danger" type="button" disabled={busy !== null || !reason.trim()} onClick={() => void act("reject")}>
          {busy === "reject" ? "반려하는 중…" : "반려"}</button>
        <button className="btn btn-primary" type="button" disabled={busy !== null || !image.shown}
          aria-describedby={image.shown ? undefined : "review-approve-hint"} onClick={() => void act("approve")}>
          <Icon name="check" size={16} />{busy === "approve" ? "승인하는 중…" : `승인 · ${count(detail.credits)}크레딧`}</button>
      </div>
      {image.shown ? null : <p className="hint review-approve-hint" id="review-approve-hint">{image.error
        ? "그림이 뜨지 않아 승인할 수 없어요. 그림의 「다시 시도」로 다시 불러와 주세요. 반려는 할 수 있어요."
        : "그림이 뜬 뒤에 승인할 수 있어요."}</p>}
      {actionError ? <p className="error-text" role="alert">{actionError}</p> : null}
    </div> : <p className={`review-decided is-${detail.status}`}>
      {detail.status === "approved" ? "승인한 그림이에요" : "반려한 그림이에요"}
      {detail.reviewed_at ? ` · ${when.format(new Date(detail.reviewed_at))}` : ""}
      {detail.reject_reason ? <span>이유: {detail.reject_reason}</span> : null}
    </p>}
  </section>;
}

function CreditTable() {
  const [users, setUsers] = useState<CreditUser[] | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void getLabelingCreditUsers(controller.signal).then(result => {
      if (!controller.signal.aborted) setUsers([...result.users].sort((a, b) => b.credits - a.credits));
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(errorText(reason, "참여자 크레딧을 불러오지 못했어요."));
    });
    return () => controller.abort();
  }, [attempt]);

  return <section className="card review-credits" aria-labelledby="credit-title">
    <div className="sec review-card-head"><h2 id="credit-title">참여자 크레딧</h2>
      {users ? <span className="tag tag-accent">{count(users.length)}명</span> : null}</div>
    {error ? <div className="review-none" role="alert">{error}
      <button className="btn btn-ghost btn-sm" type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></div>
      : !users ? <p className="review-none" role="status">불러오는 중…</p>
        : !users.length ? <p className="review-none">아직 크레딧을 받은 참여자가 없어요.</p>
          : <table className="table work-table">
            <thead><tr><th>참여자</th><th className="num">쌓인 크레딧</th><th className="num">승인한 그림</th><th className="num">센 객체</th></tr></thead>
            <tbody>{users.map(user => <tr key={user.user_id}>
              <td data-label="참여자"><strong className="work-title">{who(user)}</strong>{user.name ? <span className="review-sub">{user.email}</span> : null}</td>
              <td data-label="쌓인 크레딧" className="num"><strong>{count(user.credits)}</strong></td>
              <td data-label="승인한 그림" className="num">{count(user.approved_images)}장</td>
              <td data-label="센 객체" className="num">{count(user.approved_objects)}개</td>
            </tr>)}</tbody>
          </table>}
  </section>;
}
