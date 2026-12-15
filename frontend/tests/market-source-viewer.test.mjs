import assert from "node:assert/strict";
import test from "node:test";
import { harness } from "./helpers/page-harness.mjs";

test("NAS navigation displays only complete photo and label pairs and releases skipped images", async t => {
  const releases = [];
  const media = src => ({ image: { src }, release() { releases.push(src); } });
  const labels = index => ({ width: 100, height: 80, path: String(index), shapes: [], state: "unlabeled" });
  let finishLabels, finishImage;
  const view = await harness(t, "MarketSourceViewer", "owner", { path: "sample" }, {
    getSourcePreview: { snapshot: "folder", total: 3 },
    getSourcePreviewImage: (_path, _key, index) => index === 1
      ? new Promise(resolve => { finishLabels = resolve; }) : labels(index),
    prepareAuthenticatedImage: src => src === "folder/2/image"
      ? new Promise(resolve => { finishImage = () => resolve(media(src)); }) : media(src),
  });
  const visible = () => {
    const { decodedImage, imageAlt } = view.find(node => node.type === "BboxCanvas").props;
    return [decodedImage.src, imageAlt];
  };
  const select = index => view.find(node => node.type === "ThumbStrip").props.onSelect(index);
  select(1);
  await view.flush();
  assert.deepEqual(visible(), ["folder/0/image", "0"]);
  select(2);
  await view.flush();
  finishLabels(labels(1));
  await view.flush();
  assert.deepEqual(visible(), ["folder/0/image", "0"]);
  assert.deepEqual(releases, ["folder/1/image"]);
  finishImage();
  await view.flush();
  assert.deepEqual(visible(), ["folder/2/image", "2"]);
  view.unmount();
  assert.deepEqual(releases, ["folder/1/image", "folder/0/image", "folder/2/image"]);
});
