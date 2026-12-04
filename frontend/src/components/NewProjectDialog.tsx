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
  onCreate: (project: NewProjectInput) => void;
}

// 클래스는 이 창에서 정하지 않는다 — 빈 클래스로 만들고 첫 데이터셋 업로드 때 정해진다 (2026-12-04 사용자)
export function NewProjectDialog({ onClose, onCreate }: NewProjectDialogProps) {
  const [name, setName] = useState("");
  const [labelType, setLabelType] = useState<"bbox" | "polygon">("bbox");
  const nameRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    nameRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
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
        if (event.target === event.currentTarget) {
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
        <button className="btn btn-ghost btn-sm dialog-close" type="button" aria-label="닫기" onClick={onClose}>
          <Icon name="x" size={16} />
        </button>
        <h2 className="dialog-title" id="new-project-title">새 프로젝트</h2>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (!canCreate) return;
            onCreate({ name: name.trim(), label_type: labelType, classes: [] });
          }}
        >
          <div className="field">
            <label htmlFor="project-name">프로젝트명</label>
            <input
              ref={nameRef}
              className="input"
              id="project-name"
              value={name}
              placeholder="프로젝트 이름 입력"
              onChange={(event) => setName(event.target.value)}
            />
          </div>
          <div className="field">
            <label htmlFor="project-label-type">라벨 유형</label>
            <SelectMenu
              id="project-label-type"
              value={labelType}
              options={[
                { value: "bbox", label: "박스 — 객체 탐지" },
                { value: "polygon", label: "다각형 — 세그멘테이션" },
              ]}
              onChange={(value) => setLabelType(value === "polygon" ? "polygon" : "bbox")}
            />
          </div>
          <LabelTypeDemos />
          <div className="dialog-actions">
            <button className="btn btn-secondary" type="button" onClick={onClose}>취소</button>
            <button className="btn btn-primary" type="submit" disabled={!canCreate}>만들기</button>
          </div>
        </form>
      </section>
    </div>
  );
}
