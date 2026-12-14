import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { MICROPHONE_PERMISSION_ERROR } from "@t3tools/client-runtime/voice-input";
import { msg } from "gt-react";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "~/hooks/useStableCallback";
import { m } from "~/i18n/messages";
import { chooseRecordingMicrophone } from "./browserMicrophones";
import { requestMicrophone } from "./requestMicrophone";

const MAX_VOICE_NOTE_SECONDS = 5 * 60;

const PREFERRED_RECORDING_MIME_TYPES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
] as const;

export type VoiceAudioRecorderPhase = "idle" | "starting" | "recording" | "stopping";

export function pickRecordingMimeType(
  isTypeSupported: (mimeType: string) => boolean,
): string | undefined {
  for (const candidate of PREFERRED_RECORDING_MIME_TYPES) {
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
  recorder?: MediaRecorder;
  chunks: Blob[];
  startedAt?: number;
  elapsedTimer?: ReturnType<typeof setInterval>;
  maxDurationTimer?: ReturnType<typeof setTimeout>;
  discarded: boolean;
}

export interface VoiceAudioRecorderController {
  readonly available: boolean;
  readonly phase: VoiceAudioRecorderPhase;
  readonly active: boolean;
  readonly elapsedSeconds: number;
  readonly error: string | null;
  readonly start: () => Promise<void>;
  readonly stop: () => void;
  readonly cancel: () => void;
  readonly dismissError: () => void;
}

/**
 * Records raw audio from the user's preferred microphone (configured in Settings -> Voice)
 * and delivers a ready-to-attach File object without running speech-to-text transcription.
 */
export function useVoiceAudioRecorder(input: {
  readonly disabled?: boolean | undefined;
  readonly onRecorded: (file: File) => void;
}): VoiceAudioRecorderController {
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
      current.stream?.getTracks().forEach((track) => track.stop());
    }
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- releases the active microphone stream and timers on unmount
  useEffect(() => () => releaseCapture(true), [releaseCapture]);

  const cancel = useStableCallback(() => {
    releaseCapture(true);
    setElapsedSeconds(0);
    setPhase("idle");
  });

  const stop = useStableCallback(() => {
    const current = captureRef.current;
    if (!current || !current.recorder || current.recorder.state === "inactive") {
      cancel();
      return;
    }
    setPhase("stopping");
    clearInterval(current.elapsedTimer);
    clearTimeout(current.maxDurationTimer);
    current.recorder.stop();
  });

  const start = useStableCallback(async () => {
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

    const current: ActiveCapture = { chunks: [], discarded: false };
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

      const mimeType =
        typeof MediaRecorder.isTypeSupported === "function"
          ? pickRecordingMimeType((candidate) => MediaRecorder.isTypeSupported(candidate))
          : undefined;
      const recorder = mimeType
        ? new MediaRecorder(stream, { mimeType })
        : new MediaRecorder(stream);
      current.recorder = recorder;

      for (const track of stream.getTracks()) {
        track.addEventListener(
          "ended",
          () => {
            if (captureRef.current !== current || current.discarded) return;
            releaseCapture(true);
            setElapsedSeconds(0);
            setPhase("idle");
            setError(m(msg("The microphone disconnected.")));
          },
          { once: true },
        );
      }

      recorder.addEventListener("dataavailable", ({ data }) => {
        if (captureRef.current === current && !current.discarded && data.size > 0) {
          current.chunks.push(data);
        }
      });

      recorder.addEventListener("error", () => {
        if (captureRef.current !== current) return;
        releaseCapture(true);
        setElapsedSeconds(0);
        setPhase("idle");
        setError(m(msg("Could not record from the selected microphone.")));
      });

      recorder.addEventListener("stop", () => {
        clearInterval(current.elapsedTimer);
        clearTimeout(current.maxDurationTimer);
        current.stream?.getTracks().forEach((track) => track.stop());
        if (captureRef.current === current) {
          captureRef.current = null;
        }
        setElapsedSeconds(0);
        setPhase("idle");

        if (current.discarded) return;
        const resolvedMime = recorder.mimeType || mimeType || "audio/webm";
        const blob = new Blob(current.chunks, { type: resolvedMime });
        if (blob.size === 0) {
          setError(m(msg("No audio was captured from the selected microphone.")));
          return;
        }
        const file = new File([blob], buildVoiceNoteFilename(resolvedMime), {
          type: resolvedMime,
          lastModified: Date.now(),
        });
        onRecordedStable(file);
      });

      current.startedAt = performance.now();
      recorder.start(250);
      setPhase("recording");

      current.elapsedTimer = setInterval(() => {
        if (captureRef.current !== current || current.startedAt === undefined) return;
        setElapsedSeconds(Math.floor((performance.now() - current.startedAt) / 1_000));
      }, 250);

      current.maxDurationTimer = setTimeout(() => {
        if (captureRef.current === current && recorder.state !== "inactive") {
          stop();
        }
      }, MAX_VOICE_NOTE_SECONDS * 1_000);
    } catch (caught) {
      if (captureRef.current !== current) return;
      releaseCapture(true);
      setElapsedSeconds(0);
      setPhase("idle");
      const name =
        typeof caught === "object" && caught !== null && "name" in caught ? caught.name : "";
      setError(
        name === "NotAllowedError" || name === "PermissionDeniedError"
          ? m(MICROPHONE_PERMISSION_ERROR)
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
    stop,
    cancel,
    dismissError,
  };
}
