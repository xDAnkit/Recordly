import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	root: "",
	handlers: new Map<string, (...args: unknown[]) => unknown>(),
	trusted: true,
}));
vi.mock("electron", () => ({
	ipcMain: {
		handle: (channel: string, handler: (...args: unknown[]) => unknown) =>
			state.handlers.set(channel, handler),
	},
}));
vi.mock("../../trustedRenderer", () => ({
	isTrustedRenderer: () => state.trusted,
}));
vi.mock("../utils", () => ({
	getRecordingsDir: async () => state.root,
}));

import { registerWebcamChunkStreamHandlers } from "./webcamChunkStream";

const fakeEvent = () => ({
	sender: { id: 1, on: vi.fn(), removeListener: vi.fn() },
});

beforeEach(async () => {
	state.root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "recordly-webcam-")));
	state.handlers.clear();
	state.trusted = true;
	registerWebcamChunkStreamHandlers();
});

afterEach(async () => {
	await fs.rm(state.root, { recursive: true, force: true });
});

const invoke = (channel: string, ...args: unknown[]) => {
	const handler = state.handlers.get(channel);
	if (!handler) throw new Error(`No handler registered for ${channel}`);
	return handler(fakeEvent(), ...args);
};

it("persists sanitized frame-rate diagnostics next to the finalized webcam file", async () => {
	const start = (await invoke("webcam-chunk-start", "recording-1-webcam.mp4")) as {
		success: boolean;
		path: string;
	};
	expect(start.success).toBe(true);
	await invoke("webcam-chunk-write", 0, new Uint8Array([1, 2, 3]).buffer);
	const result = (await invoke("webcam-chunk-finalize", {
		mimeType: "video/mp4",
		diagnostics: {
			requestedFrameRate: 60,
			reportedFrameRate: 24,
			deliveredFrameRate: 23.9,
			frameCount: 240,
			capturedDurationMs: 10_000,
			outputFrameRate: 60,
			outputFrameCount: 600,
			encoderCodec: "avc1.4d4033",
			encoderHardwareAcceleration: "prefer-software",
			encoderWidth: 1920,
			encoderHeight: 1080,
		},
	})) as { success: boolean; path: string };
	expect(result.success).toBe(true);
	const sidecar = JSON.parse(
		await fs.readFile(`${start.path}.diagnostics.json`, "utf-8"),
	) as Record<string, unknown>;
	expect(sidecar).toMatchObject({
		version: 1,
		webcamFileName: "recording-1-webcam.mp4",
		requestedFrameRate: 60,
		reportedFrameRate: 24,
		deliveredFrameRate: 23.9,
		frameCount: 240,
		capturedDurationMs: 10_000,
		outputFrameRate: 60,
		outputFrameCount: 600,
		encoderCodec: "avc1.4d4033",
		encoderHardwareAcceleration: "prefer-software",
		encoderWidth: 1920,
		encoderHeight: 1080,
	});
	expect(typeof sidecar.createdAt).toBe("string");
});

it("neutralizes malformed diagnostics instead of failing the finalize", async () => {
	const start = (await invoke("webcam-chunk-start", "recording-2-webcam.mp4")) as {
		success: boolean;
		path: string;
	};
	const result = (await invoke("webcam-chunk-finalize", {
		mimeType: "video/mp4",
		diagnostics: {
			requestedFrameRate: "60",
			deliveredFrameRate: Number.NaN,
			encoderCodec: 42,
		},
	})) as { success: boolean };
	expect(result.success).toBe(true);
	const sidecar = JSON.parse(
		await fs.readFile(`${start.path}.diagnostics.json`, "utf-8"),
	) as Record<string, unknown>;
	expect(sidecar.requestedFrameRate).toBeNull();
	expect(sidecar.deliveredFrameRate).toBeNull();
	expect(sidecar.encoderCodec).toBeNull();
});

it("writes no sidecar when the take is discarded and rejects untrusted callers", async () => {
	const start = (await invoke("webcam-chunk-start", "recording-3-webcam.mp4")) as {
		success: boolean;
		path: string;
	};
	await invoke("webcam-chunk-discard");
	await expect(fs.access(start.path)).rejects.toThrow();
	expect(state.handlers.has("webcam-chunk-discard")).toBe(true);

	state.trusted = false;
	const finalize = (await invoke("webcam-chunk-finalize", {
		mimeType: "video/mp4",
	})) as { success: boolean; error?: string };
	expect(finalize.success).toBe(false);
});
