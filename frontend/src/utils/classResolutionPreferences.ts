import type {
  ClassNameConflict,
  ClassResolutionAction,
  ClassResolutionChoice,
  ClassResolutionPlan,
  PolygonConversion,
  PolygonConversionAction,
} from "../api/client";

// 클래스 선택은 같은 이름 차이마다, 다각형 변환 선택은 이번 업로드에 하나 (POLYGON_PREFERENCE) 기억한다.
export type ClassResolutionPreferences = Record<
  string,
  ClassResolutionAction | PolygonConversionAction
>;

const POLYGON_PREFERENCE = "polygon_conversion";

function conflictSignature(conflict: ClassNameConflict) {
  return JSON.stringify([
    conflict.class_id,
    conflict.project_name,
    conflict.uploaded_name,
  ]);
}

function isClassAction(action: unknown): action is ClassResolutionAction {
  return action === "use_project" || action === "use_upload";
}

function isPolygonAction(action: unknown): action is PolygonConversionAction {
  return action === "convert" || action === "skip";
}

/** 아직 답하지 않은 다각형 변환 질문 (없거나 이미 정했으면 null). */
export function openPolygonConversion(
  plan: ClassResolutionPlan,
): PolygonConversion | null {
  const polygon = plan.polygon_conversion;
  return polygon && !isPolygonAction(polygon.decided) ? polygon : null;
}

export function rememberedPolygonConversion(
  preferences: ClassResolutionPreferences,
): PolygonConversionAction | null {
  const action = preferences[POLYGON_PREFERENCE];
  return isPolygonAction(action) ? action : null;
}

export function choicesWithRememberedPreferences(
  plan: ClassResolutionPlan,
  preferences: ClassResolutionPreferences,
) {
  return Object.fromEntries(plan.conflicts.map((conflict) => {
    const remembered = preferences[conflictSignature(conflict)];
    return [conflict.key, isClassAction(remembered) ? remembered : "use_project"];
  })) as Record<string, ClassResolutionAction>;
}

export function resolutionsFromPreferences(
  plan: ClassResolutionPlan,
  preferences: ClassResolutionPreferences,
): ClassResolutionChoice[] | null {
  const resolutions: ClassResolutionChoice[] = [];
  for (const conflict of plan.conflicts) {
    const action = preferences[conflictSignature(conflict)];
    if (!isClassAction(action)) return null;
    resolutions.push({ key: conflict.key, action });
  }
  const polygon = openPolygonConversion(plan);
  if (polygon) {
    const action = rememberedPolygonConversion(preferences);
    if (action === null) return null;
    resolutions.push({ key: polygon.key, action });
  }
  return resolutions;
}

export function rememberClassResolutions(
  preferences: ClassResolutionPreferences,
  plan: ClassResolutionPlan,
  resolutions: readonly ClassResolutionChoice[],
) {
  const actionByKey = new Map(
    resolutions.map((resolution) => [resolution.key, resolution.action]),
  );
  const next = { ...preferences };
  plan.conflicts.forEach((conflict) => {
    const action = actionByKey.get(conflict.key);
    if (isClassAction(action)) next[conflictSignature(conflict)] = action;
  });
  const polygon = openPolygonConversion(plan);
  const polygonAction = polygon ? actionByKey.get(polygon.key) : undefined;
  if (isPolygonAction(polygonAction)) next[POLYGON_PREFERENCE] = polygonAction;
  return next;
}
