import type { SubmissionStatus } from "../api/labelingWork";

const labels: Record<SubmissionStatus, string> = { pending: "검수 중", approved: "승인", rejected: "반려" };
const tones: Record<SubmissionStatus, string> = { pending: "tag-info", approved: "tag-ok", rejected: "tag-danger" };

/** 라벨링 제출의 상태 — 내 작업 · 검수 화면이 같이 쓴다. 색과 함께 늘 글자로 말한다. */
export function WorkStatusTag({ status }: { status: SubmissionStatus }) {
  return <span className={`tag ${tones[status]}`}><span className="dot" />{labels[status]}</span>;
}
