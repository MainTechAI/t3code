import { describe, expect, it } from "vite-plus/test";

import {
  buildVoiceNoteFilename,
  extensionForAudioMimeType,
  formatAudioRecordingDuration,
  pickRecordingMimeType,
  noteSeconds,
} from "./useVoiceAudioRecorder";

describe("useVoiceAudioRecorder helpers", () => {
  it("picks the highest-priority supported recording MIME type", () => {
    expect(pickRecordingMimeType((type) => type === "audio/webm;codecs=opus")).toBe(
      "audio/webm;codecs=opus",
    );
    expect(pickRecordingMimeType((type) => type === "audio/mp4")).toBe("audio/mp4");
    expect(pickRecordingMimeType(() => false)).toBeUndefined();
  });

  it("maps audio MIME types to file extensions and timestamps filenames", () => {
    expect(extensionForAudioMimeType("audio/webm;codecs=opus")).toBe("webm");
    expect(extensionForAudioMimeType("audio/mp4")).toBe("m4a");
    expect(extensionForAudioMimeType("audio/ogg;codecs=opus")).toBe("ogg");
    expect(extensionForAudioMimeType("audio/wav")).toBe("wav");

    const now = new Date(2026, 11, 14, 4, 45, 9);
    expect(buildVoiceNoteFilename("audio/webm;codecs=opus", now)).toBe(
      "voice-note-20261214-044509.webm",
    );
    expect(buildVoiceNoteFilename("audio/mp4", now)).toBe("voice-note-20261214-044509.m4a");
  });

  it("keeps camera formats and the one-minute cap separate from audio", () => {
    const now = new Date(2026, 11, 14, 4, 45, 9);
    expect(pickRecordingMimeType((type) => type === "audio/webm", "video")).toBeUndefined();
    expect(pickRecordingMimeType((type) => type === "video/mp4", "video")).toBe("video/mp4");
    expect(buildVoiceNoteFilename("video/webm;codecs=vp8,opus", now)).toBe(
      "round-note-20261214-044509.webm",
    );
    expect(buildVoiceNoteFilename("video/mp4", now)).toBe("round-note-20261214-044509.mp4");
    expect(noteSeconds("video")).toBe(60);
    expect(noteSeconds("audio")).toBe(300);
  });

  it("formats elapsed recording durations cleanly", () => {
    expect(formatAudioRecordingDuration(0)).toBe("0:00");
    expect(formatAudioRecordingDuration(9.8)).toBe("0:09");
    expect(formatAudioRecordingDuration(75)).toBe("1:15");
  });
});
