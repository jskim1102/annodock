export type Theme = "light" | "dark";

// 사용자가 해 · 달 단추로 직접 고른 테마. null 이면 시스템(브라우저) 설정을 따른다.
// 예전 키의 "light" 는 기본값이 자동으로 적힌 것이라 고른 것으로 치지 않는다.
export function readThemeChoice(choice: string | null, legacy: string | null): Theme | null {
  if (choice !== null) return choice === "dark" || choice === "light" ? choice : null;
  return legacy === "dark" ? "dark" : null;
}

// 단추를 눌러 바뀐 테마가 시스템과 같으면 고른 값을 지운다 — 그때부터 다시 시스템을 따른다.
export function themeChoiceAfterToggle(theme: Theme, system: Theme): Theme | null {
  const next = theme === "light" ? "dark" : "light";
  return next === system ? null : next;
}
