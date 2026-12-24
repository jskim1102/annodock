import { useState, type KeyboardEvent } from "react";

import type { BboxShortcuts } from "../hooks/useBboxShortcuts";
import { actionForKey, editableShortcut, DEFAULT_KEYS, keyBinding, keyLabel, type ShortcutAction } from "../utils/bboxShortcuts";

interface Props {
  shortcuts?: BboxShortcuts;
  labelType: "bbox" | "polygon" | null;
  canNavigate: boolean;
  review: boolean;
  inspection: boolean;
  finishCapture: (code: string) => void;
}

const names = {
  previous: "이전 이미지", next: "다음 이미지", create: "경계상자 생성", cycle: "경계상자 이동",
  cancel: "그리기 취소", delete: "삭제", backspace: "삭제 보조", undo: "실행취소",
};


export function CanvasShortcuts({ shortcuts, labelType, canNavigate, review, inspection, finishCapture }: Props) {
  const [capture, setCapture] = useState<ShortcutAction | null>(null);
  const [warning, setWarning] = useState("");
  const polygon = labelType === "polygon";
  const keys = shortcuts?.keys ?? {};
  function actionName(action: ShortcutAction) {
    if (polygon && action === "cycle") return "다음 다각형";
    if (polygon && action === "create") return "다각형 생성";
    if (polygon && action === "backspace") return "최근 점 삭제";
    return action in names ? names[action as keyof typeof names] : "클래스 " + action.slice(5);
  }
  const busy = shortcuts?.status === "loading" || shortcuts?.status === "saving" || shortcuts?.status === "load-error";

  function listen(action: ShortcutAction | null) {
    setCapture(action);
    setWarning("");
  }

  function record(event: KeyboardEvent<HTMLButtonElement>, action: ShortcutAction) {
    if (!shortcuts || capture !== action) return;
    event.stopPropagation();
    event.preventDefault();
    if (event.repeat || event.nativeEvent.isComposing) return;
    if (event.key === "Escape" && action !== "cancel") {
      listen(null);
      finishCapture(event.code);
      return;
    }
    if (["Control", "Alt", "Meta", "Shift"].includes(event.key)) return;
    const binding = event.key === "Escape" ? "Escape" : keyBinding(event);
    if (!binding) {
      setWarning("이 키는 사용할 수 없어요. 다른 키를 눌러 주세요.");
      return;
    }
    if ((!polygon && /^Numpad[0-9]$/.test(binding)) || (polygon && (binding === "Enter" || binding === "Space" || (binding === "Backspace" && action !== "backspace")))) {
      setWarning(keyLabel(binding) + " 키는 이미 사용 중입니다.");
      return;
    }
    const conflict = actionForKey(keys, binding);
    if (conflict && conflict !== action) {
      setWarning(keyLabel(binding) + " 키는 ‘" + actionName(conflict) + "’에 사용 중입니다.");
      return;
    }
    if (!conflict) {
      const next = { ...keys, [action]: binding };
      if (binding === DEFAULT_KEYS[action]) delete next[action];
      void shortcuts.save(next);
    }
    listen(null);
    finishCapture(event.code);
  }

  function keyButton(action: ShortcutAction) {
    const label = keyLabel(keys[action] ?? DEFAULT_KEYS[action]) || "지정";
    if (!shortcuts || !editableShortcut(action, polygon)) return <kbd>{label}</kbd>;
    const active = capture === action;
    const name = actionName(action);
    return <button type="button" className="shortcut-key" disabled={busy}
      aria-label={name + " 단축키 변경"} aria-description={active ? "새 키를 누르세요" : label} aria-pressed={active}
      title={active ? "다시 클릭하면 취소됩니다" : name + " 단축키 변경 (" + label + ")"}
      onClick={event => {
        event.currentTarget.focus({ preventScroll: true });
        listen(active ? null : action);
      }}
      onBlur={() => { if (active) listen(null); }}
      onKeyDown={event => record(event, action)}>
      <kbd>{active ? "키 입력…" : label}</kbd>
    </button>;
  }

  return <section className="shortcut-section" data-editor={labelType}>
    <h2>단축키
      {shortcuts && (capture ? <span>새 키를 누르세요</span>
        : shortcuts.status === "saving" ? <span role="status">저장 중…</span>
        : Object.keys(keys).length > 0
          ? <button type="button" className="shortcut-reset" disabled={busy}
            onClick={() => {
              if (window.confirm((polygon ? "다각형" : "경계상자") + " 단축키를 모두 기본값으로 되돌릴까요?")) void shortcuts.save({});
            }}>기본값 복원</button>
          : <span>색이 있는 키를 클릭해 변경</span>)}
    </h2>
    {shortcuts?.storage === "browser" && <p className="shortcut-storage">이 브라우저에만 계정별로 저장됩니다.</p>}
    {shortcuts?.storage === "pending" && <p className="shortcut-storage">
      이 브라우저에 저장한 설정입니다. <button type="button" className="shortcut-reset" disabled={busy}
        onClick={() => void shortcuts.save(keys)}>계정에 저장</button>
    </p>}
    {shortcuts?.status === "load-error" && <p className="shortcut-notice" role="alert">
      단축키를 불러오지 못해 기본값을 사용합니다. <button type="button" className="shortcut-reset" onClick={shortcuts.retry}>다시 시도</button>
    </p>}
    {shortcuts?.status === "save-error" && <p className="shortcut-notice" role="alert">저장하지 못해 이전 단축키로 돌아갔습니다.</p>}
    {warning && <p className="shortcut-notice" role="alert">{warning}</p>}
    <dl className="shortcut-list">
      {(canNavigate || shortcuts) && <>
        <div><dt>이전 이미지{!canNavigate && " (프로젝트)"}</dt><dd>{keyButton("previous")}</dd></div>
        <div><dt>다음 이미지{!canNavigate && " (프로젝트)"}</dt><dd>{keyButton("next")}</dd></div>
      </>}
      <div><dt>줌</dt><dd><kbd>휠</kbd></dd></div>
      {labelType === "polygon" && <div><dt>시점 이동</dt><dd><kbd>Space</kbd>+드래그</dd></div>}
      {labelType !== null && <div><dt>{labelType === "polygon" ? "다각형 생성" : "경계상자 생성"}</dt><dd>{keyButton("create")}</dd></div>}
      {labelType === "polygon" && <>
        <div><dt>다각형 완성</dt><dd><kbd>Alt</kbd>+마지막 점 클릭</dd></div>
        <div><dt>그리기 취소</dt><dd>{keyButton("cancel")}</dd></div>
        <div><dt>최근 점 삭제</dt><dd>{keyButton("backspace")}</dd></div>
        <div><dt>꼭짓점 추가</dt><dd><kbd>Ctrl</kbd>+<kbd>Shift</kbd>+변 클릭</dd></div>
        <div><dt>꼭짓점 삭제</dt><dd><kbd>Shift</kbd>+점 클릭</dd></div>
      </>}
      {!inspection && <>
        <div><dt>{labelType === "polygon" ? "다음 다각형" : "경계상자 이동"}</dt><dd>{keyButton("cycle")}</dd></div>
        <div><dt>{review ? "편집 중 클래스" : "클래스"}</dt><dd>
          <kbd>0–9</kbd>
        </dd></div>
        {review && <div><dt>PASS · FAIL</dt><dd><kbd>P</kbd> <kbd>F</kbd></dd></div>}
        <div><dt>{labelType === "polygon" ? "다각형 삭제" : "삭제"}</dt><dd>{keyButton("delete")} {polygon ? <kbd>Backspace</kbd> : keyButton("backspace")}</dd></div>
        <div><dt>실행취소</dt><dd>{keyButton("undo")}</dd></div>
      </>}
    </dl>
  </section>;
}
