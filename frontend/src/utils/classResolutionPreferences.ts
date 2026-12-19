import type {
  ClassMappingTarget,
  ClassResolutionChoice,
  ClassResolutionPlan,
  PolygonConversion,
  PolygonConversionAction,
} from "../api/client";

type ClassChoices = Record<string, ClassMappingTarget>;

export interface ClassResolutionPreferences {
  mappings?: Record<string, ClassChoices>;
  polygon?: PolygonConversionAction;
}

// 서버는 두 목록을 번호순으로 보낸다. 묶음마다 다른 파일 경로와 revision은 제외한다.
function catalogSignature(plan: ClassResolutionPlan) {
  return JSON.stringify([
    plan.mappings?.map((row) => [row.uploaded_class_id, row.uploaded_name]),
    plan.project_classes?.map((row) => [row.class_id, row.name]),
  ]);
}

export function openPolygonConversion(plan: ClassResolutionPlan): PolygonConversion | null {
  const polygon = plan.polygon_conversion;
  return polygon && !polygon.decided ? polygon : null;
}

export function rememberedPolygonConversion(preferences: ClassResolutionPreferences) {
  return preferences.polygon ?? null;
}

export function choicesWithRememberedPreferences(
  plan: ClassResolutionPlan,
  preferences: ClassResolutionPreferences,
): ClassChoices {
  return preferences.mappings?.[catalogSignature(plan)] ?? {};
}

export function resolutionsFromPreferences(
  plan: ClassResolutionPlan,
  preferences: ClassResolutionPreferences,
): ClassResolutionChoice[] | null {
  // 옛 계획에는 빈 답을 보내 원본에서 새 계획을 다시 만든다.
  if (plan.version === undefined) return [];
  const choices = choicesWithRememberedPreferences(plan, preferences);
  const resolutions: ClassResolutionChoice[] = [];
  for (const { key } of plan.mappings ?? []) {
    if (!choices[key]) return null;
    resolutions.push({ key, ...choices[key] });
  }
  const polygon = openPolygonConversion(plan);
  if (polygon) {
    if (!preferences.polygon) return null;
    resolutions.push({ key: polygon.key, action: preferences.polygon });
  }
  return resolutions;
}

export function rememberClassResolutions(
  preferences: ClassResolutionPreferences,
  plan: ClassResolutionPlan,
  resolutions: readonly ClassResolutionChoice[],
): ClassResolutionPreferences {
  const next = { ...preferences };
  const choices: ClassChoices = {};
  for (const { key, ...target } of resolutions) {
    if (target.action === "map" || target.action === "add" || target.action === "drop") {
      choices[key] = target;
    } else {
      next.polygon = target.action;
    }
  }
  if (plan.mappings?.length) {
    next.mappings = { ...preferences.mappings, [catalogSignature(plan)]: choices };
  }
  return next;
}
