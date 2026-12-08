import { useEffect, useState } from "react";
import {
  applyTheme,
  persistPreference,
  readStoredPreference,
  resolveTheme,
  systemPrefersDark,
  THEME_CHANGED_EVENT,
  type ThemeMode,
  type ThemePreference,
} from "../utils/theme";

/** 主题选择（亮色 / 暗色 / 跟随系统）和实际颜色；选「跟随系统」时系统一换就跟着换。 */
export function useThemePreference() {
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readStoredPreference("system"));
  const [systemDark, setSystemDark] = useState(systemPrefersDark);

  useEffect(() => {
    const sync = () => setPreferenceState(readStoredPreference("system"));
    window.addEventListener(THEME_CHANGED_EVENT, sync);
    window.addEventListener("storage", sync);
    const media = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null;
    const onMedia = () => setSystemDark(Boolean(media?.matches));
    media?.addEventListener?.("change", onMedia);
    return () => {
      window.removeEventListener(THEME_CHANGED_EVENT, sync);
      window.removeEventListener("storage", sync);
      media?.removeEventListener?.("change", onMedia);
    };
  }, []);

  const theme = resolveTheme(preference, systemDark);
  // 应用版的标题栏盯着 <html data-theme>，这里一改它就跟着变。
  useEffect(() => applyTheme(theme), [theme]);

  function setPreference(next: ThemePreference) {
    setPreferenceState(next);
    persistPreference(next);
  }

  return { preference, theme, setPreference };
}

/** 导航栏上的亮 / 暗切换：点一下就固定成另一种颜色（不再跟随系统）。 */
export function useTheme() {
  const { theme, setPreference } = useThemePreference();
  const setTheme = (next: ThemeMode | ((current: ThemeMode) => ThemeMode)) => setPreference(typeof next === "function" ? next(theme) : next);
  return [theme, setTheme] as const;
}
