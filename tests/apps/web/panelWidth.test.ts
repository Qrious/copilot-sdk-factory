import test from "node:test";
import assert from "node:assert/strict";
import { PANEL_DEFAULT, PANEL_MIN, clampPanel } from "../../../apps/web/src/panelWidth.ts";

test("the conversation panel's width stays between its minimum and 70% of the window", () => {
  assert.equal(clampPanel(600, 1400), 600);
  assert.equal(clampPanel(100, 1400), PANEL_MIN);
  assert.equal(clampPanel(1300, 1400), 980);
  assert.equal(clampPanel(600.6, 1400), 601);
  // A window too narrow for 70% to hold the minimum: the minimum wins.
  assert.equal(clampPanel(900, 400), PANEL_MIN);
  assert.equal(clampPanel(Number.NaN, 1400), PANEL_DEFAULT);
});
