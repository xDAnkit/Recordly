import type { FileHandle } from "node:fs/promises";
import fs from "node:fs/promises";
import { fixWebmDuration } from "@fix-webm-duration/fix";
import { ipcMain } from "electron";
import { isWebmMimeType } from "../../../src/hooks/recordingMimeType";
import { isTrustedRenderer } from "../../trustedRenderer";
import { resolveRecordedVideoStoragePath } from "../recording/storagePath";
import { getRecordingsDir } from "../utils";

const MAX_PENDING_BYTES = 64 * 1024 * 1024;

/** Renderer-supplied delivered-vs-requested frame rate evidence for a take. */
export type WebcamChunkDiagnostics = {
	requestedFrameRate?: unknown;
	reportedFrameRate?: unknown;
	deliveredFrameRate?: unknown;
	frameCount?: unknown;
	capturedDurationMs?: unknown;
	outputFrameRate?: unknown;
	outputFrameCount?: unknown;
	encoderCodec?: unknown;
	encoderHardwareAcceleration?: unknown;
	encoderWidth?: unknown;
	encoderHeight?: unknown;
};

function sanitizeWebcamDiagnostics(diagnostics: WebcamChunkDiagnostics) {
	const number = (value: unknown) =>
		typeof value === "number" && Number.isFinite(value) ? value : null;
	const text = (value: unknown) => (typeof value === "string" && value ? value : null);
	return {
		requestedFrameRate: number(diagnostics.requestedFrameRate),
		reportedFrameRate: number(diagnostics.reportedFrameRate),
		deliveredFrameRate: number(diagnostics.deliveredFrameRate),
		frameCount: number(diagnostics.frameCount),
		capturedDurationMs: number(diagnostics.capturedDurationMs),
		outputFrameRate: number(diagnostics.outputFrameRate),
		outputFrameCount: number(diagnostics.outputFrameCount),
		encoderCodec: text(diagnostics.encoderCodec),
		encoderHardwareAcceleration: text(diagnostics.encoderHardwareAcceleration),
		encoderWidth: number(diagnostics.encoderWidth),
		encoderHeight: number(diagnostics.encoderHeight),
	};
}

/**
 * Positional webcam chunk stream for the WebCodecs MP4 recorder. Unlike the
 * append-only WebM streams, the MP4 muxer patches the moov atom and sizes at
 * offsets, so writes carry an absolute file position.
 *
 * The stream belongs to the renderer that opened it. If that renderer goes
 * away mid-recording the handle is flushed and closed and the partial file is
 * kept on disk instead of being deleted.
 */
type ActiveWebcamStream = {
	path: string;
	ownerId: number;
	handle: FileHandle | null;
	writeQueue: Promise<void>;
	pendingBytes: number;
	writeError: Error | null;
};

let activeWebcamStream: ActiveWebcamStream | null = null;
let interruptedWebcamStream: {
	path: string;
	writeError: Error | null;
	closed: Promise<void>;
} | null = null;
let unwatchOwner: (() => void) | null = null;

function stopWatchingOwner() {
	unwatchOwner?.();
	unwatchOwner = null;
}

async function closeActiveWebcamStream() {
	const stream = activeWebcamStream;
	activeWebcamStream = null;
	stopWatchingOwner();
	if (!stream) return null;
	await stream.writeQueue.catch(() => undefined);
	try {
		await stream.handle?.sync();
	} finally {
		await stream.handle?.close().catch(() => undefined);
	}
	stream.handle = null;
	return stream;
}

async function discardActiveWebcamStream() {
	const stream = await closeActiveWebcamStream();
	if (stream) {
		await fs.rm(stream.path, { force: true }).catch(() => undefined);
	}
	const interrupted = interruptedWebcamStream;
	interruptedWebcamStream = null;
	if (interrupted) {
		await interrupted.closed;
		await fs.rm(interrupted.path, { force: true }).catch(() => undefined);
	}
}

function watchOwnerGone(owner: Electron.WebContents, ownerId: number) {
	stopWatchingOwner();
	const onGone = () => {
		const stream = activeWebcamStream;
		if (!stream || stream.ownerId !== ownerId) return;
		// Keep the partial file so crash recovery can finalize it even though the
		// renderer that owned the stream is gone.
		const closed = closeActiveWebcamStream()
			.then(() => undefined)
			.catch((error) => {
				console.error("Failed to close interrupted webcam stream:", error);
			});
		interruptedWebcamStream = {
			path: stream.path,
			writeError: stream.writeError,
			closed,
		};
	};
	const onNavigation = (
		details: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>,
	) => {
		if (details?.isMainFrame && !details.isSameDocument) onGone();
	};
	owner.on("destroyed", onGone);
	owner.on("render-process-gone", onGone);
	owner.on("did-start-navigation", onNavigation);
	unwatchOwner = () => {
		owner.removeListener("destroyed", onGone);
		owner.removeListener("render-process-gone", onGone);
		owner.removeListener("did-start-navigation", onNavigation);
	};
}

export function registerWebcamChunkStreamHandlers() {
	ipcMain.handle("webcam-chunk-start", async (event, fileName: unknown) => {
		try {
			if (!isTrustedRenderer(event)) throw new Error("Untrusted webcam stream caller");
			await discardActiveWebcamStream();
			const recordingsDir = await getRecordingsDir();
			const videoPath = resolveRecordedVideoStoragePath(recordingsDir, fileName);
			const handle = await fs.open(videoPath, "wx", 0o600);
			const stream: ActiveWebcamStream = {
				path: videoPath,
				ownerId: event.sender.id,
				handle,
				writeQueue: Promise.resolve(),
				pendingBytes: 0,
				writeError: null,
			};
			activeWebcamStream = stream;
			watchOwnerGone(event.sender, stream.ownerId);
			return { success: true, path: videoPath };
		} catch (error) {
			console.error("Failed to start webcam chunk stream:", error);
			return { success: false, error: String(error) };
		}
	});

	ipcMain.handle("webcam-chunk-append", async (event, chunk: ArrayBuffer) => {
		try {
			if (!isTrustedRenderer(event)) throw new Error("Untrusted webcam stream caller");
			const stream = activeWebcamStream;
			if (!stream || stream.ownerId !== event.sender.id) {
				return { success: false, error: "No active webcam stream" };
			}
			const buffer = Buffer.from(chunk);
			if (!stream.handle) throw new Error("Webcam stream is closed");
			const handle = stream.handle;
			const write = stream.writeQueue.then(async () => {
				if (stream.writeError) throw stream.writeError;
				const { bytesWritten } = await handle.write(buffer, 0, buffer.byteLength);
				if (bytesWritten < 0) throw new Error("Webcam write made no progress");
			});
			stream.writeQueue = write.catch(() => undefined);
			await write;
			return { success: true };
		} catch (error) {
			console.error("Failed to append webcam chunk:", error);
			return { success: false, error: String(error) };
		}
	});

	ipcMain.handle("webcam-chunk-write", async (event, position: unknown, chunk: ArrayBuffer) => {
		try {
			if (!isTrustedRenderer(event)) throw new Error("Untrusted webcam stream caller");
			const stream = activeWebcamStream;
			if (!stream || stream.ownerId !== event.sender.id) {
				return { success: false, error: "No active webcam stream" };
			}
			if (typeof position !== "number" || !Number.isFinite(position) || position < 0) {
				return { success: false, error: "Invalid webcam chunk position" };
			}
			if (!stream.handle) throw new Error("Webcam stream is closed");
			const data = Buffer.from(chunk);
			if (stream.pendingBytes + data.byteLength > MAX_PENDING_BYTES) {
				throw new Error("Webcam writes are backlogged");
			}
			stream.pendingBytes += data.byteLength;
			const handle = stream.handle;
			const write = stream.writeQueue.then(async () => {
				try {
					if (stream.writeError) throw stream.writeError;
					let offset = 0;
					const filePosition = Math.floor(position);
					while (offset < data.byteLength) {
						const { bytesWritten } = await handle.write(
							data,
							offset,
							data.byteLength - offset,
							filePosition + offset,
						);
						if (bytesWritten <= 0) throw new Error("Webcam write made no progress");
						offset += bytesWritten;
					}
				} catch (error) {
					stream.writeError = error instanceof Error ? error : new Error(String(error));
					throw error;
				} finally {
					stream.pendingBytes -= data.byteLength;
				}
			});
			stream.writeQueue = write.catch(() => undefined);
			await write;
			return { success: true };
		} catch (error) {
			console.error("Failed to write webcam chunk:", error);
			return { success: false, error: String(error) };
		}
	});

	ipcMain.handle(
		"webcam-chunk-finalize",
		async (
			event,
			options:
				| { mimeType?: string; durationMs?: number; diagnostics?: WebcamChunkDiagnostics }
				| undefined,
		) => {
			if (!isTrustedRenderer(event)) {
				return { success: false, error: "Untrusted webcam stream caller" };
			}
			const stream = activeWebcamStream;
			if (stream && stream.ownerId !== event.sender.id) {
				return { success: false, error: "No active webcam stream" };
			}
			return finalizeActiveWebcamStream(options);
		},
	);

	ipcMain.handle("webcam-chunk-discard", async (event) => {
		if (!isTrustedRenderer(event)) {
			return { success: false, error: "Untrusted webcam stream caller" };
		}
		const stream = activeWebcamStream;
		if (stream && stream.ownerId !== event.sender.id) {
			return { success: false, error: "No active webcam stream" };
		}
		await discardActiveWebcamStream();
		return { success: true };
	});
}

/**
 * Shared by the normal "webcam-chunk-finalize" IPC handler and crash
 * recovery (which has no duration estimate, so the webm duration fixup is
 * skipped - the file is still valid, just missing accurate seek metadata).
 */
export async function finalizeActiveWebcamStream(
	options?:
		| { mimeType?: string; durationMs?: number; diagnostics?: WebcamChunkDiagnostics }
		| undefined,
) {
	let videoPath: string;
	let writeError: Error | null;
	const stream = await closeActiveWebcamStream();
	if (stream) {
		videoPath = stream.path;
		writeError = stream.writeError;
	} else if (interruptedWebcamStream) {
		const interrupted = interruptedWebcamStream;
		interruptedWebcamStream = null;
		await interrupted.closed;
		videoPath = interrupted.path;
		writeError = interrupted.writeError;
	} else {
		return { success: false, error: "No active webcam stream" };
	}
	try {
		if (writeError) {
			if (options?.diagnostics) {
				await persistWebcamDiagnostics(videoPath, options.diagnostics);
			}
			return { success: true, path: videoPath, error: writeError.message };
		}
		if (options?.mimeType && isWebmMimeType(options.mimeType) && options.durationMs) {
			// Full-buffer rewrite, bounded by @fix-webm-duration/fix's
			// Blob-only API. Upgrade to a streaming rewrite if hour+ 1080p60
			// webcam files become common enough to matter.
			const raw = await fs.readFile(videoPath);
			const blob = new Blob([raw], { type: options.mimeType });
			const fixed = await fixWebmDuration(blob, options.durationMs);
			const tmpPath = `${videoPath}.tmp`;
			await fs.writeFile(tmpPath, Buffer.from(await fixed.arrayBuffer()));
			await fs.rename(tmpPath, videoPath);
		}
		if (options?.diagnostics) {
			await persistWebcamDiagnostics(videoPath, options.diagnostics);
		}
		return { success: true, path: videoPath };
	} catch (error) {
		console.error("Failed to finalize webcam recording:", error);
		// The original chunks-on-disk file is untouched (we only ever write
		// the duration fixup to a temp file), so it's still safe to return.
		await fs.rm(`${videoPath}.tmp`, { force: true }).catch(() => undefined);
		return { success: true, path: videoPath };
	}
}

/**
 * Persist the take's delivered-vs-requested frame rate next to the webcam file
 * so every recording carries its own fps checker evidence.
 */
export async function persistWebcamDiagnostics(
	videoPath: string,
	diagnostics: WebcamChunkDiagnostics,
): Promise<void> {
	try {
		const sidecarPath = `${videoPath}.diagnostics.json`;
		const payload = {
			version: 1,
			createdAt: new Date().toISOString(),
			webcamFileName: videoPath.split(/[\\/]/u).pop() ?? videoPath,
			...sanitizeWebcamDiagnostics(diagnostics),
		};
		await fs.writeFile(sidecarPath, JSON.stringify(payload, null, 2), "utf-8");
	} catch (error) {
		console.warn("Failed to persist webcam frame-rate diagnostics:", error);
	}
}
