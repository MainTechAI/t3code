import { useGT } from "gt-react";
import { AudioLinesIcon, LockIcon, SquareIcon, Trash2Icon, VideoIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent } from "react";

import {
  formatAudioRecordingDuration,
  noteSeconds,
  type NoteKind,
  type VoiceAudioRecorderController,
} from "~/speech/useVoiceAudioRecorder";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";

function LevelMeter({ stream }: { readonly stream: MediaStream }) {
  const meter = useRef<HTMLDivElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sample real microphone peaks locally while recording
  useEffect(() => {
    const element = meter.current;
    if (!element || typeof AudioContext === "undefined") return;
    const context = new AudioContext();
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const bars = Array.from(element.querySelectorAll("span"));
    const timer = setInterval(() => {
      analyser.getFloatTimeDomainData(samples);
      let peak = 0;
      for (const sample of samples) peak = Math.max(peak, Math.abs(sample));
      for (let i = 1; i < bars.length; i++) bars[i - 1]!.style.transform = bars[i]!.style.transform;
      bars.at(-1)!.style.transform = `scaleY(${Math.min(1, 0.12 + peak * 3)})`;
    }, 100);
    return () => {
      clearInterval(timer);
      source.disconnect();
      void context.close();
    };
  }, [stream]);
  return (
    <div
      ref={meter}
      aria-hidden
      className="flex h-4 items-center gap-0.5 motion-reduce:hidden @max-[460px]/composer-surface:hidden"
    >
      {Array.from({ length: 14 }, (_, index) => (
        <span
          key={index}
          className="h-full w-0.5 rounded-full bg-current"
          style={{ transform: "scaleY(0.12)" }}
        />
      ))}
    </div>
  );
}

function CameraBubble({
  stream,
  progress,
}: {
  readonly stream: MediaStream;
  readonly progress: number;
}) {
  const video = useRef<HTMLVideoElement>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attach the live preview without feeding audio back to the microphone
  useEffect(() => {
    const node = video.current;
    if (!node) return;
    node.srcObject = stream;
    return () => {
      node.srcObject = null;
    };
  }, [stream]);
  return (
    <div
      aria-hidden
      className="pointer-events-none absolute end-0 bottom-full z-20 mb-3 size-[min(42vw,28vh,12rem)] rounded-full p-1 shadow-xl motion-safe:animate-step-in"
      style={{
        background: `conic-gradient(var(--color-primary) ${progress}%, var(--color-muted) 0)`,
      }}
    >
      <video
        ref={video}
        muted
        autoPlay
        playsInline
        className="size-full -scale-x-100 rounded-full bg-black object-cover"
      />
    </div>
  );
}

export function ComposerAudioRecorderPill({
  recorder,
  showRecordButton = false,
  disabled = false,
}: {
  readonly recorder: VoiceAudioRecorderController;
  readonly showRecordButton?: boolean | undefined;
  readonly disabled?: boolean | undefined;
}) {
  const gt = useGT();
  const gesture = useRef<{ id: number; x: number; y: number; time: number } | null>(null);
  const [locked, setLocked] = useState(false);
  const begin = (event: PointerEvent<HTMLButtonElement>, kind: NoteKind) => {
    if (!event.isPrimary || event.button !== 0 || disabled) return;
    event.preventDefault();
    event.currentTarget.parentElement?.setPointerCapture(event.pointerId);
    gesture.current = {
      id: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      time: event.timeStamp,
    };
    setLocked(false);
    void recorder.start(kind);
  };
  const button = (kind: NoteKind, label: string) => (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-sm"
          variant="ghost"
          aria-label={label}
          disabled={disabled}
          onPointerDown={(event) => begin(event, kind)}
          onClick={(event) => {
            if (event.detail === 0) {
              setLocked(true);
              void recorder.start(kind);
            }
          }}
          className="shrink-0 touch-none"
        />
      }
      label={label}
    >
      {kind === "audio" ? <AudioLinesIcon /> : <VideoIcon />}
    </SharedTooltipTrigger>
  );
  if (recorder.error)
    return (
      <div role="alert" className="flex max-w-56 items-center gap-1 text-xs text-destructive">
        <span className="line-clamp-2">{recorder.error}</span>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Dismiss`}
          onClick={recorder.dismissError}
        >
          <XIcon />
        </Button>
      </div>
    );
  if (!recorder.active && (!showRecordButton || !recorder.available)) return null;
  const video = recorder.kind === "video";
  const stop = gt`Stop and attach recording`;
  const discard = gt`Discard recording`;
  return (
    <div
      className="relative flex shrink-0 touch-none items-center gap-0.5"
      onPointerMove={(event) => {
        const press = gesture.current;
        if (!press || press.id !== event.pointerId) return;
        if (press.x - event.clientX > 72) {
          gesture.current = null;
          recorder.cancel();
        } else if (press.y - event.clientY > 50) {
          gesture.current = null;
          setLocked(true);
        }
      }}
      onPointerUp={(event) => {
        const press = gesture.current;
        if (!press || press.id !== event.pointerId) return;
        gesture.current = null;
        if (event.timeStamp - press.time >= 350) recorder.stop();
        else setLocked(true);
      }}
      onPointerCancel={() => {
        if (gesture.current) recorder.cancel();
        gesture.current = null;
      }}
    >
      {recorder.active ? (
        <div className="flex items-center gap-1.5 rounded-full bg-destructive/10 px-1 text-xs font-medium text-foreground motion-safe:animate-step-in">
          {video && recorder.stream ? (
            <CameraBubble
              stream={recorder.stream}
              progress={(recorder.elapsedSeconds * 100) / noteSeconds("video")}
            />
          ) : null}
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={discard}
                onClick={recorder.cancel}
              />
            }
            className="pointer-events-none"
            label={discard}
          >
            <Trash2Icon />
          </SharedTooltipTrigger>
          {recorder.phase === "recording" ? (
            <>
              {locked ? (
                <LockIcon aria-hidden className="size-3 text-destructive" />
              ) : (
                <span aria-hidden className="size-2 rounded-full bg-destructive" />
              )}
              <span className="tabular-nums">
                {formatAudioRecordingDuration(recorder.elapsedSeconds)}
              </span>
              {recorder.stream ? <LevelMeter stream={recorder.stream} /> : null}
              <SharedTooltipTrigger
                render={
                  <Button
                    type="button"
                    size="icon-xs"
                    variant="ghost"
                    aria-label={stop}
                    onClick={recorder.stop}
                  />
                }
                className="pointer-events-none"
                label={stop}
              >
                <SquareIcon className="fill-current" />
              </SharedTooltipTrigger>
            </>
          ) : (
            <Spinner size="sm" />
          )}
        </div>
      ) : (
        <>
          {button("audio", gt`Record voice note`)}
          {button("video", gt`Record video note`)}
        </>
      )}
    </div>
  );
}
