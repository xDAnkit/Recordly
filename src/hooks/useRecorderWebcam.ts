import { type MutableRefObject, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "@/components/ui/toast";
import { translate } from "@/i18n/runtime";
import {
	DEFAULT_WEBCAM_QUALITY,
	getWebcamQualityConfig,
	type WebcamQualityPreset,
} from "@/lib/webcamQuality";
import { canUseWebCodecsWebcamRecorder, WebCodecsWebcamRecorder } from "@/lib/webcamRecorder";
import { diskFullErrorCode, getErrorMessage } from "./recordingError";
import { RecordingFileWriter } from "./recordingFileWriter";
import { getVideoExtensionForMimeType, selectWebcamRecordingMimeType } from "./recordingMimeType";
import { acquireWebcamCapture, type WebcamCapture } from "./webcamCapture";

const WEBCAM_BITRATE = 8_000_000;
const RECORDER_TIMESLICE_MS = 250;
const RECORDING_FILE_PREFIX = "recording-";
const WEBCAM_SUFFIX = "-webcam";
const FRAME_RATE_WARN_RATIO = 0.85;

/**
 * The "proper checker": after every WebCodecs take, compare the frame rate the
 * camera actually delivered against the selected preset. Short takes log the
 * evidence; sustained shortfalls warn the user so a 24fps camera can never pass
 * off as the 60fps preset again. The same numbers ride along in the finalize
 * IPC call and land in the take's diagnostics sidecar.
 */
function reportWebcamFrameRate(session: WebCodecsWebcamRecorder): void {
	const diagnostics = session.getFrameRateDiagnostics();
	const { deliveredFrameRate, outputFrameRate, requestedFrameRate } = diagnostics;
	if (deliveredFrameRate === null) return;
	console.info("[Recorder] Webcam delivered frame rate", diagnostics);
	// The recorder now conforms the saved file to the preset grid, so only warn
	// when the actual output rate fell short of what the user selected.
	const effectiveFrameRate = outputFrameRate ?? deliveredFrameRate;
	if (effectiveFrameRate >= requestedFrameRate * FRAME_RATE_WARN_RATIO) return;
	toast.warning(
		translate(
			"notifications.webcamFrameRateLow",
			"Webcam recorded below the selected frame rate",
			{ delivered: deliveredFrameRate, requested: requestedFrameRate },
		),
		{
			id: "recording-webcam-frame-rate-low",
			duration: 12_000,
			description: translate(
				"notifications.webcamFrameRateLowDescription",
				"The camera delivered {{delivered}} fps instead of {{requested}} fps. Connect the iPhone by USB or pick a lower preset for a steady rate.",
				{ delivered: deliveredFrameRate, requested: requestedFrameRate },
			),
		},
	);
}

type RecorderWebcamOptions = {
	isMacOS: boolean;
	webcamEnabled: boolean;
	webcamDeviceId: string | undefined;
	webcamQuality?: WebcamQualityPreset;
	recordingSessionTimestamp: MutableRefObject<number | null>;
	getRecordingDurationMs: (stoppedAt: number) => number;
};

/** The subset of MediaRecorder the launch controls drive while a take is active. */
type WebcamRecorderHandle = {
	state: RecordingState;
	ondataavailable: MediaRecorder["ondataavailable"];
	onstop: MediaRecorder["onstop"];
	onerror: MediaRecorder["onerror"];
	start?: (timesliceMs?: number) => void;
	pause: () => void;
	resume: () => void;
	stop: () => void;
};

/** The subset of RecordingFileWriter the cancellation path uses. */
type WebcamWriterHandle = {
	cancel: () => void;
	discard: () => Promise<void>;
};

/** Owns the webcam sidecar lifecycle while the main recorder controls capture timing. */
export function useRecorderWebcam({
	isMacOS,
	webcamEnabled,
	webcamDeviceId,
	webcamQuality,
	recordingSessionTimestamp,
	getRecordingDurationMs,
}: RecorderWebcamOptions) {
	const webcamRecorder = useRef<WebcamRecorderHandle | null>(null);
	const webcamCapture = useRef<WebcamCapture | null>(null);
	const webcamCaptureGeneration = useRef(0);
	const webcamWriter = useRef<WebcamWriterHandle | null>(null);
	const webcamWebCodecs = useRef<WebCodecsWebcamRecorder | null>(null);
	const webcamRecordingDiscarded = useRef(false);
	const webcamSessionStopRequested = useRef(false);
	const webcamStartTime = useRef<number | null>(null);
	const webcamTimeOffsetMs = useRef(0);
	const pendingWebcamPathPromise = useRef<Promise<string | null> | null>(null);
	const webcamStopPromise = useRef<Promise<string | null> | null>(null);
	const webcamStopResolver = useRef<((path: string | null) => void) | null>(null);
	const resolvedWebcamPath = useRef<string | null>(null);
	const [webcamFailure, setWebcamFailure] = useState<{
		deviceId: string | undefined;
		message: string;
	} | null>(null);
	useEffect(() => {
		// Turning the webcam off is the user's retry; forget the last take's failure.
		if (!webcamEnabled) setWebcamFailure(null);
	}, [webcamEnabled]);
	const markWebcamUnavailable = useCallback(
		(error: unknown) =>
			setWebcamFailure({ deviceId: webcamDeviceId, message: getErrorMessage(error) }),
		[webcamDeviceId],
	);

	const releaseWebcamCapture = useCallback(() => {
		webcamCaptureGeneration.current++;
		webcamCapture.current?.release();
		webcamCapture.current = null;
	}, []);

	const releaseUnavailableWebcam = useCallback(
		(error: unknown) => {
			console.warn(
				"Failed to start webcam recording; continuing without webcam layer:",
				error,
			);
			markWebcamUnavailable(error);
			webcamStopResolver.current?.(null);
			webcamStopResolver.current = null;
			resolvedWebcamPath.current = null;
			const unavailablePath = Promise.resolve(null);
			pendingWebcamPathPromise.current = unavailablePath;
			webcamStopPromise.current = unavailablePath;
			const failedSession = webcamWebCodecs.current;
			webcamWebCodecs.current = null;
			webcamSessionStopRequested.current = false;
			webcamRecordingDiscarded.current = true;
			if (failedSession) void failedSession.discard().catch(() => undefined);
			void window.electronAPI?.discardWebcamChunkStream?.().catch(() => undefined);
			webcamRecorder.current = null;
			webcamWriter.current = null;
			webcamStartTime.current = null;
			webcamTimeOffsetMs.current = 0;
			releaseWebcamCapture();
			toast.warning(translate("notifications.webcamUnavailable", "Webcam unavailable"), {
				id: "recording-webcam-unavailable",
				duration: Infinity,
				description: translate(
					"notifications.webcamUnavailableDescription",
					"Your webcam could not start. Check your camera selection and permissions before the next take.",
				),
			});
		},
		[markWebcamUnavailable, releaseWebcamCapture],
	);

	const finishWebCodecsSession = useCallback(
		async (handle: WebcamRecorderHandle, discard: boolean) => {
			const pending = webcamStopPromise.current;
			if (webcamSessionStopRequested.current) {
				return pending ? await pending : resolvedWebcamPath.current;
			}
			const session = webcamWebCodecs.current;
			if (!session) {
				webcamStopResolver.current?.(null);
				webcamStopResolver.current = null;
				return null;
			}
			webcamSessionStopRequested.current = true;
			if (discard) webcamRecordingDiscarded.current = true;
			let path: string | null = null;
			try {
				if (session.isStarted()) {
					path = await session.stop();
					reportWebcamFrameRate(session);
				} else {
					await session.discard();
				}
			} catch (error) {
				console.warn("Failed to finish webcam recording:", error);
				path = null;
			} finally {
				webcamWebCodecs.current = null;
				webcamSessionStopRequested.current = false;
				const resolver = webcamStopResolver.current;
				webcamStopResolver.current = null;
				resolver?.(path);
				if (webcamRecorder.current === handle) {
					webcamRecorder.current = null;
					webcamWriter.current = null;
				}
				webcamStartTime.current = null;
				releaseWebcamCapture();
			}
			return path;
		},
		[releaseWebcamCapture],
	);

	const stopWebcamRecorder = useCallback(async () => {
		const recorder = webcamRecorder.current;
		const pending = webcamStopPromise.current;

		if (!recorder) {
			const result = pending ? await pending : resolvedWebcamPath.current;
			if (webcamStopPromise.current === pending) {
				webcamStopPromise.current = null;
				pendingWebcamPathPromise.current = null;
				resolvedWebcamPath.current = result ?? null;
			}
			return result ?? null;
		}

		if (webcamWebCodecs.current) {
			if (recorder.state !== "inactive") {
				recorder.stop();
			} else if (pending && webcamStopResolver.current) {
				// Prepared but never started (or already stopping): discard the
				// muxer file since onstop will never fire for it.
				void finishWebCodecsSession(recorder, true);
			}
		} else if (recorder.state !== "inactive") {
			recorder.stop();
		} else if (webcamStartTime.current === null && pending && webcamStopResolver.current) {
			webcamStopResolver.current(resolvedWebcamPath.current);
			webcamStopResolver.current = null;
			releaseWebcamCapture();
		}

		const result = pending ? await pending : resolvedWebcamPath.current;
		if (webcamStopPromise.current === pending) {
			webcamStopPromise.current = null;
			pendingWebcamPathPromise.current = null;
			resolvedWebcamPath.current = result ?? null;
		}
		if (webcamRecorder.current === recorder) webcamRecorder.current = null;
		return result ?? null;
	}, [finishWebCodecsSession, releaseWebcamCapture]);

	/** Acquire and prepare the webcam; begin capture only after the main recording starts. */
	const prepareWebcamRecorder = useCallback(async () => {
		setWebcamFailure(null);
		if (!webcamEnabled) {
			toast.dismiss("recording-webcam-unavailable");
			resolvedWebcamPath.current = null;
			pendingWebcamPathPromise.current = Promise.resolve(null);
			webcamStartTime.current = null;
			webcamTimeOffsetMs.current = 0;
			return;
		}

		const generation = webcamCaptureGeneration.current;
		const qualityConfig = webcamQuality ? getWebcamQualityConfig(webcamQuality) : null;
		try {
			if (isMacOS) {
				const permission = await window.electronAPI.getMediaPermissionStatus();
				if (!permission.success || permission.camera !== "granted")
					throw new Error("Camera access must be granted in Camera settings.");
			}
			const capture = await acquireWebcamCapture(webcamDeviceId, "recording", webcamQuality);
			if (generation !== webcamCaptureGeneration.current) {
				capture.release();
				return;
			}
			webcamCapture.current = capture;

			const settings = capture.stream.getVideoTracks?.()[0]?.getSettings?.();
			console.info("[Recorder] Webcam capture settings", {
				...(qualityConfig ? { quality: qualityConfig.id } : {}),
				requestedFrameRate: qualityConfig?.frameRate ?? 60,
				frameRate: settings?.frameRate ?? null,
				width: settings?.width ?? null,
				height: settings?.height ?? null,
			});

			resolvedWebcamPath.current = null;
			webcamRecordingDiscarded.current = false;
			webcamSessionStopRequested.current = false;
			webcamStopPromise.current = new Promise((resolve) => {
				webcamStopResolver.current = resolve;
			});
			pendingWebcamPathPromise.current = webcamStopPromise.current;

			const sessionTimestamp = recordingSessionTimestamp.current ?? Date.now();
			const canUseWebCodecs =
				canUseWebCodecsWebcamRecorder() &&
				typeof window.electronAPI?.startWebcamChunkStream === "function" &&
				typeof window.electronAPI?.writeWebcamChunk === "function" &&
				typeof window.electronAPI?.finalizeWebcamChunkStream === "function" &&
				typeof window.electronAPI?.discardWebcamChunkStream === "function";

			if (canUseWebCodecs) {
				let chunkStreamStarted = false;
				try {
					const webcamFileName = `${RECORDING_FILE_PREFIX}${sessionTimestamp}${WEBCAM_SUFFIX}.mp4`;
					const streamStart =
						await window.electronAPI.startWebcamChunkStream(webcamFileName);
					if (!streamStart.success) {
						throw new Error(streamStart.error ?? "Failed to start webcam chunk stream");
					}
					chunkStreamStarted = true;
					if (generation !== webcamCaptureGeneration.current) {
						await window.electronAPI.discardWebcamChunkStream().catch(() => undefined);
						capture.release();
						webcamCapture.current = null;
						return;
					}
					const qualityId = webcamQuality ?? DEFAULT_WEBCAM_QUALITY;
					const session = new WebCodecsWebcamRecorder(capture.stream, qualityId, {
						writeAt: async (position, chunk) => {
							const copy = new Uint8Array(chunk.byteLength);
							copy.set(chunk);
							const result = await window.electronAPI.writeWebcamChunk(
								position,
								copy.buffer,
							);
							if (!result.success) {
								throw new Error(result.error ?? "Failed to write webcam chunk");
							}
						},
						finalize: (options) =>
							window.electronAPI.finalizeWebcamChunkStream(options),
						discard: async () => {
							await window.electronAPI
								.discardWebcamChunkStream()
								.catch(() => undefined);
						},
						isDiscarded: () => webcamRecordingDiscarded.current,
					});
					await session.prepare();
					if (generation !== webcamCaptureGeneration.current) {
						await session.discard().catch(() => undefined);
						capture.release();
						webcamCapture.current = null;
						return;
					}
					const handle: WebcamRecorderHandle = {
						state: "inactive",
						ondataavailable: null,
						onstop: null,
						onerror: null,
						pause: () => {
							if (handle.state !== "recording") return;
							session.pause();
							handle.state = "paused";
						},
						resume: () => {
							if (handle.state !== "paused") return;
							session.resume();
							handle.state = "recording";
						},
						stop: () => {
							if (handle.state === "inactive" && !webcamWebCodecs.current) return;
							handle.state = "inactive";
							void finishWebCodecsSession(handle, false);
						},
					};
					webcamWebCodecs.current = session;
					webcamRecorder.current = handle;
					webcamWriter.current = {
						cancel: () => {
							webcamRecordingDiscarded.current = true;
						},
						discard: async () => {
							webcamRecordingDiscarded.current = true;
							await finishWebCodecsSession(handle, true);
						},
					};
					toast.dismiss("recording-webcam-unavailable");
					return;
				} catch (error) {
					console.warn(
						"Hardware-accelerated webcam capture unavailable; falling back to MediaRecorder:",
						error,
					);
					if (chunkStreamStarted) {
						// Await the discard so its delete cannot race the fallback stream.
						await window.electronAPI.discardWebcamChunkStream().catch(() => undefined);
					}
					webcamWebCodecs.current = null;
					webcamSessionStopRequested.current = false;
				}
			}

			const mimeType = selectWebcamRecordingMimeType();
			if (!mimeType) throw new Error("This browser cannot safely record the webcam as WebM.");

			const recorder = new MediaRecorder(capture.stream, {
				videoBitsPerSecond: qualityConfig?.bitrate ?? WEBCAM_BITRATE,
				...(mimeType ? { mimeType } : {}),
			});

			const webcamMimeType = recorder.mimeType || mimeType;
			const writer = new RecordingFileWriter(
				window.electronAPI,
				`${RECORDING_FILE_PREFIX}${sessionTimestamp}${WEBCAM_SUFFIX}${getVideoExtensionForMimeType(webcamMimeType)}`,
				webcamMimeType || "video/webm",
				(message) => {
					markWebcamUnavailable(message);
					toast.error(
						diskFullErrorCode(message)
							? message
							: `Webcam recording stopped: ${message}`,
					);
					if (recorder.state !== "inactive") recorder.stop();
				},
			);
			webcamWriter.current = writer;
			const resolveWebcam = webcamStopResolver.current;
			webcamRecorder.current = recorder;
			recorder.ondataavailable = (event) => writer.write(event.data);
			recorder.onerror = (event) => {
				markWebcamUnavailable(
					"error" in event ? event.error : "The webcam recorder failed.",
				);
				toast.error("The webcam recorder failed. The partial recording will be preserved.");
			};
			recorder.onstop = async () => {
				try {
					const result = await writer.finish(
						Math.max(
							0,
							getRecordingDurationMs(Date.now()) - webcamTimeOffsetMs.current,
						),
					);
					if (!result.success && !writer.isCancelled)
						toast.error(
							result.message || result.error || "Failed to save webcam recording.",
						);
					resolveWebcam?.(result.success ? (result.path ?? null) : null);
				} catch (error) {
					if (!writer.isCancelled)
						toast.error(`Failed to save webcam recording: ${getErrorMessage(error)}`);
					resolveWebcam?.(null);
				} finally {
					if (webcamRecorder.current === recorder) {
						webcamStopResolver.current = null;
						webcamRecorder.current = null;
						webcamWriter.current = null;
						webcamStartTime.current = null;
						releaseWebcamCapture();
					}
				}
			};
			toast.dismiss("recording-webcam-unavailable");
		} catch (error) {
			if (generation === webcamCaptureGeneration.current) releaseUnavailableWebcam(error);
		}
	}, [
		finishWebCodecsSession,
		getRecordingDurationMs,
		isMacOS,
		markWebcamUnavailable,
		recordingSessionTimestamp,
		releaseWebcamCapture,
		releaseUnavailableWebcam,
		webcamDeviceId,
		webcamEnabled,
		webcamQuality,
	]);

	/** Start the prepared webcam recorder after the main recording begins. */
	const beginWebcamCapture = useCallback(() => {
		const session = webcamWebCodecs.current;
		const handle = webcamRecorder.current;
		if (session && handle) {
			if (session.isStarted() || handle.state !== "inactive") return;
			const startedAt = Date.now();
			try {
				session.start();
				webcamStartTime.current = startedAt;
				handle.state = "recording";
			} catch (error) {
				console.warn("Failed to start hardware webcam recorder:", error);
				webcamRecordingDiscarded.current = true;
				handle.state = "inactive";
				void finishWebCodecsSession(handle, true);
			}
			return;
		}
		const recorder = webcamRecorder.current;
		if (!recorder || recorder.state !== "inactive") return;
		const startedAt = Date.now();
		try {
			recorder.start?.(RECORDER_TIMESLICE_MS);
			webcamStartTime.current = startedAt;
		} catch (error) {
			releaseUnavailableWebcam(error);
		}
	}, [finishWebCodecsSession, releaseUnavailableWebcam]);

	return {
		webcamRecordingError:
			webcamEnabled && webcamFailure?.deviceId === webcamDeviceId
				? (webcamFailure?.message ?? null)
				: null,
		webcamRecorder,
		releaseWebcamCapture,
		webcamWriter,
		webcamStartTime,
		webcamTimeOffsetMs,
		pendingWebcamPathPromise,
		webcamStopPromise,
		webcamStopResolver,
		resolvedWebcamPath,
		stopWebcamRecorder,
		prepareWebcamRecorder,
		beginWebcamCapture,
	};
}
