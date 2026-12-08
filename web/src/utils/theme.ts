/** 实际用的颜色。 */
export type ThemeMode = "dark" | "light";
/** 用户选的：亮色、暗色，或跟随系统（Windows / 手机的深色模式）。 */
export type ThemePreference = ThemeMode | "system";

export const THEME_STORAGE_KEY = "xgent-hub:theme:v1";
const CHANGED = "xgent:theme-changed";

export function readStoredPreference(defaultPreference: ThemePreference = "system"): ThemePreference {
  if (typeof window === "undefined") return defaultPreference;
  try {
    const stored = window.localStorage.getItem(THEME_STORAGE_KEY);
    return stored === "dark" || stored === "light" || stored === "system" ? stored : defaultPreference;
  } catch {
    return defaultPreference;
  }
}

export function systemPrefersDark(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia("(prefers-color-scheme: dark)").matches;
}

export function resolveTheme(preference: ThemePreference, systemDark = systemPrefersDark()): ThemeMode {
  if (preference === "system") return systemDark ? "dark" : "light";
  return preference;
}

/** 兼容旧调用：读出来就是实际要用的颜色。 */
export function readStoredTheme(defaultPreference: ThemePreference = "system"): ThemeMode {
  return resolveTheme(readStoredPreference(defaultPreference));
}

export function applyTheme(theme: ThemeMode): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = theme;
}

export function persistPreference(preference: ThemePreference): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, preference);
  } catch {
    // localStorage may be unavailable in restricted shells.
  }
  window.dispatchEvent(new Event(CHANGED));
}

export const THEME_CHANGED_EVENT = CHANGED;
