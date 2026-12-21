import { useEffect, useRef, useState } from "react";

import type { ProjectRow } from "../api/client";
import { Icon } from "./Icon";
import { LabelTypeDemo } from "./LabelTypeDemos";

export interface NewProjectInput {
  name: string;
  label_type: "bbox" | "polygon";
  classes: Array<{ name: string; color: string }>;
}

interface NewProjectDialogProps {
  projects: ProjectRow[];
  onClose: () => void;
  onCreate: (project: NewProjectInput) => Promise<void>;
}

const LABEL_TYPES = [
  { value: "bbox", name: "박스", use: "객체 탐지" },
  { value: "polygon", name: "다각형", use: "세그멘테이션" },
] as const;

// 클래스는 이 창에서 정하지 않는다 — 빈 클래스로 만들고 첫 데이터셋 업로드 때 정해진다 (2026-12-04 사용자)
export function NewProjectDialog({ onClose, onCreate }: NewProjectDialogProps) {
  const [name, setName] = useState("");
  const [labelType, setLabelType] = useState<"bbox" | "polygon">("bbox");
  const nameRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLElement>(null);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  // 닫히면 연 단추로 초점을 돌려준다 — 아래 효과가 초점을 옮기기 전에 연 자리를 기억한다 (새 팀 만들기 창과 같은 방식)
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    return () => opener?.focus();
  }, []);

  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting.current) {
        onClose();
      }
      // 창이 열린 동안 Tab 은 창 안에서 돈다 — 뒤의 위쪽 막대로 나가지 않는다
      if (event.key !== "Tab") return;
      const controls = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), [tabindex="0"]') ?? []);
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault(); last?.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault(); first?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const canCreate = Boolean(name.trim());

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !submitting.current) {
          onClose();
        }
      }}
    >
      <section
        ref={dialogRef}
        className="dialog new-project-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-project-title"
      >
        <button className="btn btn-ghost btn-sm icon-button dialog-close" type="button" aria-label="닫기" disabled={busy} onClick={onClose}>
          <Icon name="x" size={22} />
        </button>
        <h2 className="dialog-title" id="new-project-title">새 프로젝트</h2>
        <form
          aria-busy={busy}
          onSubmit={async (event) => {
            event.preventDefault();
            if (!canCreate || submitting.current) return;
            submitting.current = true;
            setBusy(true);
            setError("");
            try {
              await onCreate({ name: name.trim(), label_type: labelType, classes: [] });
            } catch (reason) {
              setError(reason instanceof Error ? reason.message : "프로젝트를 생성하지 못했습니다.");
            } finally {
              submitting.current = false;
              setBusy(false);
            }
          }}
        >
          <div className="field">
            <label htmlFor="project-name">프로젝트명</label>
            <input
              ref={nameRef}
              className="input"
              id="project-name"
              disabled={busy}
              value={name}
              placeholder="프로젝트 이름 입력"
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          {/* v3: 유형마다 카드 하나 — 카드가 곧 라디오다 */}
          <fieldset className="label-type-field" disabled={busy}>
            <legend>라벨 유형</legend>
            <div className="label-type-options">
              {LABEL_TYPES.map(({ value, name, use }) => (
                <label className="label-type-option" key={value}>
                  <input
                    type="radio"
                    name="project-label-type"
                    value={value}
                    checked={labelType === value}
                    aria-label={`${name} — ${use}`}
                    onChange={() => setLabelType(value)}
                  />
                  <span className="label-type-option-head">
                    {name}
                    <Icon name={labelType === value ? "check-circle" : value === "polygon" ? "polygon" : "box"} size={20} />
                  </span>
                  <small>{use}</small>
                  <LabelTypeDemo kind={value} />
                </label>
              ))}
              {/* 키포인트는 보기만 하는 예시 칸이다 — 고르는 항목 · 타입은 박스 · 다각형 그대로 (2026-12-04 사용자) */}
              <div className="label-type-option is-demo-only">
                <span className="label-type-option-head">키포인트</span>
                <small>자세 추정</small>
                <LabelTypeDemo kind="keypoint" />
              </div>
            </div>
          </fieldset>
          {error ? <div className="error-text" role="alert">{error}</div> : null}
          <div className="dialog-actions">
            <button className="btn btn-secondary" type="button" disabled={busy} onClick={onClose}>취소</button>
            <button className="btn btn-primary" type="submit" disabled={!canCreate || busy}>{busy ? "생성 중…" : <><Icon name="plus" size={18} />만들기</>}</button>
          </div>
        </form>
      </section>
    </div>
  );
}
