import { useEffect, useRef, useState } from "react";

import type { ProjectRow } from "../api/client";
import { Icon } from "./Icon";
import { LabelTypeDemos } from "./LabelTypeDemos";
import { SelectMenu } from "./SelectMenu";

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

// 클래스는 이 창에서 정하지 않는다 — 빈 클래스로 만들고 첫 데이터셋 업로드 때 정해진다 (2026-12-04 사용자)
export function NewProjectDialog({ onClose, onCreate }: NewProjectDialogProps) {
  const [name, setName] = useState("");
  const [labelType, setLabelType] = useState<"bbox" | "polygon">("bbox");
  const nameRef = useRef<HTMLInputElement>(null);
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !submitting.current) {
        onClose();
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
        className="dialog new-project-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="new-project-title"
      >
        <button className="btn btn-ghost btn-sm dialog-close" type="button" aria-label="닫기" disabled={busy} onClick={onClose}>
          <Icon name="x" size={16} />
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
          <div className="field">
            <label htmlFor="project-label-type">라벨 유형</label>
            <SelectMenu
              id="project-label-type"
              disabled={busy}
              value={labelType}
              options={[
                { value: "bbox", label: "박스 — 객체 탐지" },
                { value: "polygon", label: "다각형 — 세그멘테이션" },
              ]}
              onChange={(value) => setLabelType(value === "polygon" ? "polygon" : "bbox")}
            />
          </div>
          <LabelTypeDemos />
          {error ? <div className="error-text" role="alert">{error}</div> : null}
          <div className="dialog-actions">
            <button className="btn btn-secondary" type="button" disabled={busy} onClick={onClose}>취소</button>
            <button className="btn btn-primary" type="submit" disabled={!canCreate || busy}>{busy ? "생성 중…" : "만들기"}</button>
          </div>
        </form>
      </section>
    </div>
  );
}
