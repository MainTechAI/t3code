import { useGT } from "gt-react";
import { AudioLinesIcon, XIcon } from "lucide-react";

import {
  formatAudioRecordingDuration,
  type VoiceAudioRecorderController,
} from "~/speech/useVoiceAudioRecorder";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { StopGlyph } from "./ComposerSpeechButton";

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
  const recordLabel = gt({
    context: "attach menu item, records raw microphone audio",
  })`Record voice note`;

  if (recorder.active) {
    const busy = recorder.phase === "starting" || recorder.phase === "stopping";
    return (
      <div
        role="status"
        aria-live="polite"
        className="flex items-center gap-1.5 rounded-full border border-destructive/30 bg-destructive/10 py-0.5 ps-2.5 pe-1 text-xs text-foreground"
      >
        {busy ? (
          <Spinner aria-hidden size="sm" />
        ) : (
          <span
            aria-hidden="true"
            className="size-2 shrink-0 animate-pulse rounded-full bg-destructive"
          />
        )}
        <span className="tabular-nums font-medium">
          {recorder.phase === "starting"
            ? gt`Starting voice note…`
            : formatAudioRecordingDuration(recorder.elapsedSeconds)}
        </span>
        {recorder.phase === "recording" ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Stop and attach voice note`}
                onClick={recorder.stop}
              />
            }
            label={gt`Stop and attach voice note`}
          >
            <StopGlyph />
          </SharedTooltipTrigger>
        ) : null}
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Discard voice note`}
              onClick={recorder.cancel}
            />
          }
          label={gt`Discard voice note`}
        >
          <XIcon className="size-3.5" />
        </SharedTooltipTrigger>
      </div>
    );
  }

  if (recorder.error) {
    return (
      <div
        role="alert"
        className="flex max-w-64 items-center gap-1 rounded-full border border-destructive/30 bg-destructive/10 py-0.5 ps-2.5 pe-1 text-xs text-destructive"
      >
        <span className="truncate">{recorder.error}</span>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Dismiss voice note error`}
          onClick={recorder.dismissError}
        >
          <XIcon className="size-3.5" />
        </Button>
      </div>
    );
  }

  if (showRecordButton && recorder.available) {
    return (
      <SharedTooltipTrigger
        render={
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label={recordLabel}
            disabled={disabled}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => void recorder.start()}
            className="shrink-0"
          />
        }
        label={recordLabel}
      >
        <AudioLinesIcon />
      </SharedTooltipTrigger>
    );
  }

  return null;
}
