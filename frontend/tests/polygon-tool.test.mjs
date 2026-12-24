import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { harness, textOf } from "./helpers/canvas-harness.mjs";

const triangle = { id: 1, classId: 0, x: 10, y: 20, width: 70, height: 60, points: [10, 20, 80, 20, 40, 80] };
const polygonHarness = (t, options = {}) => harness(t, { labelType: "polygon", boxes: [], ...options });
function point(h, x, y) {
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: x, clientY: y });
  h.pointer(h.stage(), "Up", { clientX: x, clientY: y });
}
function draw(h) { h.click(h.labeled("다각형 생성")); point(h, 10, 20); point(h, 80, 20); point(h, 40, 80); }
const shape = (h) => h.labeled("person 다각형");
const vertex = (h, index) => h.labeled(`꼭짓점 ${index + 1}`);

const moduleUrl = source => `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`;
const elements = node => !node || typeof node !== "object" ? [] : [node, ...[node.props?.children].flat(Infinity).flatMap(elements)];

test("new-project dialog defaults to bbox and submits the selected polygon type", async (t) => {
  const slots = []; let cursor = 0;
  const key = `__polygonDialog${Math.random().toString(16).slice(2)}`;
  globalThis[key] = {
    useState(initial) { const index = cursor++; if (!(index in slots)) slots[index] = initial;
      return [slots[index], value => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }]; },
    useRef(value) { const index = cursor++; return slots[index] ??= { current: value }; },
    useEffect() {},
  };
  t.after(() => delete globalThis[key]);
  const dependency = moduleUrl(`export const {useState,useRef,useEffect}=globalThis[${JSON.stringify(key)}];
    export const jsx=(type,props)=>({type,props}),jsxs=jsx,Fragment="fragment";
    export const Icon=()=>null,ClassColorPicker=()=>null,SelectMenu=()=>null,LabelTypeDemos=()=>null,LabelTypeDemo=()=>null;
    export const CLASS_COLOR_PRESETS=[{value:"#EF4444"}];`);
  const source = await readFile(new URL("../src/components/NewProjectDialog.tsx", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, jsx: ts.JsxEmit.ReactJSX } }).outputText
    .replace(/from "[^"]+"/g, `from "${dependency}"`);
  const { NewProjectDialog } = await import(moduleUrl(compiled));
  const created = [];
  const render = () => { cursor = 0; return elements(NewProjectDialog({ projects: [], onClose() {}, onCreate: async value => { created.push(value); } })); };
  const find = predicate => render().find(predicate);
  find(node => node.props.id === "project-name").props.onChange({ target: { value: "shapes" } });
  // v3: the label type is two radio cards named like the old menu options.
  const types = () => render().filter(node => node.props.name === "project-label-type");
  assert.deepEqual(types().map(node => [node.props.value, node.props.checked]), [["bbox", true], ["polygon", false]]);
  assert.deepEqual(types().map(node => node.props["aria-label"]), ["박스 — 객체 탐지", "다각형 — 세그멘테이션"]);
  const submit = find(node => node.type === "form").props.onSubmit;
  const pending = submit({ preventDefault() {} });
  submit({ preventDefault() {} });
  assert.equal(find(node => node.props.type === "submit").props.disabled, true);
  await pending;
  assert.equal(created.length, 1);
  assert.equal(created[0].label_type, "bbox");
  types().find(node => node.props.value === "polygon").props.onChange();
  assert.deepEqual(types().map(node => node.props.checked), [false, true]);
  await find(node => node.type === "form").props.onSubmit({ preventDefault() {} });
  assert.equal(created[1].label_type, "polygon");
});

test("viewer DTO conversion preserves polygon points through save and reopen", async () => {
  const source = await readFile(new URL("../src/pages/Viewer.tsx", import.meta.url), "utf8");
  const start = source.indexOf("function clamp(");
  const end = source.indexOf("\n}", source.indexOf("function toDto(")) + 2;
  const compiled = ts.transpileModule(source.slice(start, end) + "\nexport {fromDto,toDto};", {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  }).outputText;
  const { fromDto, toDto } = await import(moduleUrl(compiled));
  const dto = { id: 1, class_id: 0, cx: 0.45, cy: 0.5, w: 0.7, h: 0.6, points: [0.1, 0.2, 0.8, 0.2, 0.4, 0.8] };
  const editor = fromDto(dto, 200, 100);
  assert.deepEqual(editor.points, [20, 20, 160, 20, 80, 80]);
  const saved = toDto(editor, 200, 100);
  assert.deepEqual(saved.points, dto.points);
  assert.deepEqual(fromDto({ id: 1, ...saved }, 200, 100).points, editor.points);
});

test("project type determines the only creation tool", async (t) => {
  const h = await polygonHarness(t);
  assert.ok(h.labeled("다각형 생성")); assert.equal(h.labeled("경계상자 생성"), undefined);
  h.setProps({ labelType: "bbox" });
  assert.ok(h.labeled("경계상자 생성")); assert.equal(h.labeled("다각형 생성"), undefined);
});

test("unknown project type hides creation controls and ignores the drawing shortcut", async t => {
  const h = await polygonHarness(t, { labelType: null });
  assert.ok(h.labeled("선택"));
  assert.equal(h.labeled("경계상자 생성"), undefined);
  assert.equal(h.labeled("다각형 생성"), undefined);
  h.keydown("n", "KeyN");
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 10, clientY: 20 });
  h.pointer(h.stage(), "Move", { clientX: 80, clientY: 80 }); h.pointer(h.stage(), "Up");
  assert.deepEqual(h.calls.changes, []);
  h.setProps({ labelType: "polygon" });
  assert.ok(h.labeled("다각형 생성")); assert.equal(h.labeled("경계상자 생성"), undefined);
  const viewer = await readFile(new URL("../src/pages/Viewer.tsx", import.meta.url), "utf8");
  assert.match(viewer, /<BboxCanvas\s+labelType=\{labelType\}/, "Viewer must preserve the unresolved type");
});

test("saved polygons retain both class colors through the shared box CSS", async t => {
  const h = await polygonHarness(t, { boxes: [triangle, { ...triangle, id: 2, classId: 1 }] });
  for (const editorClass of h.props.classes) {
    const polygon = h.labeled(`${editorClass.name} 다각형`);
    assert.match(polygon.props.className, /\beditor-box\b/, "preserve hit testing");
    assert.equal(polygon.host.parentElement.props.style.color, editorClass.color);
  }
  assert.notEqual(h.props.classes[0].color, h.props.classes[1].color);
  const css = await readFile(new URL("../src/styles/app.css", import.meta.url), "utf8");
  assert.match(css, /\.polygon-shape\s*\{[^}]*\bcolor:\s*inherit\s*;/,
    "polygon currentColor must inherit its class instead of editor-box's class-0 color");
});

for (const [name, coordinates] of [
  ["repeated point", [20, 20, 20, 20, 20, 20]],
  ["only two distinct points", [10, 20, 80, 20, 10, 20]],
  ["zero width", [20, 20, 20, 50, 20, 80]],
  ["zero height", [20, 20, 50, 20, 80, 20]],
  ["diagonal line", [10, 10, 50, 50, 90, 90]],
  ["effectively zero area", [10, 10, 50, 50, 90, 90.000000000001]],
]) {
  test(`cannot close a polygon with ${name}`, async t => {
    const h = await polygonHarness(t);
    h.click(h.labeled("다각형 생성"));
    for (let i = 0; i < coordinates.length; i += 2) point(h, coordinates[i], coordinates[i + 1]);
    h.keydown("Enter"); point(h, coordinates[0], coordinates[1]);
    assert.deepEqual(h.calls.changes, []);
    assert.ok(h.find(node => node.props.className === "polygon-draft"));
  });
}

test("consecutive duplicate clicks add no vertex and an invalid draft can be corrected", async t => {
  const h = await polygonHarness(t);
  h.click(h.labeled("다각형 생성"));
  point(h, 10, 20); point(h, 10, 20); point(h, 80, 20); point(h, 80, 20);
  h.keydown("Enter"); assert.deepEqual(h.calls.changes, []);
  point(h, 40, 80); h.keydown("Enter");
  assert.deepEqual(h.props.boxes, [triangle]);
});

for (const close of ["Enter", "first point"]) {
  test(`polygon closes with ${close} and saves its actual points`, async (t) => {
    const h = await polygonHarness(t); draw(h);
    assert.equal(h.calls.changes.length, 0);
    if (close === "Enter") h.keydown("Enter"); else point(h, 10, 20);
    assert.deepEqual(h.props.boxes, [triangle]);
    assert.ok(shape(h));
    assert.equal(h.calls.changes.length, 1);
  });
}

test("Backspace removes a vertex and switching to select cancels the polygon, Escape leaves it intact", async (t) => {
  const h = await polygonHarness(t); draw(h);
  assert.doesNotMatch(textOf(h.find(node => node.props.className === "shortcut-list")), /그리기 취소|Esc/);
  h.keydown("Backspace"); h.keydown("Enter");
  assert.deepEqual(h.calls.changes, []);
  point(h, 40, 80); h.keydown("Enter");
  assert.deepEqual(h.props.boxes, [triangle]);
  h.click(h.labeled("다각형 생성")); point(h, 15, 20); point(h, 30, 70);
  h.keydown("Escape");
  assert.equal(h.find(node => node.type === "polyline").props.points, "15 20 30 70");
  h.click(h.labeled("선택"));
  assert.equal(h.calls.changes.length, 1);
  assert.equal(h.find(node => node.props.className === "polygon-draft"), undefined);
});

test("Backspace in an empty polygon draft never deletes the previously selected shape", async t => {
  const h = await polygonHarness(t, { boxes: [triangle] });
  h.keydown("Tab"); h.keydown("n", "KeyN");
  point(h, 20, 20); h.keydown("Backspace"); h.keydown("Backspace"); h.keydown("1");
  assert.deepEqual(h.props.boxes, [triangle]); assert.deepEqual(h.calls.changes, []);
});

test("vertex drag updates interior vertex even when its bounding box does not change", async (t) => {
  const box = { ...triangle, points: [10, 20, 80, 20, 40, 80, 30, 40] };
  const h = await polygonHarness(t, { boxes: [box] }); h.keydown("Tab");
  h.pointer(vertex(h, 3), "Down", { clientX: 30, clientY: 40 });
  h.pointer(h.stage(), "Move", { clientX: 45, clientY: 45 }); h.pointer(h.stage(), "Up");
  assert.deepEqual(h.props.boxes[0].points, [10, 20, 80, 20, 40, 80, 45, 45]);
  assert.equal(h.props.boxes[0].width, 70);
  assert.deepEqual(box.points, [10, 20, 80, 20, 40, 80, 30, 40], "undo snapshot is immutable");
});

test("whole polygon drag clamps as a unit to the image bounds", async (t) => {
  const h = await polygonHarness(t, { boxes: [triangle] });
  h.pointer(shape(h), "Down", { clientX: 40, clientY: 40 });
  h.pointer(h.stage(), "Move", { clientX: 100, clientY: 100 }); h.pointer(h.stage(), "Up");
  assert.deepEqual(h.props.boxes[0].points, [30, 40, 100, 40, 60, 100]);
  assert.deepEqual(triangle.points, [10, 20, 80, 20, 40, 80]);
});

test("edge double click inserts a vertex; Alt click removes it but retains at least three", async (t) => {
  const h = await polygonHarness(t, { boxes: [triangle] }); h.keydown("Tab");
  h.doubleClick(h.labeled("변 1"), { clientX: 45, clientY: 20 });
  assert.deepEqual(h.props.boxes[0].points, [10, 20, 45, 20, 80, 20, 40, 80]);
  h.pointer(vertex(h, 1), "Down", { altKey: true });
  assert.deepEqual(h.props.boxes[0].points, triangle.points);
  h.pointer(vertex(h, 0), "Down", { altKey: true });
  assert.deepEqual(h.props.boxes[0].points, triangle.points);
});

test("edge insertion works when pointer capture retargets the double-click to the stage", async t => {
  const h = await polygonHarness(t, { boxes: [triangle] });
  for (let click = 0; click < 2; click++) {
    h.pointer(shape(h), "Down", { clientX: 45, clientY: 20 });
    h.pointer(h.stage(), "Up", { clientX: 45, clientY: 20 });
  }
  h.doubleClick(h.stage(), { clientX: 45, clientY: 20 });
  assert.deepEqual(h.props.boxes[0].points, [10, 20, 45, 20, 80, 20, 40, 80]);
  h.doubleClick(h.stage(), { clientX: 95, clientY: 95 });
  assert.equal(h.calls.changes.length, 1, "background double-click cannot add an off-edge vertex");
  h.setProps({ boxes: [{ ...triangle, width: 90, points: [10, 20, 100, 20, 100, 80] }] });
  h.doubleClick(h.stage(), { clientX: 140, clientY: 50 });
  assert.equal(h.calls.changes.length, 1, "outside-image clicks cannot clamp onto a polygon edge");
});

test("Tab, class key and Delete operate on polygons; Space leaves drawing active", async (t) => {
  const h = await polygonHarness(t, { boxes: [triangle] });
  h.keydown("Tab"); h.keydown("1");
  assert.equal(h.props.boxes[0].classId, 1);
  h.keydown("Delete"); assert.deepEqual(h.props.boxes, []);
  h.click(h.labeled("다각형 생성")); h.keydown(" ", "Space");
  const initial = h.frame().props.style.transform;
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 20, clientY: 20 });
  h.pointer(h.stage(), "Move", { clientX: 40, clientY: 50 }); h.pointer(h.stage(), "Up");
  assert.equal(h.frame().props.style.transform, initial);
  assert.equal(h.find(node => node.type === "polyline").props.points, "20 20");
  assert.equal(h.calls.changes.length, 2);
});

test("read-only polygons render but cannot be edited, including an interrupted draft", async (t) => {
  const h = await polygonHarness(t, { boxes: [triangle], readOnly: true });
  assert.ok(shape(h)); assert.equal(h.labeled("다각형 생성").props.disabled, true);
  h.keydown("Tab"); h.keydown("Delete"); h.keydown("1");
  h.pointer(shape(h), "Down"); h.pointer(h.stage(), "Move"); h.pointer(h.stage(), "Up");
  assert.equal(vertex(h, 0), undefined); assert.deepEqual(h.calls.changes, []);
  h.setProps({ readOnly: false, boxes: [] }); draw(h); h.setProps({ readOnly: true }); h.keydown("Enter");
  assert.deepEqual(h.calls.changes, []);
});
