import { describe, expect, it } from "vitest";
import { WebcamFrameRateTracker } from "./webcamRecorder";

describe("WebcamFrameRateTracker", () => {
	it("reports no delivered rate until at least two frames arrive", () => {
		const tracker = new WebcamFrameRateTracker();
		expect(tracker.getStats()).toEqual({
			deliveredFrameRate: null,
			frameCount: 0,
			capturedDurationMs: null,
		});
		tracker.record(1_000);
		expect(tracker.getStats()).toEqual({
			deliveredFrameRate: null,
			frameCount: 1,
			capturedDurationMs: null,
		});
	});

	it("measures the delivered frame rate from frame arrival times", () => {
		const tracker = new WebcamFrameRateTracker();
		const intervalMs = 1_000 / 60;
		for (let index = 0; index <= 120; index++) tracker.record(index * intervalMs);
		const stats = tracker.getStats();
		expect(stats.frameCount).toBe(121);
		expect(stats.capturedDurationMs).toBeCloseTo(2_000, 3);
		expect(stats.deliveredFrameRate).toBeCloseTo(60, 0);
	});

	it("exposes a camera that delivers half the requested rate as-is", () => {
		const tracker = new WebcamFrameRateTracker();
		for (let index = 0; index <= 48; index++) tracker.record(index * (1_000 / 24));
		expect(tracker.getStats().deliveredFrameRate).toBeCloseTo(24, 0);
	});

	it("ignores non-finite timestamps", () => {
		const tracker = new WebcamFrameRateTracker();
		tracker.record(Number.NaN);
		tracker.record(Number.POSITIVE_INFINITY);
		tracker.record(500);
		const stats = tracker.getStats();
		expect(stats.frameCount).toBe(1);
		expect(stats.deliveredFrameRate).toBeNull();
	});
});