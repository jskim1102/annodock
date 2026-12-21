import assert from "node:assert/strict";
import test from "node:test";
import { dataset, harness, project, textOf } from "./helpers/page-harness.mjs";

// deep-i v3: the summary tiles are tabs; a tile shows only the projects it counts.
test("pressing a summary tile shows only the projects it counts", async t => {
  const ready = { ...dataset, is_merged: false };
  const items = [
    { ...project, id: 1, name: "진행 프로젝트", datasets: [{ ...ready, id: 11, project_id: 1, status: "processing" }] },
    { ...project, id: 2, name: "완료 프로젝트", datasets: [{ ...ready, id: 12, project_id: 2 }] },
    { ...project, id: 3, name: "보관 프로젝트", archived: true, datasets: [{ ...ready, id: 13, project_id: 3 }] },
  ];
  const view = await harness(t, "ProjectsPage", "owner", {}, { getProjects: { items } });
  const tile = label => view.find(node => node.type === "button" && node.props["aria-pressed"] !== undefined
    && textOf(node).startsWith(label));
  const shown = () => items.filter(({ id }) => view.find(node => node.type === "article"
    && node.props["aria-labelledby"] === `project-title-${id}`)).map(({ name }) => name);

  assert.equal(tile("전체").props["aria-pressed"], true);
  assert.deepEqual(shown(), ["진행 프로젝트", "완료 프로젝트", "보관 프로젝트"]);
  assert.deepEqual(["진행 중", "완료", "보관함"].map(label => textOf(tile(label))), ["진행 중1", "완료1", "보관함1"]);

  tile("진행 중").props.onClick();
  assert.equal(tile("진행 중").props["aria-pressed"], true);
  assert.equal(tile("전체").props["aria-pressed"], false);
  assert.deepEqual(shown(), ["진행 프로젝트"]);
  tile("완료").props.onClick();
  assert.deepEqual(shown(), ["완료 프로젝트"]);
  tile("보관함").props.onClick();
  assert.deepEqual(shown(), ["보관 프로젝트"]);
  tile("전체").props.onClick();
  assert.equal(shown().length, 3);
});
