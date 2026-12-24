import { useEffect, useState } from "react";

import { getMyLabelingWork, type MyWork } from "../api/labelingWork";
import { AppShell } from "../components/AppShell";
import { Icon, type IconName } from "../components/Icon";
import { WorkStatusTag } from "../components/WorkStatusTag";
import { appHref, followAppLink } from "../navigation";

const count = (value: number) => value.toLocaleString("ko-KR");
const when = new Intl.DateTimeFormat("ko-KR", { month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

function hoursLeft(expiresAt: string, now: number) {
  const ms = Date.parse(expiresAt) - now;
  if (ms <= 0) return "제출 시간이 지났어요";
  // 내림, 24시간까지 — 받은 직후에도 24시간을 넘겨 보이지 않는다 (이 PC 시계가 서버보다 조금 늦어도)
  const minutes = Math.min(Math.floor(ms / 60_000), 24 * 60);
  return minutes >= 60 ? `${Math.floor(minutes / 60)}시간 ${minutes % 60}분 남음` : `${minutes}분 남음`;
}

/** 라벨링 스튜디오에 참여한 사람의 크레딧 · 진행 중인 그림 · 낸 그림. 남의 정보는 없다. */
export function MyWorkPage() {
  const [work, setWork] = useState<MyWork | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const [now] = useState(() => Date.now());

  useEffect(() => {
    const controller = new AbortController();
    setError("");
    void getMyLabelingWork(controller.signal).then(result => {
      if (!controller.signal.aborted) setWork(result);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : "내 작업을 불러오지 못했어요.");
    });
    return () => controller.abort();
  }, [attempt]);

  const tiles: [IconName, string, string, string?][] = work ? [
    ["layers", "쌓인 크레딧", count(work.credits), "크레딧"],
    ["clock", "검수 중", count(work.counts.pending), "장"],
    ["check-circle", "승인", count(work.counts.approved), "장"],
    ["x", "반려", count(work.counts.rejected), "장"],
  ] : [];

  return (
    <AppShell active="labeling-work" mainClassName="mywork-page fluid-shell">
      <header className="page-head">
        <div>
          <p className="kicker" aria-hidden="true">Labeling work</p>
          <h1>내 작업</h1>
          <p className="page-head-sub">라벨링 스튜디오에서 그린 그림과 쌓인 크레딧이에요. 관리자가 승인한 그림만 크레딧이 쌓여요.</p>
        </div>
        <div className="page-head-actions">
          <a className="btn btn-secondary" href={appHref("/labeling-market")} onClick={followAppLink}>
            라벨링 스튜디오<Icon name="arrow-up-right" size={16} />
          </a>
        </div>
      </header>
      {error ? <div className="banner-danger mywork-error" role="alert">{error}
        <button className="btn btn-ghost btn-sm" type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></div> : null}
      {!work && !error ? <p role="status">내 작업을 불러오는 중…</p> : null}
      {work ? <>
        <section className="tiles mywork-tiles" aria-label="내 작업 요약">
          {tiles.map(([icon, label, value, unit], index) => <div className={`card tile${index ? "" : " mywork-credits"}`} key={label}>
            <span className={`icon-tile${icon === "x" ? " is-danger" : ""}`}><Icon name={icon} size={24} /></span>
            <div className="tile-text"><span className="tile-label">{label}</span>
              <strong className="tile-value">{value}<small>{unit}</small></strong></div>
          </div>)}
        </section>

        <section className="card card-pad mywork-section" aria-labelledby="mywork-active-title">
          <div className="sec"><span className="sec-num">01</span><h2 id="mywork-active-title">진행 중인 그림</h2>
            <span className="tag tag-accent">{count(work.active.length)}장</span></div>
          {work.active.length ? <ul className="mywork-active">{work.active.map(item => <li key={item.task_id}>
            <div className="mywork-active-text">
              <strong>{item.listing_title}</strong>
              <span>{hoursLeft(item.expires_at, now)} · {when.format(new Date(item.expires_at))}까지 제출</span>
              {item.reject_reason ? <p className="mywork-reason"><span className="tag tag-danger">반려됨</span>{item.reject_reason}</p> : null}
            </div>
            <a className="btn btn-primary" href={appHref(`/labeling-work/${item.listing_id}?task=${item.task_id}`)} onClick={followAppLink}
              aria-label={`${item.listing_title} 이어 하기`}>이어 하기<Icon name="arrow-right" size={16} /></a>
          </li>)}</ul> : <p className="mywork-none">진행 중인 그림이 없어요. 라벨링 스튜디오에서 항목을 골라 시작해 보세요.</p>}
        </section>

        <section className="card mywork-section mywork-submissions" aria-labelledby="mywork-sent-title">
          <div className="sec mywork-card-head"><span className="sec-num">02</span><h2 id="mywork-sent-title">낸 그림</h2>
            <span className="mywork-hint">최근 것부터 · 크레딧은 승인되면 쌓여요</span></div>
          {work.submissions.length ? <table className="table work-table">
            <thead><tr><th>항목</th><th>낸 때</th><th>상태</th><th className="num">센 객체</th><th className="num">크레딧</th><th>반려 이유</th></tr></thead>
            <tbody>{work.submissions.map(row => <tr key={row.submission_id}>
              <td data-label="항목"><strong className="work-title">{row.listing_title}</strong></td>
              <td data-label="낸 때">{when.format(new Date(row.submitted_at))}</td>
              <td data-label="상태"><WorkStatusTag status={row.status} /></td>
              <td data-label="센 객체" className="num">{row.counted_objects ? `${count(row.counted_objects)}개` : "더 그릴 것 없음"}</td>
              <td data-label="크레딧" className="num">{row.status === "rejected" ? "—"
                : row.status === "pending" ? <span className="work-expected">{count(row.credits)} 예정</span> : count(row.credits)}</td>
              <td data-label="반려 이유" className="work-reason-cell">{row.reject_reason ?? "—"}</td>
            </tr>)}</tbody>
          </table> : <p className="mywork-none">아직 낸 그림이 없어요.</p>}
        </section>
      </> : null}
    </AppShell>
  );
}
