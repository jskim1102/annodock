import { useState, type KeyboardEvent } from "react";

import type { BboxShortcuts } from "../hooks/useBboxShortcuts";
import { actionForKey, CLASS_KEYS, DEFAULT_KEYS, keyBinding, keyLabel, type ShortcutAction } from "../utils/bboxShortcuts";
import type { EditorClass } from "./BboxCanvas";
import { Icon } from "./Icon";

interface Props {
  shortcuts?: BboxShortcuts;
  classes: EditorClass[];
  labelType: "bbox" | "polygon" | null;
  canNavigate: boolean;
  review: boolean;
  inspection: boolean;
  finishCapture: (code: string) => void;
}

const names = {
  previous: "이전 이미지", next: "다음 이미지", create: "경계상자 생성", cycle: "경계상자 이동",
  delete: "삭제", backspace: "삭제 보조", undo: "실행취소", zoomIn: "확대", zoomOut: "축소",
};

function actionName(action: ShortcutAction) {
  return action in names ? names[action as keyof typeof names] : "클래스 " + action.slice(5);
}

export function CanvasShortcuts({ shortcuts, classes, labelType, canNavigate, review, inspection, finishCapture }: Props) {
  const [capture, setCapture] = useState<ShortcutAction | null>(null);
  const [warning, setWarning] = useState("");
  const [group, setGroup] = useState<"zoom" | "classes" | null>(null);
  const keys = shortcuts?.keys ?? {};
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
    if (event.key === "Escape") {
      listen(null);
      finishCapture(event.code);
      return;
    }
    if (["Control", "Alt", "Meta", "Shift"].includes(event.key)) return;
    const binding = keyBinding(event);
    if (!binding) {
      setWarning("이 키는 사용할 수 없어요. 다른 키를 눌러 주세요.");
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
    if (!shortcuts) return <kbd>{label}</kbd>;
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

  function zoomKey(action: "zoomIn" | "zoomOut") {
    const remaining = { ...keys };
    delete remaining[action];
    return <div className="shortcut-sub"><dt>{names[action]}</dt><dd>
      {keys[action] && <button type="button" className="shortcut-reset" disabled={busy}
        aria-label={names[action] + " 단축키 해제"} onClick={() => void shortcuts?.save(remaining)}>해제</button>}
      {keyButton(action)}
    </dd></div>;
  }

  function groupButton(id: "zoom" | "classes", name: string, label: string) {
    if (!shortcuts) return <kbd>{label}</kbd>;
    return <button type="button" className="shortcut-key" aria-label={name + " 단축키 설정"}
      title={name + " 단축키 설정"} aria-expanded={group === id}
      onClick={() => setGroup(group === id ? null : id)}>
      <kbd>{label}<Icon name={group === id ? "chevron-up" : "chevron-down"} size={12} /></kbd>
    </button>;
  }

  return <section className="shortcut-section">
    <h2>단축키
      {shortcuts && (capture ? <span>새 키를 누르세요</span>
        : shortcuts.status === "saving" ? <span role="status">저장 중…</span>
        : Object.keys(keys).length > 0
          ? <button type="button" className="shortcut-reset" disabled={busy}
            onClick={() => {
              if (window.confirm("경계상자 단축키를 모두 기본값으로 되돌릴까요?")) void shortcuts.save({});
            }}>기본값 복원</button>
          : <span>키를 클릭해 변경</span>)}
    </h2>
    {shortcuts?.status === "load-error" && <p className="shortcut-notice" role="alert">
      단축키를 불러오지 못해 기본값을 사용합니다. <button type="button" className="shortcut-reset" onClick={shortcuts.retry}>다시 시도</button>
    </p>}
    {shortcuts?.status === "save-error" && <p className="shortcut-notice" role="alert">저장하지 못해 이전 단축키로 돌아갔습니다.</p>}
    {warning && <p className="shortcut-notice" role="alert">{warning}</p>}
    <dl className="shortcut-list">
      {canNavigate && <>
        <div><dt>이전 이미지</dt><dd>{keyButton("previous")}</dd></div>
        <div><dt>다음 이미지</dt><dd>{keyButton("next")}</dd></div>
      </>}
      <div><dt>줌</dt><dd>{groupButton("zoom", "줌", "휠")}</dd></div>
      {shortcuts && group === "zoom" && <>
        {zoomKey("zoomIn")}{zoomKey("zoomOut")}
      </>}
      {labelType !== null && <div><dt>{labelType === "polygon" ? "다각형 생성" : "경계상자 생성"}</dt><dd>{keyButton("create")}</dd></div>}
      {labelType === "polygon" && <>
        <div><dt>다각형 닫기</dt><dd>첫 점 · <kbd>Enter</kbd></dd></div>
        <div><dt>마지막 점 삭제</dt><dd><kbd>Backspace</kbd></dd></div>
        <div><dt>꼭짓점 추가</dt><dd>변 더블클릭</dd></div>
        <div><dt>꼭짓점 삭제</dt><dd><kbd>Alt</kbd>+클릭</dd></div>
      </>}
      {!inspection && <>
        <div><dt>{labelType === "polygon" ? "다음 다각형" : "경계상자 이동"}</dt><dd>{keyButton("cycle")}</dd></div>
        <div><dt>{review ? "편집 중 클래스" : "클래스"}</dt><dd>
          {groupButton("classes", "클래스", CLASS_KEYS.some(action => keys[action]) ? "개별 설정" : "0–9")}
        </dd></div>
        {shortcuts && group === "classes" && CLASS_KEYS.map((action, id) => {
          const label = classes.find(item => item.id === id)?.name;
          return <div key={action} className="shortcut-sub">
            <dt title={label}>{id} {label}</dt><dd>{keyButton(action)}</dd>
          </div>;
        })}
        {review && <div><dt>PASS · FAIL</dt><dd><kbd>P</kbd> <kbd>F</kbd></dd></div>}
        <div><dt>삭제</dt><dd>{keyButton("delete")} {keyButton("backspace")}</dd></div>
        <div><dt>실행취소</dt><dd>{keyButton("undo")}</dd></div>
      </>}
    </dl>
  </section>;
}
