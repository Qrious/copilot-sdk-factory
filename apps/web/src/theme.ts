/**
 * Light or dark. Until a person picks one with the toggle in the top bar the
 * system decides; a pick is kept in this browser. The colours themselves are
 * `light-dark()` pairs in styles.css, so the pick only sets `color-scheme`.
 */
export type Theme = "light" | "dark";

const KEY = "cf.theme";

export const readTheme = (value: string | null | undefined): Theme | undefined => (value === "light" || value === "dark" ? value : undefined);

export function savedTheme(): Theme | undefined {
  try {
    return readTheme(localStorage.getItem(KEY));
  } catch {
    return undefined;
  }
}

export const systemTheme = (): Theme => (window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark");

/** Puts the pick on the page, and keeps it. Without one, the page follows the system again. */
export function applyTheme(theme: Theme | undefined, keep = true): void {
  if (theme) document.documentElement.dataset.theme = theme;
  else delete document.documentElement.dataset.theme;
  if (!keep) return;
  try {
    if (theme) localStorage.setItem(KEY, theme);
    else localStorage.removeItem(KEY);
  } catch {
    // Remembering the pick is a convenience only.
  }
}
