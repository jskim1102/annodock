import { useEffect, useRef } from "react";

import {
  BONES,
  BOX,
  DEMO_H,
  DEMO_W,
  JOINTS,
  KEYPOINT_ORDER,
  OUTLINE,
  demoFrame,
  demoStillSeconds,
  type DemoFrame,
  type DemoKind,
  type Point,
} from "../utils/labelTypeDemo";

const DEMOS: ReadonlyArray<{ kind: DemoKind; name: string; alt: string }> = [
  { kind: "bbox", name: "박스", alt: "사람을 박스로 감싸 라벨링하는 예시" },
  { kind: "polygon", name: "다각형", alt: "사람 윤곽을 따라 다각형으로 라벨링하는 예시" },
  { kind: "keypoint", name: "키포인트", alt: "사람 관절에 점을 찍어 라벨링하는 예시" },
];

// 캔버스 안 좌표(200×160)를 3배로 그려 큰 화면 · 고해상도에서도 선명하게 한다.
const SCALE = 3;
// 배경이 두 테마 모두 어두운 --color-stage 라 캔버스 안 색은 고정이다.
const ACCENT = "#33bfa6";
const SKIN = "#cfd2dc";
const SHIRT = "#8a90a2";
const PANTS = "#666c80";
const HAIR = "#3d4252";

function line(g: CanvasRenderingContext2D, points: readonly Point[]) {
  g.beginPath();
  points.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y)));
}

function limb(g: CanvasRenderingContext2D, points: readonly Point[], width: number, color: string) {
  g.strokeStyle = color;
  g.lineWidth = width;
  line(g, points);
  g.stroke();
}

function drawPerson(g: CanvasRenderingContext2D) {
  const j = JOINTS;
  g.lineCap = "round";
  g.lineJoin = "round";
  g.setLineDash([]);
  g.fillStyle = "rgba(255, 255, 255, .06)";
  g.beginPath();
  g.ellipse(100, 142, 36, 5, 0, 0, Math.PI * 2);
  g.fill();
  limb(g, [j.lHip, j.lKnee, j.lAnkle], 11, PANTS);
  limb(g, [j.rHip, j.rKnee, j.rAnkle], 11, PANTS);
  limb(g, [j.lShoulder, j.lElbow, j.lWrist], 9, SKIN);
  limb(g, [j.rShoulder, j.rElbow, j.rWrist], 9, SKIN);
  // 반소매
  limb(g, [j.lShoulder, [79, 65]], 10.5, SHIRT);
  limb(g, [j.rShoulder, [121, 65]], 10.5, SHIRT);
  limb(g, [[100, 42], [100, 50]], 8, SKIN);
  g.fillStyle = SHIRT;
  g.strokeStyle = SHIRT;
  g.lineWidth = 6;
  line(g, [[82, 50], [118, 50], [113, 95], [87, 95]]);
  g.closePath();
  g.fill();
  g.stroke();
  g.fillStyle = SKIN;
  g.beginPath();
  g.arc(j.nose[0], j.nose[1], 11, 0, Math.PI * 2);
  g.fill();
  g.fillStyle = HAIR;
  g.beginPath();
  g.arc(j.nose[0], j.nose[1], 11, Math.PI * 1.08, Math.PI * 1.92);
  g.fill();
}

function dot(g: CanvasRenderingContext2D, [x, y]: Point, radius: number) {
  g.fillStyle = "#ffffff";
  g.strokeStyle = ACCENT;
  g.lineWidth = 1.4;
  g.beginPath();
  g.arc(x, y, radius, 0, Math.PI * 2);
  g.fill();
  g.stroke();
}

function tag(g: CanvasRenderingContext2D, x: number, y: number, font: string) {
  g.font = font;
  const width = g.measureText("person").width + 8;
  g.fillStyle = ACCENT;
  g.fillRect(x, y, width, 13);
  g.fillStyle = "#06231f";
  g.textBaseline = "middle";
  g.fillText("person", x + 4, y + 7);
}

function drawBox(g: CanvasRenderingContext2D, frame: DemoFrame, font: string) {
  if (!frame.placed) return;
  const [x1, y1, x2, y2] = BOX;
  const [cx, cy] = frame.done ? [x2, y2] : frame.cursor;
  g.strokeStyle = ACCENT;
  g.lineWidth = 1.8;
  g.fillStyle = "rgba(51, 191, 166, .12)";
  g.setLineDash(frame.done ? [] : [5, 4]);
  g.fillRect(x1, y1, cx - x1, cy - y1);
  g.strokeRect(x1, y1, cx - x1, cy - y1);
  g.setLineDash([]);
  if (!frame.done) return;
  g.lineWidth = 1.2;
  for (const [hx, hy] of [[x1, y1], [x2, y1], [x1, y2], [x2, y2]]) {
    g.fillStyle = "#ffffff";
    g.fillRect(hx - 2.5, hy - 2.5, 5, 5);
    g.strokeRect(hx - 2.5, hy - 2.5, 5, 5);
  }
  tag(g, x1 - 0.9, y1 - 13, font);
}

function drawPolygon(g: CanvasRenderingContext2D, frame: DemoFrame, font: string) {
  const points = OUTLINE.slice(0, frame.placed);
  if (!points.length) return;
  const closed = frame.placed > OUTLINE.length;
  g.strokeStyle = ACCENT;
  g.lineWidth = 1.8;
  line(g, points);
  if (closed) {
    g.closePath();
    g.fillStyle = "rgba(51, 191, 166, .22)";
    g.fill();
  }
  g.stroke();
  if (!closed) {
    // 마지막 점에서 커서까지 따라오는 선
    g.setLineDash([4, 3]);
    line(g, [points[points.length - 1], frame.cursor]);
    g.stroke();
    g.setLineDash([]);
  }
  points.forEach((point) => dot(g, point, 2));
  if (frame.done) tag(g, 78, 4, font);
}

function drawKeypoints(g: CanvasRenderingContext2D, frame: DemoFrame) {
  const placed = new Set(KEYPOINT_ORDER.slice(0, frame.placed));
  g.strokeStyle = ACCENT;
  g.lineWidth = 2.2;
  for (const [a, b] of BONES) {
    if (!placed.has(a) || !placed.has(b)) continue;
    line(g, [JOINTS[a], JOINTS[b]]);
    g.stroke();
  }
  placed.forEach((name) => dot(g, JOINTS[name], 3));
}

function drawCursor(g: CanvasRenderingContext2D, [x, y]: Point, pulse: number) {
  if (pulse < 1) {
    g.strokeStyle = `rgba(255, 255, 255, ${0.8 * (1 - pulse)})`;
    g.lineWidth = 1.2;
    g.beginPath();
    g.arc(x, y, 3 + 6 * pulse, 0, Math.PI * 2);
    g.stroke();
  }
  g.fillStyle = "#ffffff";
  g.strokeStyle = "#111318";
  g.lineWidth = 1;
  line(g, [[x, y], [x, y + 15], [x + 4, y + 11.6], [x + 6.6, y + 17.4], [x + 9, y + 16.4], [x + 6.3, y + 10.7], [x + 11, y + 10.7]]);
  g.closePath();
  g.fill();
  g.stroke();
}

function drawDemo(g: CanvasRenderingContext2D, kind: DemoKind, seconds: number, font: string) {
  const frame = demoFrame(kind, seconds);
  g.setTransform(SCALE, 0, 0, SCALE, 0, 0);
  g.clearRect(0, 0, DEMO_W, DEMO_H);
  drawPerson(g);
  g.globalAlpha = frame.alpha;
  if (kind === "bbox") drawBox(g, frame, font);
  else if (kind === "polygon") drawPolygon(g, frame, font);
  else drawKeypoints(g, frame);
  drawCursor(g, frame.cursor, frame.pulse);
  g.globalAlpha = 1;
}

// 라벨 유형을 고를 때 참고하는 예시 세 칸 — 보기만 한다 (2026-12-04 사용자).
export function LabelTypeDemos() {
  const canvases = useRef<Array<HTMLCanvasElement | null>>([]);

  useEffect(() => {
    const still = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const font = `600 9.5px ${getComputedStyle(document.body).fontFamily}`;
    let raf = 0;
    let opened = 0;
    const paint = (now: number) => {
      opened ||= now;
      DEMOS.forEach(({ kind }, i) => {
        const g = canvases.current[i]?.getContext("2d");
        if (g) drawDemo(g, kind, still ? demoStillSeconds(kind) : (now - opened) / 1000, font);
      });
      if (!still) raf = requestAnimationFrame(paint);
    };
    raf = requestAnimationFrame(paint);
    return () => cancelAnimationFrame(raf);
  }, []);

  return (
    <div className="label-demos">
      {DEMOS.map(({ kind, name, alt }, i) => (
        <figure className="label-demo" key={kind}>
          <canvas
            ref={(node) => {
              canvases.current[i] = node;
            }}
            width={DEMO_W * SCALE}
            height={DEMO_H * SCALE}
            role="img"
            aria-label={alt}
          />
          <figcaption>{name}</figcaption>
        </figure>
      ))}
    </div>
  );
}
