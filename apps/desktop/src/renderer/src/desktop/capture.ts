/**
 * 远程桌面 B 端的隐藏截屏窗口（十第 2 步，docs/远程多平台与联机方式计划.md §14.2、§14.3）。
 *
 * 主进程告诉这里要多少帧、多大、多少码率（A 正在操作满帧、看得见没操作 2 帧、看不见停）。
 * 这里用 Electron 的屏幕截取拿画面，按大小缩到画布上，用 WebCodecs 编码（能用 H.264 硬件编码就用，不行用 VP8），
 * 编好的一帧交给主进程写进画面通道。帧数是 0 时停截屏、关编码器。编码器积压时丢这一帧（只发最新的）；
 * 主进程说通道堵了就先不编，通了以后第一帧是关键帧。
 * e2e 用假画面（地址里 fake=1）：不截真屏幕（开发机正被人用着）。
 * 这个页面不显示给人看，界面文字一概不放（发给主进程的出错原因写英文）。
 */

interface DesktopApi {
  send(channel: string, payload: unknown): void;
  on(channel: string, listener: (payload: unknown) => void): () => void;
}

interface Control {
  readonly fps: number;
  readonly maxWidth: number;
  readonly bitrate: number;
}

const api = (window as unknown as { ffpaneDesktop: DesktopApi }).ffpaneDesktop;
const params = new URLSearchParams(location.search);
const sourceId = params.get("source") ?? "";
const fake = params.get("fake") === "1";

let control: Control = { fps: 0, maxWidth: 0, bitrate: 0 };
let paused = false;
let forceKey = true;
let stream: MediaStream | undefined;
let video: HTMLVideoElement | undefined;
let encoder: VideoEncoder | undefined;
let encoderKey = "";
let timer: number | undefined;
let timestamp = 0;
let fakeTick = 0;
const canvas = document.createElement("canvas");
const context = canvas.getContext("2d");

function even(value: number): number {
  return Math.max(2, Math.floor(value / 2) * 2);
}

async function startSource(): Promise<void> {
  if (fake || stream !== undefined) {
    return;
  }
  stream = await navigator.mediaDevices.getUserMedia({
    audio: false,
    video: {
      mandatory: {
        chromeMediaSource: "desktop",
        chromeMediaSourceId: sourceId,
        maxFrameRate: 30,
      },
    },
  } as unknown as MediaStreamConstraints);
  const element = document.createElement("video");
  element.muted = true;
  element.srcObject = stream;
  await element.play();
  video = element;
}

function stopSource(): void {
  for (const track of stream?.getTracks() ?? []) {
    track.stop();
  }
  stream = undefined;
  video?.pause();
  video = undefined;
}

function sourceSize(): { readonly width: number; readonly height: number } {
  if (fake) {
    return { width: 1280, height: 720 };
  }
  return { width: video?.videoWidth ?? 0, height: video?.videoHeight ?? 0 };
}

/** 假画面：会动的色块和计数（e2e 用来看画面在变）。 */
function drawFake(width: number, height: number): void {
  if (context === null) {
    return;
  }
  fakeTick += 1;
  context.fillStyle = `hsl(${(fakeTick * 7) % 360} 60% 40%)`;
  context.fillRect(0, 0, width, height);
  context.fillStyle = "#ffffff";
  const size = Math.round(height / 6);
  context.fillRect((fakeTick * 13) % Math.max(1, width - size), height / 3, size, size);
  context.font = `${Math.round(height / 12)}px sans-serif`;
  context.fillText(`FF-pane fake screen ${fakeTick}`, 20, Math.round(height / 8));
}

async function ensureEncoder(width: number, height: number): Promise<boolean> {
  const key = `${width}x${height}@${control.bitrate}`;
  if (encoder !== undefined && encoderKey === key && encoder.state === "configured") {
    return true;
  }
  encoder?.close();
  encoder = undefined;
  const base = {
    width,
    height,
    bitrate: control.bitrate,
    framerate: Math.max(1, control.fps),
    latencyMode: "realtime" as const,
  };
  const candidates: VideoEncoderConfig[] = [
    {
      ...base,
      codec: "avc1.42E01F",
      hardwareAcceleration: "prefer-hardware",
      avc: { format: "annexb" },
    },
    { ...base, codec: "vp8" },
  ];
  for (const config of candidates) {
    const support = await VideoEncoder.isConfigSupported(config).catch(() => undefined);
    if (support?.supported !== true) {
      continue;
    }
    const created = new VideoEncoder({
      output: (chunk) => {
        const data = new Uint8Array(chunk.byteLength);
        chunk.copyTo(data);
        api.send("desktop:capture-chunk", {
          key: chunk.type === "key",
          timestamp: chunk.timestamp,
          data: data.buffer,
        });
      },
      error: (error) => {
        api.send("desktop:capture-error", `encoder: ${String(error)}`);
        encoderKey = "";
      },
    });
    created.configure(config);
    encoder = created;
    encoderKey = key;
    forceKey = true;
    api.send("desktop:capture-config", { codec: config.codec, width, height });
    return true;
  }
  api.send("desktop:capture-error", "no supported video encoder (H.264, VP8)");
  return false;
}

async function tick(): Promise<void> {
  if (paused || control.fps === 0) {
    return;
  }
  const source = sourceSize();
  if (source.width === 0 || source.height === 0) {
    return;
  }
  const scale = Math.min(1, control.maxWidth / source.width);
  const width = even(source.width * scale);
  const height = even(source.height * scale);
  if (!(await ensureEncoder(width, height)) || encoder === undefined) {
    return;
  }
  // 编码器积压：丢这一帧，只发最新的
  if (encoder.encodeQueueSize > 2) {
    return;
  }
  canvas.width = width;
  canvas.height = height;
  if (fake) {
    drawFake(width, height);
  } else if (video !== undefined) {
    context?.drawImage(video, 0, 0, width, height);
  }
  const frame = new VideoFrame(canvas, { timestamp });
  timestamp += Math.round(1_000_000 / control.fps);
  encoder.encode(frame, { keyFrame: forceKey });
  forceKey = false;
  frame.close();
}

function schedule(): void {
  if (timer !== undefined) {
    clearInterval(timer);
    timer = undefined;
  }
  if (control.fps > 0) {
    timer = window.setInterval(() => void tick(), Math.round(1000 / control.fps));
  }
}

function stopAll(): void {
  if (timer !== undefined) {
    clearInterval(timer);
    timer = undefined;
  }
  stopSource();
  encoder?.close();
  encoder = undefined;
  encoderKey = "";
}

api.on("desktop:capture-control", (raw) => {
  const next = raw as Partial<Control> & { readonly paused?: boolean; readonly keyframe?: boolean };
  if (next.paused !== undefined) {
    const was = paused;
    paused = next.paused;
    if (was && !paused) {
      forceKey = true;
    }
  }
  if (next.keyframe === true) {
    forceKey = true;
  }
  if (next.fps === undefined) {
    return;
  }
  control = {
    fps: next.fps,
    maxWidth: next.maxWidth ?? control.maxWidth,
    bitrate: next.bitrate ?? control.bitrate,
  };
  if (control.fps === 0) {
    // 看不见：停截屏、停编码，只留连接（§14.2）
    stopAll();
    return;
  }
  void startSource().then(
    () => {
      forceKey = true;
      schedule();
    },
    (error: unknown) => {
      api.send("desktop:capture-error", `capture: ${String(error)}`);
    },
  );
});

window.addEventListener("beforeunload", stopAll);

// 当成模块（两个小页面的顶层变量各管各的）
export {};
