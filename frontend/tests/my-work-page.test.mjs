import assert from "node:assert/strict";
import test from "node:test";
import { harness, textOf } from "./helpers/page-harness.mjs";

const HOUR = 3_600_000;
const work = () => ({
  credits: 1240,
  counts: { pending: 3, approved: 12, rejected: 1 },
  active: [
    { task_id: 9, listing_id: 3, listing_title: "사무실 사람", expires_at: new Date(Date.now() + 2 * HOUR + 30_000).toISOString(), reject_reason: null },
    { task_id: 14, listing_id: 5, listing_title: "공사장 안전모", expires_at: new Date(Date.now() + 20 * 60_000 + 30_000).toISOString(),
      reject_reason: "안전모를 쓴 사람도 그려 주세요" },
  ],
  submissions: [
    { submission_id: 31, listing_title: "사무실 사람", status: "pending", counted_objects: 2, credits: 20,
      reject_reason: null, submitted_at: "2026-12-23T03:10:00Z", reviewed_at: null },
    { submission_id: 30, listing_title: "공사장 안전모", status: "rejected", counted_objects: 1, credits: 10,
      reject_reason: "안전모를 쓴 사람도 그려 주세요", submitted_at: "2026-12-22T08:00:00Z", reviewed_at: "2026-12-22T09:00:00Z" },
    { submission_id: 29, listing_title: "사무실 사람", status: "approved", counted_objects: 0, credits: 2,
      reject_reason: null, submitted_at: "2026-12-21T08:00:00Z", reviewed_at: "2026-12-21T09:00:00Z" },
  ],
});

function within(node, predicate) {
  if (Array.isArray(node)) return node.flatMap(child => within(child, predicate));
  if (!node || typeof node !== "object") return [];
  return [...(predicate(node) ? [node] : []), ...within(node.props?.children, predicate)];
}

test("my work shows credits, counts, pictures in progress and every submission with its status, objects and credits", async t => {
  const view = await harness(t, "MyWorkPage", "viewer", {}, { getMyLabelingWork: work() });
  const shell = view.render();
  assert.equal(shell.type, "AppShell");
  assert.equal(shell.props.active, "labeling-work");
  const tiles = within(shell, node => node.props?.className?.includes?.("tile") && node.props.className.startsWith("card"))
    .map(textOf);
  assert.deepEqual(tiles, ["쌓인 크레딧1,240크레딧", "검수 중3장", "승인12장", "반려1장"]);

  const resume = within(shell, node => node.type === "a" && textOf(node) === "이어 하기");
  assert.deepEqual(resume.map(link => link.props.href), ["/labeling-work/3?task=9", "/labeling-work/5?task=14"]);
  assert.deepEqual(resume.map(link => link.props["aria-label"]), ["사무실 사람 이어 하기", "공사장 안전모 이어 하기"]);
  assert.match(view.text(), /2시간 0분 남음/);
  assert.match(view.text(), /20분 남음/);
  assert.match(view.text(), /반려됨안전모를 쓴 사람도 그려 주세요/);

  const rows = within(shell, node => node.type === "tr").slice(1);
  const cells = rows.map(row => within(row, node => node.type === "td"));
  assert.deepEqual(cells.map(row => row[2].props.children.props.status), ["pending", "rejected", "approved"]);
  assert.deepEqual(cells.map(row => [textOf(row[3]), textOf(row[4]), textOf(row[5])]), [
    ["2개", "20 예정", "—"],
    ["1개", "—", "안전모를 쓴 사람도 그려 주세요"],
    ["더 그릴 것 없음", "2", "—"],
  ]);
  // 휴대폰 폭에서 칸 이름표가 된다
  assert.deepEqual(cells[0].map(cell => cell.props["data-label"]), ["항목", "낸 때", "상태", "센 객체", "크레딧", "반려 이유"]);
});

test("empty lists say what to do next, and a failed load can be retried", async t => {
  let fail = true;
  const view = await harness(t, "MyWorkPage", "viewer", {}, {
    getMyLabelingWork: () => {
      if (fail) throw new Error("내 작업을 불러오지 못했어요.");
      return { credits: 0, counts: { pending: 0, approved: 0, rejected: 0 }, active: [], submissions: [] };
    },
  });
  assert.match(view.text(), /내 작업을 불러오지 못했어요\./);
  fail = false;
  view.button("다시 시도").props.onClick();
  await view.flush();
  assert.match(view.text(), /진행 중인 그림이 없어요\. 라벨링 스튜디오에서 항목을 골라 시작해 보세요\./);
  assert.match(view.text(), /아직 낸 그림이 없어요\./);
  assert.equal(view.find(node => node.type === "table"), undefined);
  assert.equal(view.find(node => node.type === "a" && textOf(node) === "라벨링 스튜디오").props.href, "/labeling-market");
});

test("pictures in progress round the time left down and never show more than 24 hours", async t => {
  const base = work();
  const active = [24 * HOUR + 30_000, 24 * HOUR + 5 * 60_000, 24 * HOUR - 30_000].map((offset, index) =>
    ({ ...base.active[0], task_id: 90 + index, expires_at: new Date(Date.now() + offset).toISOString() }));
  const view = await harness(t, "MyWorkPage", "viewer", {}, { getMyLabelingWork: { ...base, active } });
  const left = within(view.render(), node => node.type === "span" && /남음/.test(textOf(node)))
    .map(node => textOf(node).split(" · ")[0]);
  assert.deepEqual(left, ["24시간 0분 남음", "24시간 0분 남음", "23시간 59분 남음"]);
});

// 4차 api.md 「반려되어 돌아온 그림」: 같은 항목에서 그리던 그림과 반려되어 돌아온 그림이 같이 나오고, 둘 다 이어 하기로 열린다
test("a picture being drawn and one sent back on the same listing both reopen with 이어 하기", async t => {
  const base = work();
  const active = [
    { ...base.active[0], task_id: 9, reject_reason: null },
    { ...base.active[0], task_id: 7, reject_reason: "사람 두 명이 빠졌어요" },
  ];
  const view = await harness(t, "MyWorkPage", "viewer", {}, { getMyLabelingWork: { ...base, active } });
  const items = within(view.render(), node => node.type === "li");
  assert.equal(items.length, 2);
  assert.deepEqual(items.map(item => within(item, node => node.type === "a")[0].props.href),
    ["/labeling-work/3?task=9", "/labeling-work/3?task=7"]);
  assert.deepEqual(items.map(item => /반려됨사람 두 명이 빠졌어요/.test(textOf(item))), [false, true]);
  assert.match(view.text(), /진행 중인 그림2장/);
});
