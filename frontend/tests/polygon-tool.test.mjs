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

test("Backspace removes a vertex and switching to select cancels the polygon, Escape discards only the draft", async (t) => {
  const h = await polygonHarness(t); draw(h);
  assert.match(textOf(h.find(node => node.props.className === "shortcut-list")), /그리기 취소Esc/);
  h.keydown("Backspace"); h.keydown("Enter");
  assert.deepEqual(h.calls.changes, []);
  point(h, 40, 80); h.keydown("Enter");
  assert.deepEqual(h.props.boxes, [triangle]);
  h.click(h.labeled("다각형 생성")); point(h, 15, 20); point(h, 30, 70);
  assert.equal(h.find(node => node.props.className === "polygon-handle").type, "circle");
  assert.equal(h.find(node => node.type === "polyline").host.points.toString(), "15 20 30 70");
  assert.equal(h.keydown("Escape").prevented, true);
  assert.equal(h.labeled("선택").props["aria-pressed"], true);
  assert.equal(h.find(node => node.props.className === "polygon-draft"), undefined);
  assert.deepEqual(h.props.boxes, [triangle]);
  assert.equal(h.calls.undos, 0);
  h.click(h.labeled("다각형 생성")); point(h, 15, 20);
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
  assert.equal(vertex(h, 3).type, "circle");
  assert.equal(vertex(h, 3).props.r, 2.5);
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

test("Ctrl+Shift click inserts a vertex; Shift click removes it but retains at least three", async (t) => {
  const h = await polygonHarness(t, { boxes: [triangle] }); h.keydown("Tab");
  h.keydown("Control", "ControlLeft", { ctrlKey: true });
  h.keydown("Shift", "ShiftLeft", { ctrlKey: true, shiftKey: true });
  assert.match(h.labeled("변 1").props.className, /can-add/);
  h.pointer(h.labeled("변 1"), "Down", { ctrlKey: true, shiftKey: true, clientX: 45, clientY: 22 });
  h.pointer(vertex(h, 1), "Down", { ctrlKey: true, shiftKey: true });
  assert.equal(h.calls.changes.length, 1);
  h.keyup("Control", "ControlLeft");
  h.keyup("Shift", "ShiftLeft");
  assert.deepEqual(h.props.boxes[0].points, [10, 20, 45, 20, 80, 20, 40, 80]);
  h.pointer(vertex(h, 1), "Down", { altKey: true, clientX: 45, clientY: 20 });
  h.pointer(h.stage(), "Up");
  assert.deepEqual(h.props.boxes[0].points, [10, 20, 45, 20, 80, 20, 40, 80]);
  h.keydown("Shift", "ShiftLeft", { shiftKey: true });
  assert.match(vertex(h, 1).props.className, /can-delete/);
  h.pointer(vertex(h, 1), "Down", { shiftKey: true });
  assert.deepEqual(h.props.boxes[0].points, triangle.points);
  assert.match(vertex(h, 0).props.className, /delete-blocked/);
  h.pointer(vertex(h, 0), "Down", { shiftKey: true });
  h.keyup("Shift", "ShiftLeft");
  assert.equal(vertex(h, 0).props.className, "polygon-handle");
  assert.deepEqual(h.props.boxes[0].points, triangle.points);
});

test("only a modified edge click inserts a point, including on the closing edge", async t => {
  const h = await polygonHarness(t, { boxes: [triangle] });
  h.keydown("Tab");
  h.doubleClick(h.labeled("변 1"));
  h.doubleClick(h.stage(), { clientX: 45, clientY: 20 });
  assert.equal(h.calls.changes.length, 0);
  h.keydown("Shift", "ShiftLeft", { shiftKey: true });
  h.keydown("Control", "ControlLeft", { ctrlKey: true, shiftKey: true });
  assert.match(h.labeled("변 3").props.className, /can-add/);
  h.pointer(h.labeled("변 3"), "Down", { ctrlKey: true, shiftKey: true, clientX: 25, clientY: 50 });
  assert.deepEqual(h.props.boxes[0].points, [...triangle.points, 25, 50]);
  h.keyup("Control", "ControlLeft");
  assert.doesNotMatch(h.labeled("변 3").props.className, /can-add/);
  assert.match(vertex(h, 0).props.className, /can-delete/);
});

test("Tab, class key and Delete operate on polygons; holding Space pans and resumes the polygon draft", async (t) => {
  const h = await polygonHarness(t, { boxes: [triangle] });
  h.keydown("Tab"); h.keydown("1");
  assert.equal(h.props.boxes[0].classId, 1);
  h.keydown("Delete"); assert.deepEqual(h.props.boxes, []);
  h.click(h.labeled("다각형 생성"));
  point(h, 10, 10);
  assert.equal(h.keydown(" ", "Space").prevented, true);
  point(h, 15, 20);
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 20, clientY: 20 });
  h.pointer(h.stage(), "Move", { clientX: 40, clientY: 50 }); h.pointer(h.stage(), "Up");
  assert.equal(h.frame().props.style.transform, "translate3d(20px, 30px, 0)");
  assert.equal(h.find(node => node.type === "polyline").host.points.toString(), "10 10");
  h.keyup(" ", "Space");
  point(h, 55, 60);
  assert.equal(h.find(node => node.type === "polyline").host.points.toString(), "10 10 55 60");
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

test("zoomed polygon drafts distinguish clicks from background drags", async t => {
  const h = await polygonHarness(t);
  h.click(h.labeled("확대"));
  h.click(h.labeled("다각형 생성"));
  point(h, 10, 20);
  const points = () => h.find(node => node.type === "polyline").host.points.toString();
  const before = points();
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 40, clientY: 40 });
  h.pointer(h.stage(), "Move", { clientX: 54, clientY: 32 });
  h.pointer(h.stage(), "Up");
  assert.equal(h.frame().props.style.transform, "translate3d(14px, -8px, 0)");
  assert.equal(points(), before);
  point(h, 60, 60);
  assert.notEqual(points(), before);
  assert.deepEqual(h.calls.changes, []);
});

test("Ctrl+Z and the undo button remove draft vertices before saved edits", async t => {
  const h = await polygonHarness(t, { undoDepth: 0 });
  draw(h);
  assert.equal(h.keydown("z", "KeyZ", { ctrlKey: true }).prevented, true);
  assert.equal(h.find(node => node.type === "polyline").host.points.toString(), "10 20 80 20");
  h.click(h.button("실행취소"));
  assert.equal(h.find(node => node.type === "polyline").host.points.toString(), "10 20");
  h.keydown("ㅋ", "KeyZ", { metaKey: true });
  assert.equal(h.find(node => node.type === "polyline"), undefined);
  assert.equal(h.calls.undos, 0);
  assert.deepEqual(h.calls.changes, []);
  point(h, 10, 20); point(h, 80, 20); point(h, 40, 80); h.keydown("Enter");
  h.keydown("z", "KeyZ", { ctrlKey: true });
  assert.equal(h.calls.undos, 1);
});

for (const zoom of [false, true]) {
  test(`Alt-click includes the last vertex and closes once (zoom=${zoom})`, async t => {
    const h = await polygonHarness(t);
    if (zoom) h.click(h.labeled("확대"));
    h.click(h.labeled("다각형 생성"));
    point(h, 10, 20); point(h, 80, 20);
    h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 40, clientY: 80, altKey: true });
    h.pointer(h.stage(), "Up");
    assert.deepEqual(h.props.boxes, [triangle]);
    assert.equal(h.calls.changes.length, 1);
  });
}

test("first vertex grows only in the closing area and closes without a duplicate", async t => {
  const h = await polygonHarness(t);
  draw(h);
  const radius = () => h.find(node => node.props.className === "polygon-handle").props.r;
  const hover = clientX => h.pointer(h.stage(), "Move", { target: h.frame().host, clientX, clientY: 20 });
  const initial = radius();
  hover(16);
  assert.ok(radius() > initial);
  hover(40);
  assert.equal(radius(), initial);
  hover(16);
  point(h, 16, 20);
  assert.deepEqual(h.props.boxes, [triangle]);
});

test("polygon shortcuts distinguish completing a draft from deleting a vertex", async t => {
  const h = await polygonHarness(t);
  const help = textOf(h.find(node => node.props.className === "shortcut-list"));
  assert.match(help, /시점 이동Space\+드래그/);
  assert.match(help, /다각형 삭제/);
  assert.match(help, /최근 점 삭제Backspace/);
  assert.match(help, /다각형 완성Alt\+마지막 점 클릭/);
  assert.match(help, /꼭짓점 추가Ctrl\+Shift\+변 클릭/);
  assert.match(help, /꼭짓점 삭제Shift\+점 클릭/);
  assert.doesNotMatch(help, /다각형 닫기/);
});

test("Tab cycles polygons from the toolbar, wraps, and stays on the canvas", async t => {
  const second = { ...triangle, id: 2 };
  const h = await polygonHarness(t, { boxes: [triangle, second] });
  assert.equal(h.keydown("Tab", "Tab", { target: h.labeled("확대").host }).prevented, true);
  assert.match(shape(h).props.className, /is-selected/);
  assert.equal(h.keydown("Tab").prevented, true);
  assert.doesNotMatch(shape(h).props.className, /is-selected/);
  assert.equal(h.keydown("Tab").prevented, true);
  h.keydown("Delete");
  assert.deepEqual(h.props.boxes, [second]);
  assert.equal(h.keydown("Tab").prevented, true);
  assert.equal(h.keydown("Tab").prevented, true);
  h.keydown("Delete");
  assert.equal(h.keydown("Tab").prevented, true);
  assert.equal(h.keydown("Tab", "Tab", { shiftKey: true }).prevented, false);
});

test("Tab keeps an unfinished polygon intact until completion or Escape", async t => {
  const h = await polygonHarness(t, { boxes: [triangle] });
  h.click(h.labeled("다각형 생성"));
  point(h, 12, 20);
  assert.equal(h.keydown("Tab").prevented, true);
  assert.equal(h.find(node => node.type === "polyline").host.points.toString(), "12 20");
  assert.equal(h.labeled("다각형 생성").props["aria-pressed"], true);
});

test("long drafts keep a bounded number of SVG elements and preserve every point", async t => {
  const h = await polygonHarness(t);
  h.click(h.labeled("다각형 생성"));
  const points = [];
  for (let i = 0; i < 120; i++) {
    const x = i === 0 ? 0 : 10 + i % 30 * 2, y = 10 + Math.floor(i / 30) * 20;
    point(h, x, y);
    points.push(x, y);
  }
  const draft = h.find(node => node.props.className === "polygon-draft");
  assert.ok(elements(draft).length < 10);
  h.keydown("Backspace");
  h.keydown("Enter");
  assert.deepEqual(h.props.boxes[0].points, points.slice(0, -2));
});

test("zoomed rapid clicks show on press and tolerate small pointer drift", async t => {
  const h = await polygonHarness(t);
  h.click(h.labeled("확대"));
  h.click(h.labeled("다각형 생성"));
  const before = h.frame().props.style.transform;
  for (let i = 0; i < 40; i++) {
    const angle = i * Math.PI / 24;
    const clientX = 50 + 38 * Math.cos(angle), clientY = 50 + 38 * Math.sin(angle);
    h.pointer(h.stage(), "Down", { target: h.frame().host, clientX, clientY });
    assert.equal(h.find(node => node.type === "polyline")?.host.points.numberOfItems, i + 1);
    if (i % 2) h.pointer(h.stage(), "Move", { clientX: clientX + 6, clientY });
    h.pointer(h.stage(), "Up");
  }
  assert.equal(h.frame().props.style.transform, before);
  h.pointer(h.stage(), "Down", { target: h.frame().host, clientX: 90, clientY: 80 });
  h.pointer(h.stage(), "Cancel");
  assert.equal(h.find(node => node.type === "polyline").host.points.numberOfItems, 40);
  h.keydown("Enter");
  assert.equal(h.props.boxes[0].points.length, 80);
});
