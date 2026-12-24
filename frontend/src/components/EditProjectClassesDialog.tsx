import { useEffect, useRef, useState } from "react";

import { updateProjectClasses, type ProjectRow } from "../api/client";
import { CLASS_COLOR_PRESETS } from "../utils/classColors";
import { ClassColorPicker } from "./ClassColorPicker";
import { Icon } from "./Icon";

interface EditProjectClassesDialogProps {
  project: Pick<ProjectRow, "id" | "updated_at" | "classes">;
  onClose: () => void;
  onSaved: (result: Awaited<ReturnType<typeof updateProjectClasses>>) => void;
  addFirst?: boolean;
}

export function EditProjectClassesDialog({
  project,
  onClose,
  onSaved,
  addFirst = false,
}: EditProjectClassesDialogProps) {
  const [rows, setRows] = useState(
    addFirst ? [{ class_id: -1, name: "", color: CLASS_COLOR_PRESETS[0].value }] : project.classes.map((item) => ({ ...item })),
  );
  // Negative IDs identify unsaved rows locally; only null is sent for additions.
  const nextDraftClassId = useRef(addFirst ? -2 : -1);
  const [colorClassId, setColorClassId] = useState<number | null>(null);
  const [draggedClassId, setDraggedClassId] = useState<number | null>(null);
  const [dragOverClassId, setDragOverClassId] = useState<number | null>(null);
  const draggedClassIdRef = useRef<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !busy) onClose();
    };
    window.addEventListener("keydown", closeOnEscape);
    return () => window.removeEventListener("keydown", closeOnEscape);
  }, [busy, onClose]);

  const hasChanges = rows.length !== project.classes.length || rows.some((row, index) => {
    const original = project.classes[index];
    return original.class_id !== row.class_id
      || original.name !== row.name.trim()
      || original.color !== row.color;
  });
  const hasBlankName = rows.some((row) => row.name.trim().length === 0);
  const hasDuplicateName = new Set(rows.map((row) => row.name.trim())).size !== rows.length;

  const moveClassToIndex = (classId: number, targetIndex: number) => {
    setRows((current) => {
      const sourceIndex = current.findIndex((row) => row.class_id === classId);
      const boundedTargetIndex = Math.max(
        0,
        Math.min(current.length - 1, targetIndex),
      );
      if (sourceIndex < 0 || sourceIndex === boundedTargetIndex) return current;
      const next = [...current];
      const [moved] = next.splice(sourceIndex, 1);
      next.splice(boundedTargetIndex, 0, moved);
      return next;
    });
    setColorClassId(null);
  };

  const save = async () => {
    if (busy || !hasChanges || hasBlankName || hasDuplicateName) return;
    setBusy(true);
    setError(null);
    try {
      const result = await updateProjectClasses(project.id, project.updated_at, rows.map((row) => ({
        class_id: row.class_id < 0 ? null : row.class_id,
        name: row.name.trim(),
        color: row.color,
      })));
      onSaved(result);
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : "클래스를 저장하지 못했습니다.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && !busy) onClose();
      }}
    >
      <section
        className="dialog project-action-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="edit-project-classes-title"
      >
        <button
          className="btn btn-ghost btn-sm dialog-close"
          type="button"
          aria-label="닫기"
          disabled={busy}
          onClick={onClose}
        ><Icon name="x" size={16} /></button>
        <h2 className="dialog-title" id="edit-project-classes-title">{addFirst ? "클래스 추가" : "클래스 수정"}</h2>
        <p className="project-delete-copy">
          드래그하거나 이동 버튼에서 위아래 방향키를 눌러 순서를 바꿀 수 있습니다.
          저장하면 새 순서대로 인덱스가 바뀌고 모든 데이터셋에 함께 적용됩니다.
        </p>
        <div className="class-editor-list">
          {rows.map((row, index) => (
            <div
              className={`class-editor-row${
                dragOverClassId === row.class_id && draggedClassId !== row.class_id
                  ? " is-drag-over"
                  : ""
              }`}
              key={row.class_id}
              onDragOver={(event) => {
                const activeClassId = draggedClassIdRef.current;
                if (activeClassId === null || activeClassId === row.class_id) return;
                event.preventDefault();
                event.dataTransfer.dropEffect = "move";
                setDragOverClassId(row.class_id);
              }}
              onDrop={(event) => {
                event.preventDefault();
                const activeClassId = draggedClassIdRef.current;
                if (activeClassId !== null) {
                  moveClassToIndex(activeClassId, index);
                }
                draggedClassIdRef.current = null;
                setDraggedClassId(null);
                setDragOverClassId(null);
              }}
            >
              <span
                className="class-order-index mono"
                aria-label={`현재 클래스 인덱스 ${index}`}
              >{index}</span>
              <div className="class-color-cell">
                <button
                  className="class-swatch"
                  style={{ background: row.color }}
                  type="button"
                  aria-label={`${row.name || `${index}번`} 클래스 색 변경`}
                  aria-haspopup="dialog"
                  aria-expanded={colorClassId === row.class_id}
                  disabled={busy}
                  onClick={() => setColorClassId((current) => current === row.class_id ? null : row.class_id)}
                />
                {colorClassId === row.class_id ? (
                  <ClassColorPicker
                    className={row.name || `${row.class_id}번 클래스`}
                    color={row.color}
                    top={34}
                    placement="start"
                    onChange={(color) =>
                      setRows((current) =>
                        current.map((candidate) =>
                          candidate.class_id === row.class_id ? { ...candidate, color } : candidate,
                        ),
                      )
                    }
                    onClose={() => setColorClassId(null)}
                  />
                ) : null}
              </div>
              <input
                className="input"
                autoFocus={addFirst && index === 0}
                value={row.name}
                maxLength={255}
                disabled={busy}
                aria-label={`${index}번 클래스 이름`}
                onChange={(event) =>
                  setRows((current) =>
                    current.map((candidate) =>
                      candidate.class_id === row.class_id
                        ? { ...candidate, name: event.target.value }
                        : candidate,
                    ),
                  )
                }
              />
              <button
                className="btn btn-ghost btn-sm class-reorder-handle"
                type="button"
                draggable={!busy}
                disabled={busy}
                aria-label={`${row.name || `${index}번 클래스`} 순서 이동. 현재 인덱스 ${index}`}
                title="드래그하거나 위아래 방향키로 이동"
                onDragStart={(event) => {
                  draggedClassIdRef.current = row.class_id;
                  setDraggedClassId(row.class_id);
                  setDragOverClassId(null);
                  event.dataTransfer.effectAllowed = "move";
                  event.dataTransfer.setData("text/plain", String(row.class_id));
                }}
                onDragEnd={() => {
                  draggedClassIdRef.current = null;
                  setDraggedClassId(null);
                  setDragOverClassId(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "ArrowUp") {
                    event.preventDefault();
                    moveClassToIndex(row.class_id, index - 1);
                  }
                  if (event.key === "ArrowDown") {
                    event.preventDefault();
                    moveClassToIndex(row.class_id, index + 1);
                  }
                }}
              ><Icon name="list" size={16} /></button>
            </div>
          ))}
        </div>
        <button
          className="btn btn-ghost btn-sm add-class-button"
          type="button"
          disabled={busy || rows.length >= 200}
          onClick={() => {
            if (busy || rows.length >= 200) return;
            const classId = nextDraftClassId.current--;
            setRows((current) => [...current, {
              class_id: classId,
              name: "",
              color: CLASS_COLOR_PRESETS[current.length % CLASS_COLOR_PRESETS.length].value,
            }]);
          }}
        ><Icon name="plus" size={14} /> 클래스 추가</button>
        {hasDuplicateName ? <div className="error-text" role="alert">이미 있는 클래스 이름입니다.</div> : null}
        {error ? <div className="error-text project-dialog-error" role="alert">{error}</div> : null}
        <div className="dialog-actions">
          <button className="btn btn-secondary" type="button" disabled={busy} onClick={onClose}>취소</button>
          <button
            className="btn btn-primary"
            type="button"
            disabled={busy || !hasChanges || hasBlankName || hasDuplicateName}
            onClick={() => void save()}
          >{busy ? "저장 중…" : "저장"}</button>
        </div>
      </section>
    </div>
  );
}
