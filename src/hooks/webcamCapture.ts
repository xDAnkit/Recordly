import { withMediaDeadline } from "../lib/exporter/mediaDeadline";
import { beginWebcamStartup, type WebcamStartupCaller } from "../lib/feedback/webcamDiagnostics";
import { getWebcamQualityConfig, type WebcamQualityPreset } from "../lib/webcamQuality";

export interface WebcamCapture {
	stream: MediaStream;
	release: () => void;
}

interface ActiveWebcam {
	request: Promise<MediaStream>;
	stream?: MediaStream;
	users: number;
	quality?: WebcamQualityPreset;
}

const activeWebcams = new Map<string | undefined, ActiveWebcam>();
const resolutionTimeoutMs = 2_000;
const initialWebcamSettings = { width: 1280, height: 720, idealFrameRate: 60, maxFrameRate: 60 };

export async function acquireWebcamCapture(
	deviceId?: string,
	caller?: WebcamStartupCaller,
	quality?: WebcamQualityPreset,
): Promise<WebcamCapture> {
	if (deviceId === "default") deviceId = undefined;
	let capture = activeWebcams.get(deviceId);
	if (!capture && deviceId) {
		capture = [...activeWebcams.values()].find(
			(candidate) =>
				candidate.stream?.active &&
				candidate.stream.getVideoTracks()[0]?.getSettings().deviceId === deviceId,
		);
		const defaultCapture = activeWebcams.get(undefined);
		if (!capture && defaultCapture && !defaultCapture.stream) {
			const pendingDefault = await retainWebcam(defaultCapture).catch(() => undefined);
			if (
				pendingDefault?.stream.active &&
				pendingDefault.stream.getVideoTracks()[0]?.getSettings().deviceId === deviceId
			) {
				return pendingDefault;
			}
			pendingDefault?.release();
			return acquireWebcamCapture(deviceId, caller, quality);
		}
	}
	if (!capture || capture.stream?.active === false) {
		capture = {
			request: openWebcam(deviceId, caller, quality),
			users: 0,
			quality,
		};
		activeWebcams.set(deviceId, capture);
	} else if (quality && capture.quality !== quality && capture.stream) {
		// The preview already owns the camera; retune the shared track instead of
		// opening a second getUserMedia stream (which halves fps on macOS).
		await applyWebcamQualityConstraints(capture.stream, quality).catch(() => undefined);
		capture.quality = quality;
	}
	return retainWebcam(capture);
}

async function openWebcam(
	deviceId: string | undefined,
	caller: WebcamStartupCaller | undefined,
	quality?: WebcamQualityPreset,
) {
	let activeStreams = 0;
	let pendingOpens = 0;
	for (const capture of activeWebcams.values()) {
		if (!capture.stream) pendingOpens++;
		else if (capture.stream.active) activeStreams++;
	}
	const requested = quality
		? {
				width: getWebcamQualityConfig(quality).width,
				height: getWebcamQualityConfig(quality).height,
				idealFrameRate: getWebcamQualityConfig(quality).frameRate,
				maxFrameRate: getWebcamQualityConfig(quality).frameRate,
			}
		: initialWebcamSettings;
	const diagnostic = beginWebcamStartup(
		{ caller, requested, activeStreams, pendingOpens },
		deviceId,
	);
	try {
		let stream: MediaStream;
		if (quality) {
			stream = await requestWebcamStreamWithQuality(deviceId, quality);
			stream = await upgradeWebcamFrameRate(stream, deviceId, quality, diagnostic);
		} else {
			stream = await requestWebcamStream(deviceId);
			const track = stream.getVideoTracks?.()[0];
			const attempt = await requestMaximumResolution(track);
			if (attempt) {
				// A timed-out upgrade can still finish later, so discard that stream.
				const needsReopen =
					attempt.timedOut || !stream.active || track?.readyState === "ended";
				diagnostic.resolutionAttempt(
					attempt.target,
					needsReopen
						? "reopen-initial"
						: attempt.applied
							? "applied"
							: "retained-initial",
					"error" in attempt ? attempt.error : undefined,
				);
				if (needsReopen) {
					stream.getTracks().forEach((track) => track.stop());
					stream = await requestWebcamStream(deviceId);
				}
			}
		}
		diagnostic.succeeded(stream);
		return stream;
	} catch (error) {
		diagnostic.failed(error);
		throw error;
	}
}

/**
 * Ask for the selected quality preset explicitly. The first attempt treats the
 * preset size as a floor so Chromium stops silently handing back 640x480; if
 * the camera cannot satisfy it we relax to `ideal` and finally fall back to the
 * default camera if the selected device vanished.
 */
async function requestWebcamStreamWithQuality(
	deviceId: string | undefined,
	qualityId: WebcamQualityPreset,
): Promise<MediaStream> {
	const quality = getWebcamQualityConfig(qualityId);
	const buildConstraints = (
		targetDeviceId: string | undefined,
		requirePresetResolution: boolean,
	): MediaStreamConstraints => ({
		audio: false,
		video: {
			...(targetDeviceId && { deviceId: { exact: targetDeviceId } }),
			width: requirePresetResolution
				? { min: quality.width, ideal: quality.width }
				: { ideal: quality.width },
			height: requirePresetResolution
				? { min: quality.height, ideal: quality.height }
				: { ideal: quality.height },
			frameRate: { ideal: quality.frameRate, max: quality.frameRate },
		},
	});
	const attempts = [
		buildConstraints(deviceId, true),
		buildConstraints(deviceId, false),
		...(deviceId ? [buildConstraints(undefined, false)] : []),
	];
	let lastError: unknown = null;
	for (const constraints of attempts) {
		try {
			const stream = await navigator.mediaDevices.getUserMedia(constraints);
			const videoTracks = stream.getVideoTracks?.() ?? stream.getTracks?.() ?? [];
			if (videoTracks.length === 0) {
				stream.getTracks().forEach((track) => track.stop());
				continue;
			}
			return stream;
		} catch (error) {
			lastError = error;
		}
	}
	throw lastError instanceof Error ? lastError : new Error("Unable to access webcam");
}

/**
 * Some cameras (notably iPhone Continuity over Wi-Fi) negotiate a low-frame-rate
 * format even when the preset asks for more. When the opened stream reports far
 * fewer frames than the preset, re-acquire once with a stricter request and keep
 * whichever stream actually reports the higher rate. Failures silently retain
 * the original stream so a working camera is never traded for an upgrade guess.
 */
async function upgradeWebcamFrameRate(
	stream: MediaStream,
	deviceId: string | undefined,
	qualityId: WebcamQualityPreset,
	diagnostic: ReturnType<typeof beginWebcamStartup>,
): Promise<MediaStream> {
	const quality = getWebcamQualityConfig(qualityId);
	const reported = stream.getVideoTracks?.()[0]?.getSettings?.()?.frameRate;
	if (typeof reported !== "number" || !Number.isFinite(reported) || reported <= 0) {
		return stream;
	}
	if (reported >= quality.frameRate * 0.85) {
		diagnostic.frameRateUpgrade({ requested: quality.frameRate, reported, outcome: "not-needed" });
		return stream;
	}

	const attempts: MediaStreamConstraints[] = [
		{
			audio: false,
			video: {
				...(deviceId && { deviceId: { exact: deviceId } }),
				width: { ideal: quality.width },
				height: { ideal: quality.height },
				frameRate: { exact: quality.frameRate },
			},
		},
		{
			audio: false,
			video: {
				...(deviceId && { deviceId: { exact: deviceId } }),
				width: { ideal: quality.width },
				height: { ideal: quality.height },
				frameRate: { ideal: quality.frameRate },
			},
		},
	];

	for (const constraints of attempts) {
		let upgraded: MediaStream;
		try {
			upgraded = await navigator.mediaDevices.getUserMedia(constraints);
		} catch {
			continue;
		}
		const upgradedReported =
			upgraded.getVideoTracks?.()[0]?.getSettings?.()?.frameRate;
		if (
			typeof upgradedReported === "number" &&
			Number.isFinite(upgradedReported) &&
			upgradedReported > reported
		) {
			stream.getTracks().forEach((track) => track.stop());
			diagnostic.frameRateUpgrade({
				requested: quality.frameRate,
				reported: upgradedReported,
				outcome: "applied",
			});
			return upgraded;
		}
		upgraded.getTracks().forEach((track) => track.stop());
	}
	diagnostic.frameRateUpgrade({ requested: quality.frameRate, reported, outcome: "unavailable" });
	return stream;
}

async function applyWebcamQualityConstraints(
	stream: MediaStream,
	qualityId: WebcamQualityPreset,
): Promise<void> {
	const track = stream.getVideoTracks?.()[0];
	if (!track?.applyConstraints) return;
	const quality = getWebcamQualityConfig(qualityId);
	try {
		await withMediaDeadline(
			() =>
				track.applyConstraints({
					width: { ideal: quality.width },
					height: { ideal: quality.height },
					frameRate: { ideal: quality.frameRate, max: quality.frameRate },
				}),
			{ timeoutMs: resolutionTimeoutMs, message: "Webcam quality change timed out" },
		);
	} catch {
		// Keep the existing stream; the encoder clamps to the track settings.
	}
}

function requestWebcamStream(deviceId?: string) {
	const { width, height, idealFrameRate, maxFrameRate } = initialWebcamSettings;
	return navigator.mediaDevices.getUserMedia({
		audio: false,
		video: {
			...(deviceId && { deviceId: { exact: deviceId } }),
			width: { ideal: width },
			height: { ideal: height },
			frameRate: { ideal: idealFrameRate, max: maxFrameRate },
		},
	});
}

async function requestMaximumResolution(track: MediaStreamTrack | undefined) {
	if (!track?.applyConstraints) return;
	let capabilities: MediaTrackCapabilities | undefined;
	let initial: MediaTrackSettings | undefined;
	try {
		capabilities = track.getCapabilities?.();
		initial = track.getSettings?.();
	} catch {
		return;
	}
	const width = capabilities?.width?.max;
	const height = capabilities?.height?.max;
	if (!width || !height || (width <= (initial?.width ?? 0) && height <= (initial?.height ?? 0))) {
		return;
	}
	const target = { width, height };
	// Prefer resolution first. Width and height maxima can describe different modes.
	const constraints = {
		width: { ideal: width },
		height: { ideal: height },
		resizeMode: { exact: "none" },
		frameRate: { max: initialWebcamSettings.maxFrameRate },
	};
	try {
		await withMediaDeadline(() => track.applyConstraints(constraints), {
			timeoutMs: resolutionTimeoutMs,
			message: "Webcam resolution change timed out",
		});
		return { target, applied: true, timedOut: false };
	} catch (error) {
		const timedOut = error instanceof DOMException && error.name === "TimeoutError";
		return { target, applied: false, timedOut, error };
	}
}

async function retainWebcam(shared: ActiveWebcam): Promise<WebcamCapture> {
	shared.users++;
	let released = false;
	const release = () => {
		if (released) return;
		released = true;
		shared.users--;
		if (shared.users !== 0) return;
		for (const [id, webcam] of activeWebcams) {
			if (webcam === shared) activeWebcams.delete(id);
		}
		shared.stream?.getTracks().forEach((track) => track.stop());
	};

	try {
		shared.stream = await shared.request;
		return { stream: shared.stream, release };
	} catch (error) {
		release();
		throw error;
	}
}
