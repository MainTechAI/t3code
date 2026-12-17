import { expect, it, vi } from "vite-plus/test";
import { render } from "../../test/render";
import { ComposerAudioRecorderPill } from "../components/chat/ComposerAudioRecorderPill";
import { SharedTooltipProvider } from "../components/ui/shared-tooltip";
import { useVoiceAudioRecorder } from "./useVoiceAudioRecorder";

it("records with Chromium, releases both devices, and drops captures on draft changes", async () => {
  const context = new AudioContext();
  const oscillator = context.createOscillator();
  oscillator.start();
  const canvas = document.createElement("canvas");
  const paint = canvas.getContext("2d")!;
  const tracks: MediaStreamTrack[] = [];
  const media = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockImplementation(async (constraints) => {
      const destination = context.createMediaStreamDestination();
      oscillator.connect(destination);
      const stream = constraints?.video ? canvas.captureStream(24) : destination.stream;
      tracks.push(...stream.getTracks());
      return stream;
    });
  const recorded = vi.fn<(file: File, send: boolean) => void>();
  function Probe({ owner }: { readonly owner: string }) {
    const recorder = useVoiceAudioRecorder({ owner, onRecorded: recorded });
    return (
      <div style={{ padding: "200px 48px 80px" }}>
        <SharedTooltipProvider>
          <ComposerAudioRecorderPill recorder={recorder} showRecordButton />
          <button type="button" onClick={recorder.send}>
            Send
          </button>
        </SharedTooltipProvider>
      </div>
    );
  }
  try {
    await using screen = await render(<Probe owner="one" />);
    const button = (name: string) => screen.getByRole("button", { name });
    await button("Record video note").click();
    await context.resume();
    paint.fillRect(0, 0, 100, 100);
    await vi.waitFor(
      () => {
        paint.fillStyle = context.currentTime % 0.2 < 0.1 ? "green" : "red";
        paint.fillRect(0, 0, 100, 100);
        expect(context.currentTime).toBeGreaterThan(1);
        expect(screen.container.querySelector("video")?.currentTime).toBeGreaterThan(0.5);
      },
      { timeout: 5000 },
    );
    await expect.element(button("Stop and attach recording")).toBeVisible();
    const preview = screen.container.querySelector("video")!;
    expect(preview.videoWidth).toBe(480);
    expect(preview.videoHeight).toBe(480);
    const sample = document.createElement("canvas").getContext("2d")!;
    sample.drawImage(preview, 0, 0, 100, 100);
    expect([...sample.getImageData(0, 0, 1, 1).data]).toEqual([0, 0, 0, 255]);
    await button("Send").click();
    await vi.waitFor(() =>
      expect(recorded, screen.container.textContent ?? "").toHaveBeenCalledOnce(),
    );
    const [video, send] = recorded.mock.calls[0]!;
    expect(send).toBe(true);
    expect(video.type).toMatch(/^video\//);
    expect(video.size).toBeGreaterThan(0);
    expect(tracks.every((track) => track.readyState === "ended")).toBe(true);
    await button("Record voice note").click();
    await expect.element(button("Stop and attach recording")).toBeVisible();
    await expect.element(screen.getByText("0:01")).toBeVisible();
    await button("Stop and attach recording").click();
    await vi.waitFor(() => expect(recorded).toHaveBeenCalledTimes(2));
    const [audio, autoSend] = recorded.mock.calls[1]!;
    expect(audio.type).toMatch(/^audio\//);
    expect(audio.size).toBeGreaterThan(0);
    expect(autoSend).toBe(false);
    const decoded = await context.decodeAudioData(await audio.arrayBuffer());
    expect(decoded.duration).toBeGreaterThan(0);
    await button("Record voice note").click();
    await expect.element(button("Stop and attach recording")).toBeVisible();
    await screen.rerender(<Probe owner="two" />);
    await expect.element(button("Record voice note")).toBeVisible();
    expect(tracks.every((track) => track.readyState === "ended")).toBe(true);
    expect(recorded).toHaveBeenCalledTimes(2);
  } finally {
    media.mockRestore();
    oscillator.stop();
    await context.close();
  }
});

it("releases a late camera grant if the microphone disconnected during the prompt", async () => {
  const audio = new AudioContext();
  const microphone = audio.createMediaStreamDestination().stream;
  const camera = document.createElement("canvas").captureStream(24);
  const grant = Promise.withResolvers<MediaStream>();
  const media = vi
    .spyOn(navigator.mediaDevices, "getUserMedia")
    .mockResolvedValueOnce(microphone)
    .mockImplementationOnce(() => grant.promise);
  const recorded = vi.fn();
  function Probe() {
    const recorder = useVoiceAudioRecorder({ owner: "draft", onRecorded: recorded });
    return (
      <button type="button" onClick={() => void recorder.start("video")}>
        {recorder.error ?? recorder.phase}
      </button>
    );
  }
  try {
    await using screen = await render(<Probe />);
    const button = screen.getByRole("button");
    await button.click();
    await vi.waitFor(() => expect(media).toHaveBeenCalledTimes(2));
    const [mic] = microphone.getAudioTracks();
    mic!.stop();
    mic!.dispatchEvent(new Event("ended"));
    grant.resolve(camera);
    await expect.element(button).toHaveTextContent("Camera or microphone disconnected.");
    await vi.waitFor(() => expect(camera.getVideoTracks()[0]?.readyState).toBe("ended"));
    expect(recorded).not.toHaveBeenCalled();
  } finally {
    grant.resolve(camera);
    media.mockRestore();
    for (const track of [...microphone.getTracks(), ...camera.getTracks()]) track.stop();
    await audio.close();
  }
});
