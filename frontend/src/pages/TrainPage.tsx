import { useWorkspace } from "../store/workspace";
import { type FormEvent, useEffect, useRef, useState } from "react";

import {
  getProjectClassImageCounts,
  type ProjectClassImageCount,
} from "../api/client";
import {
  getModels,
  getTrainingInputs,
  type TrainingInputs,
  getTrainingRecommendation,
  startTraining,
  type ModelPreset,
  type TrainingRecommendation,
  type TrainingOptimizer,
} from "../api/training";
import { AppShell, BreadcrumbLink } from "../components/AppShell";
import { Icon } from "../components/Icon";
import { SelectMenu } from "../components/SelectMenu";
import { appHref, followAppLink, navigateWithinApp } from "../navigation";
import {
  hasTrainingFormNumericErrors,
  validateTrainingFormNumericValues,
  type TrainingFormNumericErrors,
  type TrainingNumericField,
} from "../utils/trainingFormValidation";
import { getRecommendedRatios, splitPreviewCounts } from "../utils/trainingRatios";
import { RTX_3090_TRAINING_DEFAULTS } from "../utils/trainingArguments";

type TrainingDataset = TrainingInputs["datasets"][number];

type SplitKey = "train" | "valid" | "test";

const RATIO_FIELD_BY_KEY: Record<SplitKey, TrainingNumericField> = {
  train: "trainRatio",
  valid: "validRatio",
  test: "testRatio",
};

const NO_EXTRA_DATASETS: number[] = [];

export function TrainPage({ datasetId, extraDatasetIds = NO_EXTRA_DATASETS }: { datasetId: number; extraDatasetIds?: number[] }) {
  const { active } = useWorkspace();
  const canManage = active?.role === "admin" || active?.role === "owner";
  const [dataset, setDataset] = useState<TrainingDataset | null>(null);
  // 함께 학습할 나머지 데이터셋. 학습용 데이터셋은 따로 만들지 않는다 — 서버가 run 안에서만 합친다.
  const [extraDatasets, setExtraDatasets] = useState<TrainingDataset[]>([]);
  const extraKey = extraDatasetIds.join(",");
  const [labelType, setLabelType] = useState<"bbox" | "polygon" | null>(null);
  const [classImageCounts, setClassImageCounts] = useState<ProjectClassImageCount[]>([]);
  const [classImageCountsLoading, setClassImageCountsLoading] = useState(true);
  const [classImageCountsError, setClassImageCountsError] = useState<string | null>(null);
  const [models, setModels] = useState<ModelPreset[]>([]);
  const [weights, setWeights] = useState("");
  const [splitMode, setSplitMode] = useState<"2way" | "3way">("3way");
  const [ratioInputs, setRatioInputs] = useState({ train: "70", valid: "20", test: "10" });
  const [excludeUnlabeledImages, setExcludeUnlabeledImages] = useState<boolean>(RTX_3090_TRAINING_DEFAULTS.exclude_unlabeled_images);
  const [includeUnlabeledImagesInTest, setIncludeUnlabeledImagesInTest] = useState<boolean>(RTX_3090_TRAINING_DEFAULTS.include_unlabeled_images_in_test);
  const [epochs, setEpochs] = useState(String(RTX_3090_TRAINING_DEFAULTS.epochs));
  const [imgsz, setImgsz] = useState(String(RTX_3090_TRAINING_DEFAULTS.imgsz));
  const [batch, setBatch] = useState(String(RTX_3090_TRAINING_DEFAULTS.batch));
  const [optimizer, setOptimizer] = useState<TrainingOptimizer>(RTX_3090_TRAINING_DEFAULTS.optimizer);
  const [lr0, setLr0] = useState(String(RTX_3090_TRAINING_DEFAULTS.lr0));
  const [lrf, setLrf] = useState(String(RTX_3090_TRAINING_DEFAULTS.lrf));
  const [warmupEpochs, setWarmupEpochs] = useState(String(RTX_3090_TRAINING_DEFAULTS.warmup_epochs));
  const [cosLr, setCosLr] = useState<boolean>(RTX_3090_TRAINING_DEFAULTS.cos_lr);
  const [patience, setPatience] = useState(String(RTX_3090_TRAINING_DEFAULTS.patience));
  const [augment, setAugment] = useState<boolean>(RTX_3090_TRAINING_DEFAULTS.augment);
  const [mosaic, setMosaic] = useState(String(RTX_3090_TRAINING_DEFAULTS.mosaic));
  const [mixup, setMixup] = useState(String(RTX_3090_TRAINING_DEFAULTS.mixup));
  const [hsvH, setHsvH] = useState(String(RTX_3090_TRAINING_DEFAULTS.hsv_h));
  const [hsvS, setHsvS] = useState(String(RTX_3090_TRAINING_DEFAULTS.hsv_s));
  const [hsvV, setHsvV] = useState(String(RTX_3090_TRAINING_DEFAULTS.hsv_v));
  const [fliplr, setFliplr] = useState(String(RTX_3090_TRAINING_DEFAULTS.fliplr));
  const [scale, setScale] = useState(String(RTX_3090_TRAINING_DEFAULTS.scale));
  const [translate, setTranslate] = useState(String(RTX_3090_TRAINING_DEFAULTS.translate));
  const [workers, setWorkers] = useState(String(RTX_3090_TRAINING_DEFAULTS.workers));
  const [cache, setCache] = useState<"none" | "ram" | "disk">(RTX_3090_TRAINING_DEFAULTS.cache);
  const [amp, setAmp] = useState<boolean>(RTX_3090_TRAINING_DEFAULTS.amp);
  const [compile, setCompile] = useState<boolean>(RTX_3090_TRAINING_DEFAULTS.compile);
  const [deterministic, setDeterministic] = useState<boolean>(RTX_3090_TRAINING_DEFAULTS.deterministic);
  const [savePeriod, setSavePeriod] = useState(String(RTX_3090_TRAINING_DEFAULTS.save_period));
  const [seed, setSeed] = useState("");
  const [multiScale, setMultiScale] = useState(String(RTX_3090_TRAINING_DEFAULTS.multi_scale));
  const [fieldErrors, setFieldErrors] = useState<TrainingFormNumericErrors>({});
  const [error, setError] = useState<string | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [runId, setRunId] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [recommendation, setRecommendation] = useState<TrainingRecommendation | null>(null);
  const [recommendationLoading, setRecommendationLoading] = useState(false);
  const [recommendationError, setRecommendationError] = useState<string | null>(null);

  const [setupError, setSetupError] = useState<string | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [retryRecommendation, setRetryRecommendation] = useState(0);
  const [classRetry, setClassRetry] = useState(0);
  const [projectId, setProjectId] = useState<number | null>(null);
  const starting = useRef(false);
  const manualSettings = useRef(false);
  const [customized, setCustomized] = useState(false);
  const recommendedFor = useRef("");
  const firstRecommendation = useRef(true);
  const markCustomized = () => {
    manualSettings.current = true;
    setCustomized(true);
  };

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setSetupError(null);
    setDataset(null);
    setExtraDatasets([]);
    setProjectId(null);
    setLabelType(null);
    setModels([]);
    setWeights("");
    setRecommendation(null);
    setRecommendationError(null);
    setError(null);
    setRunId(null);
    setWarnings([]);
    firstRecommendation.current = true;
    recommendedFor.current = "";
    if (!canManage) return;
    if (extraDatasetIds.length > 199) {
      setSetupError("데이터셋은 최대 200개까지 함께 학습할 수 있습니다.");
      return;
    }
    void getTrainingInputs(datasetId, extraDatasetIds, signal).then(async inputs => {
      if (signal.aborted) return;
      const [detail, ...extras] = inputs.datasets;
      setDataset(detail);
      setExtraDatasets(extras);
      setProjectId(inputs.project_id);
      const type = inputs.label_type;
      setLabelType(type);
      const presets = await getModels(type, signal);
      if (signal.aborted) return;
      if (presets.length === 0) throw new Error("사용 가능한 모델이 없습니다.");
      setModels(presets);
      const defaultWeights = type === "polygon" ? "yolo26s-seg.pt" : "yolo26s.pt";
      setWeights(presets.find(model => model.name === defaultWeights)?.name ?? presets[0].name);
    }).catch((reason: unknown) => {
      if (!signal.aborted) setSetupError(reason instanceof Error ? reason.message : "학습 설정을 불러오지 못했습니다.");
    });
    return () => controller.abort();
  }, [canManage, datasetId, extraKey, loadAttempt]);

  useEffect(() => {
    setClassImageCounts([]);
    setClassImageCountsLoading(true);
    setClassImageCountsError(null);
    if (!canManage || projectId === null || dataset?.id !== datasetId) return;
    const controller = new AbortController();
    const { signal } = controller;
    void getProjectClassImageCounts(projectId, [datasetId, ...extraDatasetIds], signal)
      .then(result => { if (!signal.aborted) setClassImageCounts(result.items); })
      .catch((reason: unknown) => {
        if (!signal.aborted) setClassImageCountsError(reason instanceof Error
          ? reason.message : "클래스별 이미지 수를 불러오지 못했습니다.");
      })
      .finally(() => { if (!signal.aborted) setClassImageCountsLoading(false); });
    return () => controller.abort();
  }, [canManage, projectId, dataset?.id, datasetId, extraKey, classRetry]);

  const applyRecommendation = (next: TrainingRecommendation) => {
    manualSettings.current = false;
    setCustomized(false);
    recommendedFor.current = recommendationKey(next.imgsz);
    setEpochs(String(next.epochs));
    setImgsz(String(next.imgsz));
    setBatch(String(next.batch));
    setOptimizer(next.optimizer);
    setLr0(String(next.lr0));
    setWarmupEpochs(String(next.warmup_epochs));
    setPatience(String(next.patience));
    setMosaic(String(next.mosaic));
    setMixup(String(next.mixup));
    setScale(String(next.scale));
    setAmp(next.amp);
    setCompile(next.compile);
    setFieldErrors({});
  };

  const ratios = {
    train: Number(ratioInputs.train),
    valid: Number(ratioInputs.valid),
    test: Number(ratioInputs.test),
  };
  const requestedSize = Number(imgsz);
  const requestedScale = Number(multiScale);
  const trainRatio = ratios.train / 100;
  const recommendationKey = (size: number) => JSON.stringify([datasetId, extraKey, weights, size,
    requestedScale, trainRatio, excludeUnlabeledImages, includeUnlabeledImagesInTest, retryRecommendation]);
  const currentKey = recommendationKey(requestedSize);
  const validRecommendation = Number.isInteger(requestedSize) && requestedSize > 0
    && multiScale.trim() !== "" && requestedScale >= 0 && requestedScale <= 1
    && trainRatio > 0 && trainRatio <= 1;

  useEffect(() => {
    if (!canManage || !dataset || dataset.id !== datasetId || !weights || !validRecommendation || runId !== null) {
      setRecommendationError(null);
      setRecommendationLoading(false);
      return;
    }
    // Applying a new image size should not trigger a second scan of all annotations.
    if (recommendedFor.current === currentKey) {
      setRecommendationError(null);
      setRecommendationLoading(false);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    const request = async () => {
      try {
        const next = await getTrainingRecommendation(datasetId, {
          weights, imgsz: requestedSize, multiScale: requestedScale, trainRatio,
          excludeUnlabeledImages, includeUnlabeledImagesInTest, extraDatasetIds,
        }, signal);
        if (signal.aborted) return;
        recommendedFor.current = currentKey;
        setRecommendation(next);
        if (!manualSettings.current && !starting.current) applyRecommendation(next);
      } catch (reason: unknown) {
        if (!signal.aborted) setRecommendationError(reason instanceof Error
          ? reason.message : "추천값을 계산하지 못했습니다.");
      } finally {
        if (!signal.aborted) setRecommendationLoading(false);
      }
    };
    setRecommendationLoading(true);
    setRecommendationError(null);
    let timer: number | undefined;
    if (firstRecommendation.current) {
      firstRecommendation.current = false;
      void request();
    } else {
      timer = window.setTimeout(() => void request(), 300);
    }
    return () => {
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [canManage, dataset, datasetId, extraKey, weights, excludeUnlabeledImages, includeUnlabeledImagesInTest,
    currentKey, validRecommendation, runId]);

  const totalImages = (dataset?.image_count ?? 0)
    + extraDatasets.reduce((sum, extra) => sum + extra.image_count, 0);
  const datasetLabel = dataset === null
    ? null
    : extraDatasets.length > 0 ? `${dataset.name} 외 ${extraDatasets.length}개` : dataset.name;
  const eligibleImages = (
    excludeUnlabeledImages
      ? recommendation?.labeled_images ?? totalImages
      : totalImages
  );
  const unlabeledTestImages = includeUnlabeledImagesInTest
    ? recommendation?.unlabeled_images ?? 0
    : 0;
  const selectedTotal = excludeUnlabeledImages && !includeUnlabeledImagesInTest
    ? eligibleImages
    : totalImages;
  const enteredTotal = ratios.train + ratios.valid + (splitMode === "3way" ? ratios.test : 0);
  const ratioTotal = Math.abs(enteredTotal - 100) <= 1e-7 ? 100 : enteredTotal;
  const splitKeys: SplitKey[] = splitMode === "3way" ? ["train", "valid", "test"] : ["train", "valid"];
  const recommendedRatios = getRecommendedRatios(ratios.train, ratios.valid, splitMode);
  const recommendedRatioText = recommendedRatios === null
    ? "train과 valid의 합을 100 이하로 입력하세요"
    : splitMode === "2way"
      ? `train ${recommendedRatios.train} · valid ${recommendedRatios.valid}`
      : `train ${recommendedRatios.train} · valid ${recommendedRatios.valid} · test ${recommendedRatios.test}`;
  const ratioGap = 100 - ratioTotal;
  const ratioStatusText = ratioGap === 0
    ? "현재 합 100"
    : ratioGap > 0
      ? `현재 합 ${ratioTotal} · ${ratioGap} 더 필요`
      : `현재 합 ${ratioTotal} · ${Math.abs(ratioGap)} 줄이기`;
  const countsKnown = dataset !== null && (!excludeUnlabeledImages || recommendation !== null);
  const counts = countsKnown ? splitPreviewCounts(eligibleImages, ratios, unlabeledTestImages) : null;

  const setMode = (mode: "2way" | "3way") => {
    setSplitMode(mode);
    if (mode === "2way") setIncludeUnlabeledImagesInTest(false);
    setRatioInputs(mode === "2way"
      ? { train: "80", valid: "20", test: "0" }
      : { train: "70", valid: "20", test: "10" });
    setFieldErrors((current) => {
      const next = { ...current };
      delete next.trainRatio;
      delete next.validRatio;
      delete next.testRatio;
      return next;
    });
    setError(null);
  };

  const clearFieldError = (field: TrainingNumericField) => {
    if (!field.endsWith("Ratio")) markCustomized();
    setFieldErrors((current) => {
      if (!current[field]) return current;
      const next = { ...current };
      delete next[field];
      return next;
    });
  };

  const numericInputProps = (field: TrainingNumericField, invalid = false) => {
    const message = fieldErrors[field];
    return {
      className: `input${message || invalid ? " is-error" : ""}`,
      "aria-invalid": message ? true : undefined,
      "aria-describedby": message ? `${field}-error` : undefined,
    };
  };

  const numericFieldError = (field: TrainingNumericField) => {
    const message = fieldErrors[field];
    return message
      ? <div className="error-text" id={`${field}-error`} role="alert">{message}</div>
      : null;
  };

  const waitingForDefaults = recommendationLoading && !customized;
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const form = event.currentTarget;
    if (!canManage || starting.current || runId !== null || dataset?.id !== datasetId
      || waitingForDefaults || !models.length) return;
    const numericErrors = validateTrainingFormNumericValues({
      trainRatio: ratioInputs.train,
      validRatio: ratioInputs.valid,
      testRatio: ratioInputs.test,
      epochs,
      imgsz,
      batch,
      lr0,
      lrf,
      warmupEpochs,
      patience,
      mosaic,
      mixup,
      hsvH,
      hsvS,
      hsvV,
      fliplr,
      scale,
      translate,
      workers,
      savePeriod,
      multiScale,
      seed,
    });
    setFieldErrors(numericErrors);
    if (hasTrainingFormNumericErrors(numericErrors)) {
      setError("표시된 숫자 입력값을 확인하세요.");
      return;
    }
    if (ratioTotal !== 100) {
      setError(`분할 비율의 합은 100이어야 합니다. 현재 ${ratioTotal}입니다.`);
      return;
    }
    if (ratios.train <= 0 || ratios.valid <= 0 || (countsKnown && (
      eligibleImages * (ratios.train / 100) < 1 || eligibleImages * (ratios.valid / 100) < 1
    ))) {
      setError("train과 valid에 각각 최소 1장이 배정되도록 분할 비율을 조정하세요.");
      return;
    }
    if (!weights) {
      setError("사용할 preset을 선택하세요.");
      return;
    }
    if (compile && Number(multiScale) > 0) {
      setError("Compile과 Multi-scale은 동시에 사용할 수 없습니다.");
      return;
    }
    starting.current = true;
    setSubmitting(true);
    setError(null);
    setWarnings([]);
    setRunId(null);
    try {
      const parsedSeed = seed.trim() === "" ? undefined : Number(seed);
      const result = await startTraining(datasetId, {
        weights,
        epochs: Number(epochs),
        imgsz: Number(imgsz),
        batch: Number(batch),
        device: 0,
        optimizer,
        lr0: Number(lr0),
        lrf: Number(lrf),
        warmup_epochs: Number(warmupEpochs),
        cos_lr: cosLr,
        patience: Number(patience),
        augment,
        mosaic: Number(mosaic),
        mixup: Number(mixup),
        copy_paste: 0,
        close_mosaic: RTX_3090_TRAINING_DEFAULTS.close_mosaic,
        hsv_h: Number(hsvH),
        hsv_s: Number(hsvS),
        hsv_v: Number(hsvV),
        fliplr: Number(fliplr),
        scale: Number(scale),
        translate: Number(translate),
        workers: Number(workers),
        cache,
        amp,
        compile,
        deterministic,
        save_period: Number(savePeriod),
        multi_scale: Number(multiScale),
        exclude_unlabeled_images: excludeUnlabeledImages,
        include_unlabeled_images_in_test: includeUnlabeledImagesInTest,
        split_mode: splitMode,
        ratios: Object.fromEntries(splitKeys.map((key) => [key, ratios[key] / 100])),
        ...(parsedSeed === undefined ? {} : { seed: parsedSeed }),
        ...(extraDatasetIds.length === 0 ? {} : { extra_dataset_ids: extraDatasetIds }),
      });
      if (!form.isConnected) return;
      setWarnings(result.warnings);
      setRunId(result.run_id);
      if (result.warnings.length === 0) navigateWithinApp(appHref(`/runs/${result.run_id}`));
    } catch (reason: unknown) {
      setError(reason instanceof Error ? reason.message : "학습을 시작하지 못했습니다.");
    } finally {
      starting.current = false;
      setSubmitting(false);
    }
  };

  if (!canManage) return <AppShell active="projects" breadcrumb="학습"><p className="banner-info">관리자 이상만 학습을 시작할 수 있어요</p></AppShell>;

  if (setupError) return (
    <AppShell active="projects" breadcrumb="학습">
      <p className="training-error" role="alert">{setupError}</p>
      {extraDatasetIds.length <= 199 ? <button className="btn btn-secondary" type="button"
        onClick={() => setLoadAttempt(value => value + 1)}>다시 시도</button> : null}
      <a className="btn btn-ghost" onClick={followAppLink} href={appHref("/projects")}>프로젝트로 돌아가기</a>
    </AppShell>
  );

  return (
    <AppShell
      active="projects"
      breadcrumb={<><BreadcrumbLink href="/projects">프로젝트</BreadcrumbLink><span>/</span><BreadcrumbLink href="/projects">{datasetLabel ?? `데이터셋 ${datasetId}`}</BreadcrumbLink><span>/</span><strong>학습</strong></>}
    >
      <h1 className="page-title">학습 설정</h1>
      <form noValidate onSubmit={(event) => void submit(event)}>
        <div className="training-layout">
          <section className="card training-form-card">
            <div className="field">
              <label className="training-section-label" htmlFor="run-name">run</label>
              <input className="input" id="run-name" value={datasetLabel ? `${datasetLabel} · 자동 생성` : "자동 생성"} disabled readOnly />
            </div>
            <div className="field">
              <span className="field-label training-section-label">분할</span>
              <div className="seg">
                <button className="seg-opt" type="button" aria-pressed={splitMode === "2way"} onClick={() => setMode("2way")}>2-way · train/valid</button>
                <button className="seg-opt" type="button" aria-pressed={splitMode === "3way"} onClick={() => setMode("3way")}>3-way · train/valid/test</button>
              </div>
              <div className={`ratio-grid ratio-${splitMode}`}>
                {splitKeys.map((key) => {
                  const field = RATIO_FIELD_BY_KEY[key];
                  return (
                    <label key={key}>
                      <span className="sr-only">{key} %</span>
                      <input
                        {...numericInputProps(field, ratioTotal !== 100)}
                        data-numeric
                        type="number"
                        min="0"
                        max="100"
                        value={ratioInputs[key]}
                        aria-label={`${key} %`}
                        onChange={(event) => {
                          setRatioInputs((current) => ({ ...current, [key]: event.target.value }));
                          clearFieldError(field);
                        }}
                      />
                      {numericFieldError(field)}
                    </label>
                  );
                })}
              </div>
              <div className={`split-ratio-guidance${ratioGap === 0 ? "" : " is-warning"}`}>
                <span>권장값 · {recommendedRatioText}</span>
                <span>{ratioStatusText}</span>
              </div>
              <div className="training-option-list training-data-options">
                <label
                  className={`training-data-option${excludeUnlabeledImages ? " is-selected" : ""}`}
                  htmlFor="exclude-unlabeled-images"
                >
                  <input
                    className="training-data-checkbox"
                    id="exclude-unlabeled-images"
                    type="checkbox"
                    checked={excludeUnlabeledImages}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setExcludeUnlabeledImages(checked);
                      if (!checked) setIncludeUnlabeledImagesInTest(false);
                    }}
                  />
                  <span className="training-data-option-copy">
                    <span className="training-data-option-title">
                      <b>라벨 없는 이미지 제외</b>
                    </span>
                    <small>
                      라벨 소스와 bbox가 없는 이미지를 제외하고 나머지만 분할합니다.
                    </small>
                  </span>
                </label>
                <label
                  className={`training-data-option${includeUnlabeledImagesInTest ? " is-selected" : ""}${splitMode !== "3way" || !excludeUnlabeledImages ? " is-disabled" : ""}`}
                  htmlFor="include-unlabeled-images-in-test"
                >
                  <input
                    className="training-data-checkbox"
                    id="include-unlabeled-images-in-test"
                    type="checkbox"
                    checked={includeUnlabeledImagesInTest}
                    disabled={splitMode !== "3way" || !excludeUnlabeledImages}
                    onChange={(event) => setIncludeUnlabeledImagesInTest(event.target.checked)}
                  />
                  <span className="training-data-option-copy">
                    <span className="training-data-option-title">
                      <b>라벨 없는 이미지 test에 포함</b>
                      <span className="training-data-option-badge">3-way 전용</span>
                    </span>
                    <small>
                      제외된 라벨 없는 이미지를 test에만 추가합니다.
                    </small>
                  </span>
                </label>
              </div>
            </div>
            <div className="field">
              <label className="training-section-label" htmlFor="preset">Model</label>
              <SelectMenu
                id="preset"
                value={weights}
                options={models.map((model) => ({
                  value: model.name,
                  label: `${model.name.replace(".pt", "")}${model.size_mb === null ? "" : ` · ${model.size_mb.toFixed(1)} MB`}`,
                }))}
                onChange={setWeights}
              />
            </div>
            <div className="recommendation-title-row">
              <h2 className="training-section-label training-parameter-title">기본 파라미터</h2>
              <button
                className="btn btn-secondary btn-sm"
                type="button"
                disabled={!dataset || !weights || !validRecommendation || recommendationLoading || submitting || runId !== null}
                onClick={() => {
                  if (recommendation && recommendedFor.current === currentKey) applyRecommendation(recommendation);
                  else setRetryRecommendation(value => value + 1);
                }}
              >
                {recommendationLoading ? "계산 중…" : "RTX 3090 추천값 적용"}
              </button>
            </div>
            {recommendation && recommendedFor.current === currentKey && validRecommendation ? (
              <div className="training-recommendation" role="status">
                <strong>{customized ? "추천값 · 직접 입력한 설정 유지" : "추천 적용됨"}</strong>
                <span>
                  {includeUnlabeledImagesInTest
                    ? `라벨 없는 이미지 ${recommendation.unlabeled_images.toLocaleString()}장 test 전용 · `
                    : excludeUnlabeledImages
                      ? `라벨 없는 이미지 ${recommendation.unlabeled_images.toLocaleString()}장 제외 · `
                      : ""}train {recommendation.train_images.toLocaleString()}장 · 작은 객체 {(recommendation.small_object_ratio * 100).toFixed(1)}% · 최대 해상도 {recommendation.effective_max_imgsz} · batch {recommendation.batch}
                </span>
              </div>
            ) : null}
            {recommendationError ? <p className="training-recommendation-error" role="alert">{recommendationError}</p> : null}
            <div className="two-field-grid">
              <div className="field"><label htmlFor="epochs">epochs</label><input {...numericInputProps("epochs")} id="epochs" data-numeric required type="number" min="1" value={epochs} onChange={(event) => { setEpochs(event.target.value); clearFieldError("epochs"); }} />{numericFieldError("epochs")}</div>
              <div className="field"><label htmlFor="imgsz">imgsz</label><input {...numericInputProps("imgsz")} id="imgsz" data-numeric required type="number" min="1" value={imgsz} onChange={(event) => { setImgsz(event.target.value); clearFieldError("imgsz"); }} />{numericFieldError("imgsz")}</div>
            </div>
            <div className="two-field-grid">
              <div className="field"><label htmlFor="batch">batch</label><input {...numericInputProps("batch")} id="batch" data-numeric required type="number" min="-1" value={batch} onChange={(event) => { setBatch(event.target.value); clearFieldError("batch"); }} />{numericFieldError("batch")}<div className="hint">{Number(batch) === -1 ? "-1 = 학습 시작 때 GPU 메모리를 재서 자동으로 정함" : "모델·최대 해상도 기준 RTX 3090 권장값"}</div></div>
            </div>
            <div className="training-parameter-sections">
              <section className="training-parameter-section">
                <h2 className="training-section-label training-parameter-title">최적화 파라미터</h2>
                <div className="training-parameter-panel">
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="optimizer">optimizer</label><SelectMenu id="optimizer" value={optimizer} options={["AdamW", "Adam", "Adamax", "NAdam", "RAdam", "RMSProp", "SGD", "MuSGD", "auto"].map((item) => ({ value: item, label: item }))} onChange={(nextValue) => { markCustomized(); setOptimizer(nextValue as TrainingOptimizer); }} /></div>
                    <div className="field"><label htmlFor="lr0">lr0</label><input {...numericInputProps("lr0")} id="lr0" data-numeric required type="number" min="0.000001" max="1" step="any" value={lr0} onChange={(event) => { setLr0(event.target.value); clearFieldError("lr0"); }} />{numericFieldError("lr0")}</div>
                  </div>
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="lrf">lrf</label><input {...numericInputProps("lrf")} id="lrf" data-numeric required type="number" min="0" max="1" step="any" value={lrf} onChange={(event) => { setLrf(event.target.value); clearFieldError("lrf"); }} />{numericFieldError("lrf")}</div>
                    <div className="field"><label htmlFor="warmup-epochs">warmup epochs</label><input {...numericInputProps("warmupEpochs")} id="warmup-epochs" data-numeric required type="number" min="0" step="any" value={warmupEpochs} onChange={(event) => { setWarmupEpochs(event.target.value); clearFieldError("warmupEpochs"); }} />{numericFieldError("warmupEpochs")}</div>
                  </div>
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="patience">patience</label><input {...numericInputProps("patience")} id="patience" data-numeric required type="number" min="0" value={patience} onChange={(event) => { setPatience(event.target.value); clearFieldError("patience"); }} />{numericFieldError("patience")}</div>
                  </div>
                  <div className="training-option-list">
                    <label><input type="checkbox" checked={cosLr} onChange={(event) => setCosLr(event.target.checked)} /><span><b>Cosine LR</b><small>후반 학습률을 부드럽게 낮춤</small></span></label>
                  </div>
                </div>
              </section>
              <section className="training-parameter-section">
                <h2 className="training-section-label training-parameter-title">성능 파라미터</h2>
                <div className="training-parameter-panel">
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="device">device</label><input className="input" id="device" data-numeric type="number" value="0" disabled readOnly /><div className="hint">RTX 3090 단일 GPU</div></div>
                    <div className="field"><label htmlFor="workers">workers</label><input {...numericInputProps("workers")} id="workers" data-numeric required type="number" min="0" max="128" value={workers} onChange={(event) => { setWorkers(event.target.value); clearFieldError("workers"); }} />{numericFieldError("workers")}</div>
                  </div>
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="cache">cache</label><SelectMenu id="cache" value={cache} options={[{ value: "none", label: "사용 안 함" }, { value: "ram", label: "RAM" }, { value: "disk", label: "Disk" }]} onChange={(nextValue) => setCache(nextValue as "none" | "ram" | "disk")} /><div className="hint">시스템 메모리 여유 시 RAM 권장</div></div>
                  </div>
                  <div className="training-option-list">
                    <label><input type="checkbox" checked={amp} onChange={(event) => { markCustomized(); setAmp(event.target.checked); }} /><span><b>AMP</b><small>켜짐 권장</small></span></label>
                    <label><input type="checkbox" checked={compile} onChange={(event) => { markCustomized(); setCompile(event.target.checked); }} /><span><b>Compile</b><small>Multi-scale과 동시 사용 불가</small></span></label>
                    <label><input type="checkbox" checked={deterministic} onChange={(event) => setDeterministic(event.target.checked)} /><span><b>재현 가능한 학습</b><small>끄면 3090 처리량 우선</small></span></label>
                  </div>
                </div>
              </section>
              <section className="training-parameter-section">
                <h2 className="training-section-label training-parameter-title">증강 파라미터</h2>
                <div className="training-parameter-panel">
                  <div className="training-option-list">
                    <label><input type="checkbox" checked={augment} onChange={(event) => setAugment(event.target.checked)} /><span><b>Augment</b><small>학습 데이터 증강 사용</small></span></label>
                  </div>
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="mosaic">mosaic</label><input {...numericInputProps("mosaic")} id="mosaic" data-numeric required type="number" min="0" max="1" step="any" value={mosaic} onChange={(event) => { setMosaic(event.target.value); clearFieldError("mosaic"); }} />{numericFieldError("mosaic")}</div>
                    <div className="field"><label htmlFor="mixup">mixup</label><input {...numericInputProps("mixup")} id="mixup" data-numeric required type="number" min="0" max="1" step="any" value={mixup} onChange={(event) => { setMixup(event.target.value); clearFieldError("mixup"); }} />{numericFieldError("mixup")}</div>
                  </div>
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="hsv-h">hsv h</label><input {...numericInputProps("hsvH")} id="hsv-h" data-numeric required type="number" min="0" max="1" step="any" value={hsvH} onChange={(event) => { setHsvH(event.target.value); clearFieldError("hsvH"); }} />{numericFieldError("hsvH")}</div>
                  </div>
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="hsv-s">hsv s</label><input {...numericInputProps("hsvS")} id="hsv-s" data-numeric required type="number" min="0" max="1" step="any" value={hsvS} onChange={(event) => { setHsvS(event.target.value); clearFieldError("hsvS"); }} />{numericFieldError("hsvS")}</div>
                    <div className="field"><label htmlFor="hsv-v">hsv v</label><input {...numericInputProps("hsvV")} id="hsv-v" data-numeric required type="number" min="0" max="1" step="any" value={hsvV} onChange={(event) => { setHsvV(event.target.value); clearFieldError("hsvV"); }} />{numericFieldError("hsvV")}</div>
                  </div>
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="fliplr">fliplr</label><input {...numericInputProps("fliplr")} id="fliplr" data-numeric required type="number" min="0" max="1" step="any" value={fliplr} onChange={(event) => { setFliplr(event.target.value); clearFieldError("fliplr"); }} />{numericFieldError("fliplr")}</div>
                    <div className="field"><label htmlFor="scale">scale</label><input {...numericInputProps("scale")} id="scale" data-numeric required type="number" min="0" max="1" step="any" value={scale} onChange={(event) => { setScale(event.target.value); clearFieldError("scale"); }} />{numericFieldError("scale")}</div>
                  </div>
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="translate">translate</label><input {...numericInputProps("translate")} id="translate" data-numeric required type="number" min="0" max="1" step="any" value={translate} onChange={(event) => { setTranslate(event.target.value); clearFieldError("translate"); }} />{numericFieldError("translate")}</div>
                    <div className="field"><label htmlFor="multi-scale">multi scale</label><input {...numericInputProps("multiScale")} id="multi-scale" data-numeric required type="number" min="0" max="1" step="any" value={multiScale} onChange={(event) => { const value = event.target.value; setMultiScale(value); clearFieldError("multiScale"); if (Number(value) > 0) setCompile(false); }} />{numericFieldError("multiScale")}<div className="hint">0 = 꺼짐 · 켜면 최대 해상도로 batch 계산</div></div>
                  </div>
                </div>
              </section>
              <section className="training-parameter-section">
                <h2 className="training-section-label training-parameter-title">운영 파라미터</h2>
                <div className="training-parameter-panel">
                  <div className="two-field-grid">
                    <div className="field"><label htmlFor="save-period">save period</label><input {...numericInputProps("savePeriod")} id="save-period" data-numeric required type="number" min="-1" value={savePeriod} onChange={(event) => { setSavePeriod(event.target.value); clearFieldError("savePeriod"); }} />{numericFieldError("savePeriod")}<div className="hint">25 epoch마다 중간 저장</div></div>
                    <div className="field"><label htmlFor="seed">seed</label><input {...numericInputProps("seed")} id="seed" data-numeric type="number" value={seed} placeholder="비우면 서버 생성" onChange={(event) => { setSeed(event.target.value); clearFieldError("seed"); }} />{numericFieldError("seed")}<div className="hint">비우면 서버가 자동 생성</div></div>
                  </div>
                </div>
              </section>
            </div>
          </section>

          <section className="card training-summary-card">
            <h2 className="card-title">{datasetLabel ?? "데이터셋 로딩 중"}</h2>
            {labelType !== null ? <p className="hint">{labelType === "polygon" ? "다각형 · 세그멘테이션 학습" : "박스 · 객체 탐지 학습"}</p> : null}
            <div className="card-meta">학습 데이터 — {extraDatasetIds.length > 0 ? `데이터셋 ${(extraDatasetIds.length + 1).toLocaleString()}개` : "단일 데이터셋"}</div>
            <div className="training-dataset-list">
              {extraDatasets.length > 0 && dataset !== null ? [dataset, ...extraDatasets].map((item) => (
                <div className="training-dataset-row" key={item.id}><span className="checkbox is-on"><Icon name="check" size={10} /></span><span>{item.name}</span><span className="mono">{item.image_count.toLocaleString()}</span></div>
              )) : (
                <div className="training-dataset-row"><span className="checkbox is-on"><Icon name="check" size={10} /></span><span>{dataset?.name ?? `데이터셋 ${datasetId}`}</span><span className="mono">{countsKnown || includeUnlabeledImagesInTest ? selectedTotal.toLocaleString() : "—"}</span></div>
              )}
            </div>
            <div className="training-class-image-list" aria-label="학습 데이터셋의 클래스 이미지 수 및 전체 이미지 수">
              {classImageCountsError ? (
                <span className="training-class-image-message is-error">{classImageCountsError}
                  <button className="btn btn-ghost btn-sm" type="button" onClick={() => setClassRetry(value => value + 1)}>다시 시도</button>
                </span>
              ) : classImageCountsLoading ? (
                <span className="training-class-image-message">집계 중…</span>
              ) : classImageCounts.length > 0 ? (
                classImageCounts.map((item) => (
                  <span className="training-class-stat" key={item.class_id}>
                    <span className="training-class-stat-heading">
                      <i aria-hidden="true" style={{ background: item.color }} />
                      <span>{item.name}</span>
                    </span>
                    <strong className="training-class-stat-value mono">{item.image_count.toLocaleString()}장</strong>
                  </span>
                ))
              ) : (
                <span className="training-class-image-message">등록된 클래스가 없습니다.</span>
              )}
              <span className="training-class-stat is-total">
                <span className="training-class-stat-heading">전체 이미지</span>
                <strong className="training-class-stat-value mono">{countsKnown || includeUnlabeledImagesInTest ? `${selectedTotal.toLocaleString()}장` : "—"}</strong>
              </span>
            </div>
            <hr className="hr" />
            <div className="summary-kicker">분할 미리보기</div>
            <div className="split-preview">{splitKeys.map((key) => <div key={key}><span>{key}</span><span className="bar"><i style={{ width: `${ratios[key]}%` }} /></span><span className="mono">{counts?.[key].toLocaleString() ?? "—"}</span></div>)}</div>
          </section>
        </div>

        <div className="training-actions">
          {warnings.length > 0 && runId !== null ? <div className="banner-danger">{warnings.map((warning) => <div key={warning}>{warning}</div>)}<a onClick={followAppLink} href={appHref(`/runs/${runId}`)}>run 보기 →</a></div> : null}
          <button className="btn btn-primary" type="submit" disabled={submitting || runId !== null || waitingForDefaults || !dataset || models.length === 0}><Icon name="cpu" size={14} />{submitting ? "제출 중…" : runId !== null ? "학습 요청 완료" : "학습 시작"}</button>
        </div>
        {error ? <p className="training-error" role="alert">{error}
          {error.includes("학습 중") ? <> · <a onClick={followAppLink} href={appHref("/runs")}>현재 run 보기</a></> : null}</p> : null}
      </form>
    </AppShell>
  );
}
