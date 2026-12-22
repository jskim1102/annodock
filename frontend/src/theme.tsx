import {
  createContext,
  type PropsWithChildren,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

import { readStoredString, removeStoredValue, writeStoredString } from "./utils/storage";
import { readThemeChoice, themeChoiceAfterToggle, type Theme } from "./utils/themeChoice";

export type { Theme };

interface ThemeContextValue {
  theme: Theme;
  toggleTheme: () => void;
}

const LEGACY_KEY = "theme";
const CHOICE_KEY = "theme-choice";
const DARK_QUERY = "(prefers-color-scheme: dark)";
const ThemeContext = createContext<ThemeContextValue | null>(null);

// 고른 테마가 없으면 시스템(브라우저)의 다크 · 라이트 설정을 따른다 (2026-12-21 사용자).
function systemTheme(): Theme {
  return window.matchMedia(DARK_QUERY).matches ? "dark" : "light";
}

function storedChoice(): Theme | null {
  return readThemeChoice(readStoredString(CHOICE_KEY), readStoredString(LEGACY_KEY));
}

function applyTheme(theme: Theme) {
  if (theme === "dark") {
    document.documentElement.dataset.theme = "dark";
  } else {
    delete document.documentElement.dataset.theme;
  }
}

// 화면을 그리기 전에 맞는 테마를 건다 — 라이트로 먼저 보였다가 바뀌지 않게.
applyTheme(storedChoice() ?? systemTheme());

export function ThemeProvider({ children }: PropsWithChildren) {
  const [system, setSystem] = useState<Theme>(systemTheme);
  const [choice, setChoice] = useState<Theme | null>(storedChoice);
  const theme = choice ?? system;

  useEffect(() => {
    const media = window.matchMedia(DARK_QUERY);
    const follow = () => setSystem(media.matches ? "dark" : "light");
    media.addEventListener("change", follow);
    return () => media.removeEventListener("change", follow);
  }, []);

  useEffect(() => applyTheme(theme), [theme]);

  const value = useMemo<ThemeContextValue>(
    () => ({
      theme,
      toggleTheme: () => {
        const next = themeChoiceAfterToggle(theme, system);
        setChoice(next);
        writeStoredString(CHOICE_KEY, next ?? "system");
        removeStoredValue(LEGACY_KEY);
      },
    }),
    [theme, system],
  );

  return (
    <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>
  );
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (!value) {
    throw new Error("useTheme must be used inside ThemeProvider");
  }
  return value;
}
