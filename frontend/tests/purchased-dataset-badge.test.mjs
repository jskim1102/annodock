import assert from "node:assert/strict";
import test from "node:test";
import { dataset, harness, project, textOf } from "./helpers/page-harness.mjs";

// A dataset bought from the market is told apart from the ones its owner uploaded or merged.
test("only a dataset copied from the market carries the Market badge beside its name", async t => {
  const uploaded = { ...dataset, id: 1, name: "직접 올린 것", is_merged: false, is_purchased: false };
  const bought = { ...uploaded, id: 2, name: "마켓에서 산 것", is_purchased: true };
  const merged = { ...uploaded, id: 3, name: "합친 것", is_merged: true, merge_purpose: "merge" };
  const view = await harness(t, "ProjectsPage", "owner", {}, {
    getProjects: { items: [{ ...project, label_type: "bbox", datasets: [uploaded, bought, merged] }] },
  });
  view.find(node => node.props["aria-label"] === `${project.name} 펼치기`).props.onClick();
  const title = name => textOf(view.find(node => node.props.className === "dataset-name" && textOf(node).startsWith(name)).props.children[0]);
  assert.deepEqual([uploaded, bought, merged].map(row => title(row.name)), ["직접 올린 것", "마켓에서 산 것Market", "합친 것병합"]);
});
