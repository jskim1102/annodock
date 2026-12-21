import { type FormEvent, type ReactNode, useEffect, useRef, useState } from "react";

import {
  jobPolygonSamplePath,
  type ClassMappingTarget,
  type ClassResolutionChoice,
  type ClassResolutionPlan,
  type PolygonConversionAction,
  type PolygonConversionSample,
} from "../api/client";
import { openPolygonConversion } from "../utils/classResolutionPreferences";
import { AuthenticatedImage } from "./AuthenticatedImage";
import { Icon } from "./Icon";
import { SelectMenu } from "./SelectMenu";

interface ClassConflictResolutionPanelProps {
  jobId: number;
  plan: ClassResolutionPlan;
  initialChoices: Record<string, ClassMappingTarget>;
  initialPolygonChoice: PolygonConversionAction | null;
  busy: boolean;
  error: string | null;
  // 업로드 화면의 다른 단추(업로드 취소 등) — 이 줄 왼쪽에 놓아 단추 줄을 하나로 둔다 (v3 06)
  actionsStart?: ReactNode;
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
  busy,
  error,
  actionsStart,
  onSubmit,
}: ClassConflictResolutionPanelProps) {
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [choices, setChoices] = useState<Record<string, ClassMappingTarget>>(
    () => initialChoices,
  );
  // 다각형을 박스로 바꿀지는 사용자가 직접 고른다 — 기본값을 두지 않는다 (2026-12-07 사용자)
  const [polygonChoice, setPolygonChoice] = useState<PolygonConversionAction | null>(
    initialPolygonChoice,
  );
  const legacy = plan.version === undefined;
  const polygon = legacy ? null : openPolygonConversion(plan);
  const rows = plan.mappings ?? [];
  const options = [
    ...(plan.project_classes ?? []).map(({ class_id, name }) => ({
      value: String(class_id), label: `${class_id} ${name}`,
    })),
    { value: "add", label: "새 클래스로 추가" },
    { value: "drop", label: "가져오지 않음" },
  ];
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
    const resolutions: ClassResolutionChoice[] = rows.map((row) => ({
      key: row.key,
      ...(choices[row.key] ?? row.default),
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
              ? rows.length > 0
                ? "클래스 연결과 다각형 라벨 변환 확인이 필요합니다"
                : "다각형 라벨 변환 확인이 필요합니다"
              : "클래스 연결 확인이 필요합니다"}
          </h3>
          {rows.length > 0 ? (
            <p>
              업로드 클래스마다 연결할 프로젝트 클래스를 선택해 주세요.
              이번 업로드에서 클래스 구성이 같은 데이터셋에는 같은 선택이 적용됩니다.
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

      <form onSubmit={submit}>
        {rows.length > 0 ? (
          <div
            className="class-comparison-scroll"
            role="region"
            aria-labelledby="class-comparison-caption"
            tabIndex={0}
          >
            <table className="table class-comparison-table">
              <caption id="class-comparison-caption" className="sr-only">
                업로드 클래스별로 연결할 프로젝트 클래스 선택
              </caption>
              <thead>
                <tr>
                  <th scope="col">이번 업로드 클래스</th>
                  <th scope="col">프로젝트의 어느 클래스로</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => {
                  const target = choices[row.key] ?? row.default;
                  return (
                    <tr key={row.key}>
                      <td>
                        <span className="class-comparison-entry">
                          <span className="mono">{row.uploaded_class_id}</span>
                          <q>{row.uploaded_name}</q>
                        </span>
                      </td>
                      <td>
                        <SelectMenu
                          ariaLabel={`업로드 클래스 ${row.uploaded_class_id} ${row.uploaded_name} 연결 대상`}
                          options={options}
                          disabled={busy}
                          floating
                          value={target.action === "map" ? String(target.project_class_id) : target.action}
                          onChange={(value) => setChoices((current) => ({
                            ...current,
                            [row.key]: value === "add" || value === "drop"
                              ? { action: value }
                              : { action: "map", project_class_id: Number(value) },
                          }))}
                        />
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        ) : null}

        {polygon ? (
          <div className="class-conflict-list">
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
          </div>
        ) : null}

        {error ? <p className="class-resolution-error" role="alert">{error}</p> : null}
        <div className="class-resolution-actions">
          {actionsStart}
          <span>선택을 적용하기 전까지 업로드 처리가 일시 중지됩니다.</span>
          <button
            className="btn btn-primary"
            type="submit"
            disabled={
              busy
              || (!legacy && rows.length === 0 && polygon === null)
              || (polygon !== null && polygonChoice === null)
            }
          >
            {busy ? "적용 중…" : legacy ? "클래스 목록 다시 불러오기" : "선택대로 업로드 계속"}
          </button>
        </div>
      </form>
    </section>
  );
}
