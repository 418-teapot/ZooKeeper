import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RGBA } from "@opentui/core";
import {
  FALLBACK_THEME,
  hueToThemeColor,
  resolveTuiTheme,
} from "../../../../../src/adapters/opencode/tui/theme.js";

describe("resolveTuiTheme", () => {
  it("returns fallback hex colors when theme is undefined or empty", () => {
    assert.deepEqual(resolveTuiTheme(undefined), FALLBACK_THEME);
    assert.deepEqual(resolveTuiTheme({}), FALLBACK_THEME);
  });

  it("extracts valid string and RGBA colors directly or from theme.current", () => {
    const customPrimary = RGBA.fromHex("#112233");
    const resolved = resolveTuiTheme({
      primary: customPrimary,
      text: "#eeeeee",
      textMuted: "   ",
      success: "#00ff00",
    });

    assert.equal(resolved.primary, customPrimary);
    assert.equal(resolved.text, "#eeeeee");
    assert.equal(resolved.textMuted, FALLBACK_THEME.textMuted);
    assert.equal(resolved.success, "#00ff00");
    assert.equal(resolved.error, FALLBACK_THEME.error);

    const fromCurrent = resolveTuiTheme({
      current: {
        warning: "#ffaa00",
        borderSubtle: "#444444",
      },
    });
    assert.equal(fromCurrent.warning, "#ffaa00");
    assert.equal(fromCurrent.borderSubtle, "#444444");
    assert.equal(fromCurrent.primary, FALLBACK_THEME.primary);
  });
});

describe("hueToThemeColor", () => {
  it("maps DisplayHue values to the resolved theme palette", () => {
    assert.equal(
      hueToThemeColor(FALLBACK_THEME, "running"),
      FALLBACK_THEME.warning,
    );
    assert.equal(
      hueToThemeColor(FALLBACK_THEME, "success"),
      FALLBACK_THEME.success,
    );
    assert.equal(
      hueToThemeColor(FALLBACK_THEME, "error"),
      FALLBACK_THEME.error,
    );
    assert.equal(
      hueToThemeColor(FALLBACK_THEME, "muted"),
      FALLBACK_THEME.textMuted,
    );
    assert.equal(
      hueToThemeColor(FALLBACK_THEME, "accent"),
      FALLBACK_THEME.primary,
    );
  });
});
