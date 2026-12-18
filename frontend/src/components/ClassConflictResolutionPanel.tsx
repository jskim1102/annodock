import { type FormEvent, useEffect, useRef, useState } from "react";

import {
  jobPolygonSamplePath,
  type ClassResolutionAction,
  type ClassResolutionChoice,
  type ClassResolutionPlan,
  type PolygonConversionAction,
  type PolygonConversionSample,
} from "../api/client";
import { classComparisonRows, openPolygonConversion } from "../utils/classResolutionPreferences";
import { AuthenticatedImage } from "./AuthenticatedImage";
import { Icon } from "./Icon";

interface ClassConflictResolutionPanelProps {
  jobId: number;
  plan: ClassResolutionPlan;
  initialChoices: Record<string, ClassResolutionAction>;
  initialPolygonChoice: PolygonConversionAction | null;
  affectedDatasetCount: number;
  busy: boolean;
  error: string | null;
  onSubmit: (resolutions: ClassResolutionChoice[]) => void;
}

function pointList(points: number[]) {
  const pairs: string[] = [];
  for (let index = 0; index + 1 < points.length; index += 2) {
    pairs.push(`${points[index]},${points[index + 1]}`);
  }
  return pairs.join(" ");
}

// 객체 하나의 조각 전부를 감싸는 박스 — 서버가 변환할 때와 같은 규칙
function enclosingBox(parts: number[][]) {
  const xs = parts.flatMap((points) => points.filter((_, index) => index % 2 === 0));
  const ys = parts.flatMap((points) => points.filter((_, index) => index % 2 === 1));
  const left = Math.min(...xs);
  const top = Math.min(...ys);
  return {
    x: left,
    y: top,
    width: Math.max(...xs) - left,
    height: Math.max(...ys) - top,
  };
}

// 같은 샘플 이미지 위에 올린 다각형(polygon) 또는 변환 뒤의 박스(box)를 그린다
function PolygonSamplePreview({
  resourcePath,
  sample,
  shape,
}: {
  resourcePath: string | null;
  sample: PolygonConversionSample;
  shape: "polygon" | "box";
}) {
  return (
    <div className="polygon-sample-frame">
      {resourcePath
        ? <AuthenticatedImage resourcePath={resourcePath} alt="" />
        : <div className="polygon-sample-blank" />}
      <svg viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
        {sample.objects.map((parts, objectIndex) => (
          shape === "polygon"
            ? parts.map((points, partIndex) => (
              <polygon key={`${objectIndex}-${partIndex}`} points={pointList(points)} />
            ))
            : parts.length > 0
              ? <rect key={objectIndex} {...enclosingBox(parts)} />
              : null
        ))}
      </svg>
    </div>
  );
}

export function ClassConflictResolutionPanel({
  jobId,
  plan,
  initialChoices,
  initialPolygonChoice,
  affectedDatasetCount,
  busy,
  error,
  onSubmit,
}: ClassConflictResolutionPanelProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [choices, setChoices] = useState<Record<string, ClassResolutionAction>>(
    () => initialChoices,
  );
  // 다각형을 박스로 바꿀지는 사용자가 직접 고른다 — 기본값을 두지 않는다 (2026-12-07 사용자)
  const [polygonChoice, setPolygonChoice] = useState<PolygonConversionAction | null>(
    initialPolygonChoice,
  );
  const polygon = openPolygonConversion(plan);
  const hasConflicts = plan.conflicts.length > 0;
  const comparisonRows = classComparisonRows(plan);
  const sample = polygon?.sample ?? null;
  const samplePath = sample?.has_image ? jobPolygonSamplePath(jobId, plan.revision) : null;

  useEffect(() => {
    setChoices(initialChoices);
    setPolygonChoice(initialPolygonChoice);
    headingRef.current?.focus();
  }, [plan.revision]);

  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (polygon && polygonChoice === null) return;
    const resolutions: ClassResolutionChoice[] = plan.conflicts.map((conflict) => ({
      key: conflict.key,
      action: choices[conflict.key] ?? "use_project",
    }));
    if (polygon && polygonChoice !== null) {
      resolutions.push({ key: polygon.key, action: polygonChoice });
    }
    onSubmit(resolutions);
  };

  return (
    <section
      className="class-resolution-panel"
      aria-labelledby="class-resolution-title"
      aria-live="polite"
    >
      <div className="class-resolution-heading">
        <Icon name="warning" size={20} />
        <div>
          <h3 id="class-resolution-title" ref={headingRef} tabIndex={-1}>
            {polygon
              ? hasConflicts
                ? "클래스 명칭과 다각형 라벨 변환 확인이 필요합니다"
                : "다각형 라벨 변환 확인이 필요합니다"
              : "클래스 명칭 확인이 필요합니다"}
          </h3>
          {hasConflicts ? (
            <p>
              프로젝트와 업로드 데이터셋의 클래스명이 다릅니다. 각 클래스에 사용할
              이름을 선택하면 같은 업로드 작업을 이어서 처리합니다. 이번 업로드의
              같은 클래스명 차이에는 선택이 자동으로 적용됩니다.
            </p>
          ) : null}
          {polygon ? (
            <p>
              박스 프로젝트에 다각형 라벨이 올라왔습니다. 박스로 변환할지 선택하면
              같은 업로드 작업을 이어서 처리합니다. 이번 업로드의 다른 묶음에도
              같은 선택이 적용됩니다.
            </p>
          ) : null}
        </div>
      </div>

      {comparisonRows ? (
        <div
          className="class-comparison-scroll"
          role="region"
          aria-labelledby="class-comparison-caption"
          tabIndex={0}
        >
          <table className="table class-comparison-table">
            <caption id="class-comparison-caption" className="sr-only">
              프로젝트 클래스와 이번 업로드 클래스 (같은 번호끼리 한 줄)
            </caption>
            <thead>
              <tr>
                <th scope="col">프로젝트 클래스 (기존)</th>
                <th scope="col" className="class-comparison-mark">
                  <span className="sr-only">이름 비교</span>
                </th>
                <th scope="col">이번 업로드 클래스</th>
              </tr>
            </thead>
            <tbody>
              {comparisonRows.map((row) => (
                <tr key={row.class_id}>
                  <td>
                    {row.project_name === null ? (
                      <span className="class-comparison-empty">(없음)</span>
                    ) : (
                      <span className="class-comparison-entry">
                        <span className="mono">{row.class_id}</span>
                        <span>{row.project_name}</span>
                      </span>
                    )}
                  </td>
                  <td className="class-comparison-mark">
                    {row.mismatch ? (
                      <>
                        <span aria-hidden="true">≠</span>
                        <span className="sr-only">이름 다름</span>
                      </>
                    ) : null}
                  </td>
                  <td>
                    {row.uploaded_name === null ? (
                      <span className="class-comparison-empty">(없음)</span>
                    ) : (
                      // 업로드 이름은 받은 글자 그대로 — 따옴표는 <q> 가 붙인다
                      <span className="class-comparison-entry">
                        <span className="mono">{row.class_id}</span>
                        <q>{row.uploaded_name}</q>
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      <form onSubmit={submit}>
        <div className="class-conflict-list">
          {polygon ? (
            <fieldset className="class-conflict-item polygon-conversion" disabled={busy}>
              <legend>다각형 라벨을 박스로 변환할까요?</legend>
              <p className="class-conflict-source">
                다각형 라벨 {polygon.objects.toLocaleString()}개
                (라벨 파일 {polygon.files.toLocaleString()}개)가 있습니다.
                변환하면 다각형마다 그 다각형을 감싸는 박스 하나로 저장합니다.
              </p>
              {sample ? (
                <>
                  <div className="polygon-conversion-samples">
                    <figure>
                      <PolygonSamplePreview resourcePath={samplePath} sample={sample} shape="polygon" />
                      <figcaption>올린 라벨 (다각형)</figcaption>
                    </figure>
                    <Icon name="chevron-right" size={18} />
                    <figure>
                      <PolygonSamplePreview resourcePath={samplePath} sample={sample} shape="box" />
                      <figcaption>변환 후 (박스)</figcaption>
                    </figure>
                  </div>
                  <p className="polygon-conversion-file">
                    샘플 <span className="mono">{sample.image_path}</span>
                  </p>
                </>
              ) : null}

              <div className="class-resolution-options">
                <label className="class-resolution-option">
                  <input
                    type="radio"
                    name="polygon-conversion"
                    value="convert"
                    checked={polygonChoice === "convert"}
                    onChange={() => setPolygonChoice("convert")}
                  />
                  <span>
                    <strong>박스로 변환</strong>
                    <small>다각형을 감싸는 박스로 바꿔서 올립니다.</small>
                  </span>
                </label>
                <label className="class-resolution-option">
                  <input
                    type="radio"
                    name="polygon-conversion"
                    value="skip"
                    checked={polygonChoice === "skip"}
                    onChange={() => setPolygonChoice("skip")}
                  />
                  <span>
                    <strong>변환하지 않음</strong>
                    <small>
                      다각형 라벨은 제외하고 이미지는 그대로 올립니다.
                      YOLO · LabelMe 는 다각형이 든 라벨 파일 전체를 제외합니다.
                    </small>
                  </span>
                </label>
              </div>
            </fieldset>
          ) : null}
          {plan.conflicts.map((conflict, index) => {
            const groupName = `class-conflict-${index}`;
            const warningId = `${groupName}-project-warning`;
            return (
              <fieldset className="class-conflict-item" disabled={busy} key={conflict.key}>
                <legend>클래스 ID {conflict.class_id} 명칭 선택</legend>
                <p className="class-conflict-source">
                  업로드 파일 <span className="mono">{conflict.source_path}</span>
                </p>
                <div className="class-conflict-comparison" aria-label="클래스명 비교">
                  <div>
                    <span>프로젝트 클래스명</span>
                    <strong>{conflict.project_name}</strong>
                  </div>
                  <Icon name="chevron-right" size={18} />
                  <div>
                    <span>업로드 클래스명</span>
                    <strong>{conflict.uploaded_name}</strong>
                  </div>
                </div>

                <div className="class-resolution-options">
                  <label className="class-resolution-option">
                    <input
                      type="radio"
                      name={groupName}
                      value="use_project"
                      checked={(choices[conflict.key] ?? "use_project") === "use_project"}
                      onChange={() => setChoices((current) => ({
                        ...current,
                        [conflict.key]: "use_project",
                      }))}
                    />
                    <span>
                      <strong>업로드 클래스명 수정</strong>
                      <small>
                        프로젝트 클래스명을 기준으로 이 데이터셋에만 적용
                        <b>{conflict.uploaded_name} → {conflict.project_name}</b>
                      </small>
                    </span>
                  </label>
                  <label className="class-resolution-option">
                    <input
                      type="radio"
                      name={groupName}
                      value="use_upload"
                      checked={choices[conflict.key] === "use_upload"}
                      aria-describedby={warningId}
                      onChange={() => setChoices((current) => ({
                        ...current,
                        [conflict.key]: "use_upload",
                      }))}
                    />
                    <span>
                      <strong>프로젝트 클래스명 수정</strong>
                      <small>
                        업로드 클래스명으로 프로젝트 기준을 변경
                        <b>{conflict.project_name} → {conflict.uploaded_name}</b>
                      </small>
                      <em className="class-resolution-warning" id={warningId}>
                        기존 데이터셋 {affectedDatasetCount.toLocaleString()}개에도 적용됩니다.
                      </em>
                    </span>
                  </label>
                </div>
              </fieldset>
            );
          })}
        </div>

        {error ? <p className="class-resolution-error" role="alert">{error}</p> : null}
        <div className="class-resolution-actions">
          <span>선택을 적용하기 전까지 업로드 처리가 일시 중지됩니다.</span>
          <button
            className="btn btn-primary"
            type="submit"
            disabled={
              busy
              || (!hasConflicts && polygon === null)
              || (polygon !== null && polygonChoice === null)
            }
          >
            {busy ? "적용 중…" : polygon ? "선택대로 업로드 계속" : "선택한 이름으로 업로드 계속"}
          </button>
        </div>
      </form>
    </section>
  );
}
