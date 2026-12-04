// 새 프로젝트 창의 라벨 유형 예시 애니메이션 — 그림 좌표와 시간표. 그리기는 components/LabelTypeDemos.tsx.

export type DemoKind = "bbox" | "polygon" | "keypoint";
export type Point = readonly [number, number];

export const DEMO_W = 200;
export const DEMO_H = 160;

const mirror = ([x, y]: Point): Point => [DEMO_W - x, y];

// l · r 은 보는 쪽 기준 왼쪽 · 오른쪽이다.
export const JOINTS = {
  nose: [100, 33],
  lShoulder: [84, 54],
  lElbow: [75, 74],
  lWrist: [69, 93],
  rShoulder: [116, 54],
  rElbow: [125, 74],
  rWrist: [131, 93],
  lHip: [91, 92],
  lKnee: [89, 114],
  lAnkle: [88, 135],
  rHip: [109, 92],
  rKnee: [111, 114],
  rAnkle: [112, 135],
} as const satisfies Record<string, Point>;

export type JointName = keyof typeof JOINTS;

// 찍는 순서 — 머리, 왼팔, 오른팔, 왼다리, 오른다리.
export const KEYPOINT_ORDER: readonly JointName[] = [
  "nose",
  "lShoulder", "lElbow", "lWrist",
  "rShoulder", "rElbow", "rWrist",
  "lHip", "lKnee", "lAnkle",
  "rHip", "rKnee", "rAnkle",
];

export const BONES: ReadonlyArray<readonly [JointName, JointName]> = [
  ["nose", "lShoulder"], ["nose", "rShoulder"], ["lShoulder", "rShoulder"],
  ["lShoulder", "lElbow"], ["lElbow", "lWrist"],
  ["rShoulder", "rElbow"], ["rElbow", "rWrist"],
  ["lShoulder", "lHip"], ["rShoulder", "rHip"], ["lHip", "rHip"],
  ["lHip", "lKnee"], ["lKnee", "lAnkle"],
  ["rHip", "rKnee"], ["rKnee", "rAnkle"],
];

// 사람 윤곽의 오른쪽 절반 — 머리 위에서 가랑이 앞까지. 왼쪽은 뒤집어 만든다.
const OUTLINE_RIGHT: readonly Point[] = [
  [107, 20], [114, 31], [107, 45], [121, 48], [132, 72], [138, 96], [127, 100], [120, 77], [118, 96], [120, 142], [105, 142],
];
const CROTCH: Point = [100, 102];

export const OUTLINE: readonly Point[] = [...OUTLINE_RIGHT, CROTCH, ...OUTLINE_RIGHT.map(mirror).reverse()];

// 커서 화살표가 아래로 17.4 나온다 — 박스 아래를 캔버스 끝에서 그만큼 띄운다.
export const BOX = [61, 20, 139, 142] as const;

const START: Point = [160, 124];
const STEP: Record<DemoKind, number> = { bbox: 1.4, polygon: 0.19, keypoint: 0.26 };
const APPROACH = 0.7;
const HOLD = 1.6;
const FADE = 0.4;
const GAP = 0.3;
// 한 걸음 안에서 커서가 닿는 때. 닿으면 점이 찍히고 남은 동안 잠깐 멈춘다. 박스는 끄는 내내 움직인다.
const ARRIVE = 0.72;

const smooth = (u: number) => u * u * (3 - 2 * u);
const lerp = (a: Point, b: Point, u: number): Point => [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];

// 커서가 차례로 가는 곳. 다각형은 첫 점으로 돌아와 닫는다.
export function demoTargets(kind: DemoKind): readonly Point[] {
  if (kind === "bbox") return [[BOX[0], BOX[1]], [BOX[2], BOX[3]]];
  if (kind === "polygon") return [...OUTLINE, OUTLINE[0]];
  return KEYPOINT_ORDER.map((name) => JOINTS[name]);
}

const drawSeconds = (kind: DemoKind) => APPROACH + (demoTargets(kind).length - 1) * STEP[kind];

export const demoCycleSeconds = (kind: DemoKind) => drawSeconds(kind) + HOLD + FADE + GAP;

// 다 그려진 장면의 시각 — 움직임 줄이기 설정일 때 이 한 장만 보여 준다.
export const demoStillSeconds = (kind: DemoKind) => drawSeconds(kind) + HOLD / 2;

export interface DemoFrame {
  cursor: Point;
  // 지금까지 닿은 곳의 수. 박스는 1 = 끄는 중.
  placed: number;
  // 방금 찍은 점의 퍼지는 고리 0~1. 1 = 없음.
  pulse: number;
  done: boolean;
  alpha: number;
}

export function demoFrame(kind: DemoKind, seconds: number): DemoFrame {
  const targets = demoTargets(kind);
  const step = STEP[kind];
  const arrive = kind === "bbox" ? 1 : ARRIVE;
  const draw = drawSeconds(kind);
  const cycle = demoCycleSeconds(kind);
  const t = ((seconds % cycle) + cycle) % cycle;

  if (t >= draw) {
    const alpha = Math.min(1, Math.max(0, (draw + HOLD + FADE - t) / FADE));
    return { cursor: targets[targets.length - 1], placed: targets.length, pulse: 1, done: true, alpha };
  }
  if (t < APPROACH) {
    return { cursor: lerp(START, targets[0], smooth(t / APPROACH)), placed: 0, pulse: 1, done: false, alpha: Math.min(1, t / 0.25) };
  }
  const index = Math.min(targets.length - 2, Math.floor((t - APPROACH) / step));
  const frac = (t - APPROACH) / step - index;
  const arrived = frac >= arrive;
  return {
    cursor: lerp(targets[index], targets[index + 1], smooth(Math.min(1, frac / arrive))),
    placed: index + 1 + (arrived ? 1 : 0),
    pulse: arrived ? (frac - arrive) / (1 - arrive) : 1,
    done: false,
    alpha: 1,
  };
}
