/** The conversation panel's width: what a person dragged it to, kept in this browser. Pure apart from the two storage helpers. */

export const PANEL_MIN = 352;
export const PANEL_DEFAULT = 512;
const KEY = "factory.panelWidth";

/** A width that leaves the panel usable and the board visible: at least the minimum, at most 70% of the window. */
export function clampPanel(width: number, windowWidth: number): number {
  if (!Number.isFinite(width)) return PANEL_DEFAULT;
  const most = Math.max(PANEL_MIN, Math.round(windowWidth * 0.7));
  return Math.min(most, Math.max(PANEL_MIN, Math.round(width)));
}

export function savedPanelWidth(): number | undefined {
  try {
    const saved = Number(localStorage.getItem(KEY));
    return saved > 0 ? saved : undefined;
  } catch {
    return undefined;
  }
}

export function savePanelWidth(width: number | undefined): void {
  try {
    if (width === undefined) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, String(width));
  } catch {
    // Storage is off in this browser: the width lasts until the page is reloaded.
  }
}
