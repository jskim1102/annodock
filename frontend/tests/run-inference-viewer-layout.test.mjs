import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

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
  assert.match(sectionMarkup, /className="inference-scrub"/);
  assert.match(sectionMarkup, /role="progressbar"/);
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
  assert.match(runDetailPage, /navigateInferenceImage\(-1\)/);
  assert.match(runDetailPage, /navigateInferenceImage\(1\)/);
  assert.match(runDetailPage, /aria-current=\{selectedImage === index \? "true" : undefined\}/);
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
