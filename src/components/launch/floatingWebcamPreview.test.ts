import { describe, expect, it } from "vitest";

import {
	canShowFloatingWebcamPreview,
	canToggleFloatingWebcamPreview,
	DEFAULT_WEBCAM_PREVIEW_SIZE,
	parseWebcamPreviewSize,
	resizeWebcamPreview,
} from "./floatingWebcamPreview";

describe("canShowFloatingWebcamPreview", () => {
	it("shows the floating preview only when it was requested and passthrough is supported", () => {
		expect(canShowFloatingWebcamPreview(true, true)).toBe(true);
		expect(canShowFloatingWebcamPreview(false, true)).toBe(false);
		expect(canShowFloatingWebcamPreview(true, false)).toBe(false);
		expect(canShowFloatingWebcamPreview(true, null)).toBe(false);
	});
});

describe("canToggleFloatingWebcamPreview", () => {
	it("keeps the toggle visible while support is unknown or available", () => {
		expect(canToggleFloatingWebcamPreview(null)).toBe(true);
		expect(canToggleFloatingWebcamPreview(true)).toBe(true);
	});

	it("hides the toggle when the platform cannot support the floating preview", () => {
		expect(canToggleFloatingWebcamPreview(false)).toBe(false);
	});
});

describe("floating webcam preview size", () => {
	it("falls back to the default size for missing or corrupt preferences and clamps stored sizes", () => {
		expect(parseWebcamPreviewSize(null)).toEqual(DEFAULT_WEBCAM_PREVIEW_SIZE);
		expect(parseWebcamPreviewSize("{bad json")).toEqual(DEFAULT_WEBCAM_PREVIEW_SIZE);
		expect(parseWebcamPreviewSize(JSON.stringify({ width: 40, height: 900 }))).toEqual({
			width: 120,
			height: 480,
		});
		expect(parseWebcamPreviewSize(JSON.stringify({ width: 320, height: 260 }))).toEqual({
			width: 320,
			height: 260,
		});
	});

	it("adjusts the translate offset so the opposite edges stay fixed while resizing", () => {
		const start = { left: 100, top: 100, right: 388, bottom: 388 };
		const viewport = { width: 1440, height: 900 };
		expect(resizeWebcamPreview("se", start, 50, 40, viewport)).toEqual({
			width: 338,
			height: 328,
			shiftX: 50,
			shiftY: 40,
		});
		expect(resizeWebcamPreview("nw", start, -30, -20, viewport)).toEqual({
			width: 318,
			height: 308,
			shiftX: 0,
			shiftY: 0,
		});
		expect(resizeWebcamPreview("se", start, 50, 40, viewport, "stacked")).toEqual({
			width: 338,
			height: 328,
			shiftX: 25,
			shiftY: 40,
		});
		expect(resizeWebcamPreview("nw", start, -30, -20, viewport, "stacked")).toEqual({
			width: 318,
			height: 308,
			shiftX: -15,
			shiftY: 0,
		});
	});

	it("keeps resized edges inside the viewport", () => {
		const viewport = { width: 1200, height: 800 };
		expect(
			resizeWebcamPreview(
				"se",
				{ left: 900, top: 500, right: 1188, bottom: 788 },
				100,
				100,
				viewport,
			),
		).toEqual({ width: 300, height: 300, shiftX: 12, shiftY: 12 });
	});
});
