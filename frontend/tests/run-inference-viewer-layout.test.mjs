import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { harness } from "./helpers/page-harness.mjs";

const runDetailPage = await readFile(
  new URL("../src/pages/RunDetailPage.tsx", import.meta.url),
  "utf8",
);
const appCss = await readFile(
  new URL("../src/styles/app.css", import.meta.url),
  "utf8",
);

test("best.pt inference uses one large viewer beside the scrubber and thumbnail grid", () => {
  const sectionStart = runDetailPage.indexOf('className="card card-pad inference-section"');
  const sectionMarkup = runDetailPage.slice(sectionStart);

  assert.match(runDetailPage, /const INFERENCE_PAGE_SIZE = 16/);
  assert.match(sectionMarkup, /className="inference-viewer"/);
  assert.match(sectionMarkup, /className="inference-stage"/);
  assert.match(sectionMarkup, /className="inference-image-viewport"/);
  assert.match(sectionMarkup, /className="inference-timeline"/);
  assert.match(sectionMarkup, /className="thumb-scrub inference-scrub"\s+type="range"/);
  assert.doesNotMatch(sectionMarkup, /<h3>추론 이미지<\/h3>|role="progressbar"/);
  assert.match(sectionMarkup, /className="inference-thumb-strip"/);
  assert.ok(
    sectionMarkup.indexOf('className="inference-stage"')
      < sectionMarkup.indexOf('className="inference-timeline"'),
  );
  assert.match(sectionMarkup, /requestFullscreen\(\)/);
});

test("the inference viewer keeps image navigation and usable zoom controls", () => {
  assert.match(runDetailPage, /const \[inferenceZoom, setInferenceZoom\] = useState\(100\)/);
  assert.match(runDetailPage, /aria-label="축소"/);
  assert.match(runDetailPage, /aria-label="확대"/);
  assert.match(runDetailPage, /aria-label="화면 초기화"/);
  assert.match(runDetailPage, /aria-label="이전 이미지"/);
  assert.match(runDetailPage, /aria-label="다음 이미지"/);
  assert.match(runDetailPage, /aria-current=\{selectedImage === index \? "true" : undefined\}/);
});

test("the slider previews a drag and fetches just the destination page on release", async t => {
  const view = await harness(t, "RunDetailPage", "owner", { runId: 51 }, {
    getRunStatus: { id: 51, state: "done", artifacts_deleted_at: null, weights: "yolo26s.pt", epoch: 5, epochs: 5 },
    getRunMetrics: [], getRunLog: "", runInferenceThumbUrl: (_, id) => `/thumb/${id}`,
    getRunInferenceImages: (_, offset, limit) => ({
      split: "test", total: 185,
      items: Array.from({ length: Math.min(limit, 185 - offset) }, (_, i) => ({
        id: (offset + i + 1) * 3, filename: `frame-${offset + i + 1}.jpg`,
      })),
    }),
  });
  const pages = () => view.context.calls.filter(([name]) => name === "getRunInferenceImages").map(call => call[2]);
  const slider = () => view.find(node => node.props.type === "range").props;
  const control = label => view.find(node => node.props["aria-label"] === label).props;
  const move = valueAsNumber => slider().onChange({ currentTarget: { valueAsNumber } });
  assert.equal(slider().max, 185);
  move(90);
  move(185);
  assert.match(view.text(), /185 \/ 185/);
  assert.deepEqual(pages(), [0]);
  slider().onPointerUp();
  await view.flush();
  assert.deepEqual(pages(), [0, 176]);
  assert.equal(control("frame-185.jpg 추론")["aria-current"], "true");
  assert.equal(control("다음 이미지").disabled, true);
  move(1);
  slider().onPointerCancel();
  assert.equal(slider().value, 185);
  move(17);
  slider().onKeyUp();
  await view.flush();
  assert.equal(control("frame-17.jpg 추론")["aria-current"], "true");
  control("이전 이미지").onClick();
  await view.flush();
  assert.equal(control("frame-16.jpg 추론")["aria-current"], "true");
  assert.deepEqual(pages(), [0, 176, 16, 0]);
});

test("the inference stage and thumbnails match the two-column viewer layout", () => {
  const viewerRule = appCss.match(/\.inference-viewer\s*\{([^}]*)\}/)?.[1] ?? "";
  const stageRule = appCss.match(/\.inference-stage\s*\{([^}]*)\}/)?.[1] ?? "";
  const viewportRule = appCss.match(/\.inference-image-viewport\s*\{([^}]*)\}/)?.[1] ?? "";
  const timelineRule = appCss.match(/\.inference-timeline\s*\{([^}]*)\}/)?.[1] ?? "";
  const stripRule = appCss.match(/\.inference-thumb-strip\s*\{([^}]*)\}/)?.[1] ?? "";
  const thumbRule = appCss.match(/\.inference-thumb\s*\{([^}]*)\}/)?.[1] ?? "";

  assert.match(viewerRule, /display:\s*grid/);
  assert.match(viewerRule, /grid-template-columns:\s*minmax\(0, 1\.55fr\) minmax\(0, 1fr\)/);
  assert.match(stageRule, /aspect-ratio:\s*16\/9/);
  assert.match(stageRule, /background:\s*var\(--color-stage\)/);
  assert.match(viewportRule, /overflow:\s*auto/);
  assert.match(timelineRule, /flex-direction:\s*column/);
  assert.match(stripRule, /grid-template-columns:\s*repeat\(2,/);
  assert.match(stripRule, /overflow-y:\s*auto/);
  assert.match(appCss, /\.inference-thumb\.is-selected\s*\{[^}]*outline:/);
  assert.doesNotMatch(thumbRule, /opacity:|filter:/);
});

test("inference thumbnails come from the run, not from the dataset that may be deleted", () => {
  assert.match(runDetailPage, /<AuthenticatedImage resourcePath=\{runInferenceThumbUrl\(runId, item\.id\)\} alt="" \/>/);
  assert.doesNotMatch(runDetailPage, /imageResourceUrl|item\.image_id/);
});
