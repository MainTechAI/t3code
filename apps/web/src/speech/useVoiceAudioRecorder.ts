import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { MICROPHONE_PERMISSION_ERROR } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-react";
import { useLayoutEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import { requestMicrophone } from "./requestMicrophone";

export type NoteKind = "audio" | "video";

export const noteSeconds = (kind: NoteKind) => (kind === "video" ? 60 : 300);

const videoTypes = ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"];

const PREFERRED_RECORDING_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
] as const;

export type VoiceAudioRecorderPhase = "idle" | "starting" | "recording" | "stopping";

export function pickRecordingMimeType(
  isTypeSupported: (mimeType: string) => boolean,
  kind: NoteKind = "audio",
): string | undefined {
  for (const candidate of kind === "video" ? videoTypes : PREFERRED_RECORDING_MIME_TYPES) {
    if (isTypeSupported(candidate)) return candidate;
  }
  return undefined;
}

export function extensionForAudioMimeType(mimeType: string): string {
  const base = mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
  switch (base) {
    case "audio/mp4":
    case "audio/x-m4a":
    case "audio/aac":
      return "m4a";
    case "audio/ogg":
      return "ogg";
    case "audio/wav":
    case "audio/x-wav":
      return "wav";
    case "audio/mpeg":
      return "mp3";
    default:
      return "webm";
  }
}

export function buildVoiceNoteFilename(mimeType: string, now: Date = new Date()): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    "-",
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join("");
  if (mimeType.startsWith("video/")) {
    return `round-note-${stamp}.${mimeType.startsWith("video/mp4") ? "mp4" : "webm"}`;
  }
  return `voice-note-${stamp}.${extensionForAudioMimeType(mimeType)}`;
}

export function formatAudioRecordingDuration(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(clamped / 60);
  const secs = clamped % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

interface ActiveCapture {
  stream?: MediaStream;
  closeCamera?: () => void;
  recorder?: MediaRecorder;
  chunks: Blob[];
  startedAt?: number;
  elapsedTimer?: ReturnType<typeof setInterval>;
  maxDurationTimer?: ReturnType<typeof setTimeout>;
  discarded: boolean;
  send?: boolean;
  owner: string;
}

export interface VoiceAudioRecorderController {
  readonly available: boolean;
  readonly phase: VoiceAudioRecorderPhase;
  readonly active: boolean;
  readonly elapsedSeconds: number;
  readonly error: string | null;
  readonly kind: NoteKind;
  readonly stream: MediaStream | null;
  readonly start: (kind?: NoteKind) => Promise<void>;
  readonly send: () => void;
  readonly stop: () => void;
  readonly cancel: () => void;
  readonly dismissError: () => void;
}

/**
 * Records a voice or video note using the preferred microphone (configured in Settings -> Voice)
 * and delivers a ready-to-attach File object without running speech-to-text transcription.
 */
export function useVoiceAudioRecorder(input: {
  readonly disabled?: boolean | undefined;
  readonly owner: string;
  readonly onRecorded: (file: File, send: boolean) => void;
}): VoiceAudioRecorderController {
  const [kind, setKind] = useState<NoteKind>("audio");
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [phase, setPhase] = useState<VoiceAudioRecorderPhase>("idle");
  const [elapsedSeconds, setElapsedSeconds] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const captureRef = useRef<ActiveCapture | null>(null);
  const onRecordedStable = useStableCallback(input.onRecorded);

  const available =
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== "undefined";

  const releaseCapture = useStableCallback((discard: boolean) => {
    const current = captureRef.current;
    if (!current) return;
    current.discarded = discard;
    if (discard) captureRef.current = null;
    clearInterval(current.elapsedTimer);
    clearTimeout(current.maxDurationTimer);
    if (current.recorder && current.recorder.state !== "inactive") {
      try {
        current.recorder.stop();
      } catch {
        // Ignore already-stopped MediaRecorder transitions.
      }
    }
    if (discard) {
      current.closeCamera?.();
      current.stream?.getTracks().forEach((track) => track.stop());
    }
  });

  const cancel = useStableCallback(() => {
    releaseCapture(true);
    setStream(null);
    setElapsedSeconds(0);
    setPhase("idle");
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the composer survives navigation but the device stream belongs to one draft
  useLayoutEffect(() => {
    if (input.disabled || (captureRef.current && captureRef.current.owner !== input.owner))
      cancel();
  }, [input.owner, input.disabled, cancel]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release device tracks even if a permission prompt resolves after unmount
  useLayoutEffect(() => () => releaseCapture(true), [releaseCapture]);

  const finish = useStableCallback((send: boolean) => {
    const current = captureRef.current;
    if (current?.recorder?.state === "inactive") return;
    if (!current || !current.recorder) {
      cancel();
      return;
    }
    current.send = send;
    setPhase("stopping");
    clearInterval(current.elapsedTimer);
    clearTimeout(current.maxDurationTimer);
    current.recorder.stop();
  });

  const start = useStableCallback(async (mode: NoteKind = "audio") => {
    if (input.disabled || captureRef.current !== null) return;
    setError(null);
    setElapsedSeconds(0);

    if (!available) {
      setError(
        m(
          msg("Voice note recording is unavailable in this browser. Use HTTPS or the desktop app."),
        ),
      );
      return;
    }

    setKind(mode);
    const current: ActiveCapture = { chunks: [], discarded: false, owner: input.owner };
    captureRef.current = current;
    setPhase("starting");

    try {
      const microphoneId = await chooseRecordingMicrophone();
      if (captureRef.current !== current || current.discarded) return;

      const stream = await requestMicrophone(microphoneId);
      if (captureRef.current !== current || current.discarded) {
        stream.getTracks().forEach((track) => track.stop());
        return;
      }
      current.stream = stream;
      // The microphone can end while the camera permission prompt is still open.
      const disconnected = () => {
        if (captureRef.current !== current || current.discarded) return;
        cancel();
        setError(
          mode === "video"
            ? m(msg("Camera or microphone disconnected."))
            : m(msg("The microphone disconnected.")),
        );
      };
      const watchDevice = (track: MediaStreamTrack | undefined): track is MediaStreamTrack => {
        if (!track || track.readyState === "ended") {
          disconnected();
          return false;
        }
        track.addEventListener("ended", disconnected, { once: true });
        return true;
      };
      if (!watchDevice(stream.getAudioTracks()[0])) return;
      if (mode === "video") {
        const camera = await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: "user",
            width: { ideal: 480 },
            height: { ideal: 480 },
            aspectRatio: { ideal: 1 },
            frameRate: { ideal: 24 },
          },
        });
        if (captureRef.current !== current) {
          camera.getTracks().forEach((track) => track.stop());
          return;
        }
        // Encode only what the circle shows. A CSS crop alone would send the hidden corners.
        const source = document.createElement("video");
        source.muted = true;
        source.playsInline = true;
        let frame = 0;
        current.closeCamera = () => {
          if (frame) source.cancelVideoFrameCallback(frame);
          source.srcObject = null;
          camera.getTracks().forEach((track) => track.stop());
        };
        if (!watchDevice(camera.getVideoTracks()[0])) return;
        source.srcObject = camera;
        await source.play();
        if (captureRef.current !== current) return;
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 480;
        const context = canvas.getContext("2d", { alpha: false })!;
        context.beginPath();
        context.arc(240, 240, 240, 0, Math.PI * 2);
        context.clip();
        const draw = () => {
          const { videoWidth: w, videoHeight: h } = source;
          const side = Math.min(w, h);
          if (side)
            context.drawImage(source, (w - side) / 2, (h - side) / 2, side, side, 0, 0, 480, 480);
          frame = source.requestVideoFrameCallback(draw);
        };
        const [track] = canvas.captureStream(24).getVideoTracks();
        if (!watchDevice(track)) return;
        stream.addTrack(track);
        draw();
      }
      setStream(stream);

      const mimeType =
        typeof MediaRecorder.isTypeSupported === "function"
          ? pickRecordingMimeType((candidate) => MediaRecorder.isTypeSupported(candidate), mode)
          : undefined;
      const recorder = new MediaRecorder(stream, {
        ...(mimeType ? { mimeType } : {}),
        ...(mode === "video" ? { videoBitsPerSecond: 1_000_000 } : {}),
      });
      current.recorder = recorder;

      recorder.addEventListener("dataavailable", ({ data }) => {
        if (captureRef.current === current && !current.discarded && data.size > 0) {
          current.chunks.push(data);
        }
      });

      recorder.addEventListener("error", () => {
        if (captureRef.current !== current) return;
        cancel();
        setError(m(msg("Could not record from the selected microphone.")));
      });

      recorder.addEventListener("stop", () => {
        clearInterval(current.elapsedTimer);
        clearTimeout(current.maxDurationTimer);
        current.closeCamera?.();
        current.stream?.getTracks().forEach((track) => track.stop());
        if (captureRef.current !== current || current.discarded) return;
        captureRef.current = null;
        setStream(null);
        setElapsedSeconds(0);
        setPhase("idle");

        const resolvedMime = (
          recorder.mimeType ||
          mimeType ||
          (mode === "video" ? "video/webm" : "audio/webm")
        ).split(";")[0]!;
        const blob = new Blob(current.chunks, { type: resolvedMime });
        if (blob.size === 0) {
          setError(m(msg("No audio was captured from the selected microphone.")));
          return;
        }
        const file = new File([blob], buildVoiceNoteFilename(resolvedMime), {
          type: resolvedMime,
          lastModified: Date.now(),
        });
        onRecordedStable(file, current.send === true);
      });

      current.startedAt = performance.now();
      recorder.start(250);
      setPhase("recording");

      current.elapsedTimer = setInterval(() => {
        if (captureRef.current !== current || current.startedAt === undefined) return;
        setElapsedSeconds(Math.floor((performance.now() - current.startedAt) / 1_000));
      }, 250);

      current.maxDurationTimer = setTimeout(
        () => {
          if (captureRef.current === current && recorder.state !== "inactive") {
            finish(false);
          }
        },
        noteSeconds(mode) * 1_000,
      );
    } catch (caught) {
      if (captureRef.current !== current) return;
      cancel();
      const name =
        typeof caught === "object" && caught !== null && "name" in caught ? caught.name : "";
      setError(
        name === "NotAllowedError" || name === "PermissionDeniedError"
          ? mode === "video"
            ? m(msg("Allow camera and microphone access to record video."))
            : m(MICROPHONE_PERMISSION_ERROR)
          : errorDisplayMessage(caught),
      );
    }
  });

  const dismissError = useStableCallback(() => setError(null));

  return {
    available,
    phase,
    active: phase !== "idle",
    elapsedSeconds,
    error,
    start,
    stream,
    kind,
    stop: () => finish(false),
    send: () => finish(true),
    cancel,
    dismissError,
  };
}
