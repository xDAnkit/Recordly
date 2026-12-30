import type { MouseEventHandler, ReactNode } from "react";
import { getWebcamClipPath } from "../video-editor/webcamOverlay";
import { WEBCAM_PREVIEW_RESIZE_HANDLES } from "./floatingWebcamPreview";
import type { useWebcamPreviewOverlay } from "./hooks/useWebcamPreviewOverlay";
import styles from "./LaunchWindow.module.css";
import { WebcamUnavailable } from "./WebcamUnavailable";

/** Renders the floating camera and its docked recording controls. */
export function FloatingWebcamPreviewView({
	preview,
	hudBar,
	finishHudTransition,
	handleHudMouseEnter,
	handleHudMouseLeave,
	title,
}: {
	preview: ReturnType<typeof useWebcamPreviewOverlay>;
	hudBar: ReactNode;
	finishHudTransition: () => void;
	handleHudMouseEnter: () => void;
	handleHudMouseLeave: MouseEventHandler<HTMLDivElement>;
	title: string;
}) {
	const {
		recordingWebcamPreviewContainerRef,
		webcamPreviewOffset,
		webcamPreviewSize,
		webcamPreviewRoundness,
		webcamPreviewShape,
		handleWebcamPreviewPointerDown,
		handleWebcamPreviewPointerOver,
		handleWebcamPreviewPointerLeave,
		handleWebcamPreviewPointerMove,
		handleWebcamPreviewPointerUp,
		handleWebcamPreviewResizePointerDown,
		handleWebcamPreviewResizePointerMove,
		handleWebcamPreviewResizePointerUp,
		setRecordingWebcamPreviewNode,
		webcamPreviewError,
	} = preview;
	const shape = webcamPreviewShape ?? "rectangle";
	const clipPath = getWebcamClipPath(
		webcamPreviewRoundness,
		webcamPreviewSize.width,
		webcamPreviewSize.height,
		shape,
	);

	return (
		<div
			ref={recordingWebcamPreviewContainerRef}
			onPointerDownCapture={finishHudTransition}
			data-floating-webcam-preview
			data-webcam-preview-shape={shape}
			className={`${styles.recordingWebcamPreview} ${styles.electronNoDrag} pointer-events-auto`}
			data-hud-interactive
			title={title}
			style={{
				width: webcamPreviewSize.width,
				height: webcamPreviewSize.height,
				transform: `translate(${webcamPreviewOffset.x}px, ${webcamPreviewOffset.y}px)`,
			}}
			onMouseEnter={handleHudMouseEnter}
			onMouseLeave={handleHudMouseLeave}
			onPointerDown={handleWebcamPreviewPointerDown}
			onPointerOver={handleWebcamPreviewPointerOver}
			onPointerLeave={handleWebcamPreviewPointerLeave}
			onPointerMove={handleWebcamPreviewPointerMove}
			onPointerUp={handleWebcamPreviewPointerUp}
			onPointerCancel={handleWebcamPreviewPointerUp}
			onLostPointerCapture={handleWebcamPreviewPointerUp}
		>
			{hudBar}
			<div
				className="absolute inset-0"
				style={{ filter: "drop-shadow(0 3px 10px rgb(0 0 0 / 0.14))" }}
			>
				{webcamPreviewError ? (
					<WebcamUnavailable error={webcamPreviewError} floating clipPath={clipPath} />
				) : (
					<video
						ref={setRecordingWebcamPreviewNode}
						className={styles.recordingWebcamPreviewVideo}
						muted
						playsInline
						style={{
							transform: "scaleX(-1)",
							clipPath,
						}}
					/>
				)}
			</div>
			{WEBCAM_PREVIEW_RESIZE_HANDLES.map((handle) => (
				<div
					key={handle}
					data-resize-handle={handle}
					aria-hidden="true"
					className={styles.recordingWebcamPreviewResizeHandle}
					onPointerDown={handleWebcamPreviewResizePointerDown}
					onPointerMove={handleWebcamPreviewResizePointerMove}
					onPointerUp={handleWebcamPreviewResizePointerUp}
					onPointerCancel={handleWebcamPreviewResizePointerUp}
				/>
			))}
		</div>
	);
}
