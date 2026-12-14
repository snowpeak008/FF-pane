/**
 * 远程桌面 A 端看画面的小页面（十第 3 步，docs/远程多平台与联机方式计划.md §14.2、§14.3）。
 *
 * 主进程把画面通道上的消息转过来：config（编码、大小）、frame（一帧）、ready（屏幕列表）、screen（现在看的屏）。
 * 这里用 WebCodecs 解码、画到画布上；解码出错就重来、向 B 要关键帧；没等到关键帧之前的帧不解（解了也是花的）。
 * 页面关掉时释放解码器。界面上的字由主进程给（这里不放中文）。
 * window.__ffDesktopStats 给 e2e 看：收到几帧、解出几帧、画布多大。
 */

interface DesktopApi {
  send(channel: string, payload: unknown): void;
  on(channel: string, listener: (payload: unknown) => void): () => void;
}

interface Labels {
  readonly fullscreen?: string;
  readonly screen?: string;
  readonly release?: string;
}

const api = (window as unknown as { ffpaneDesktop: DesktopApi }).ffpaneDesktop;
const canvas = document.getElementById("screen") as HTMLCanvasElement;
const overlay = document.getElementById("overlay") as HTMLDivElement;
const statusLine = document.getElementById("status") as HTMLSpanElement;
const screens = document.getElementById("screens") as HTMLSelectElement;
const fullscreen = document.getElementById("fullscreen") as HTMLButtonElement;
const context = canvas.getContext("2d");

const stats = { received: 0, decoded: 0, width: 0, height: 0, codec: "", viewState: "" };
(window as unknown as { __ffDesktopStats: typeof stats }).__ffDesktopStats = stats;

let decoder: VideoDecoder | undefined;
let codec = "";
let waitingKey = true;
let labels: Labels = {};

function resetDecoder(): void {
  try {
    decoder?.close();
  } catch {
    // 已经关了
  }
  decoder = undefined;
  waitingKey = true;
}

function configure(nextCodec: string, width: number, height: number): void {
  resetDecoder();
  codec = nextCodec;
  stats.codec = nextCodec;
  decoder = new VideoDecoder({
    output: (frame) => {
      if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
        canvas.width = frame.displayWidth;
        canvas.height = frame.displayHeight;
      }
      context?.drawImage(frame, 0, 0);
      stats.decoded += 1;
      stats.width = frame.displayWidth;
      stats.height = frame.displayHeight;
      frame.close();
    },
    error: () => {
      // 解码出错：重来，要关键帧
      configure(codec, width, height);
      api.send("desktop:view-control", { type: "keyframe" });
    },
  });
  decoder.configure({
    codec: nextCodec,
    codedWidth: width,
    codedHeight: height,
    optimizeForLatency: true,
  });
}

api.on("desktop:view-message", (raw) => {
  const message = raw as
    | { readonly kind: "json"; readonly value: Record<string, unknown> }
    | {
        readonly kind: "frame";
        readonly key: boolean;
        readonly timestamp: number;
        readonly data: ArrayBuffer;
      };
  if (message.kind === "json") {
    const value = message.value;
    if (
      value["type"] === "config" &&
      typeof value["codec"] === "string" &&
      typeof value["width"] === "number" &&
      typeof value["height"] === "number"
    ) {
      configure(value["codec"], value["width"], value["height"]);
    } else if (value["type"] === "ready" && Array.isArray(value["screens"])) {
      screens.replaceChildren(
        ...(value["screens"] as { id?: unknown; name?: unknown }[]).map((s, index) => {
          const option = document.createElement("option");
          option.value = String(s.id ?? "");
          option.textContent =
            `${labels.screen ?? ""} ${index + 1}: ${String(s.name ?? "")}`.trim();
          return option;
        }),
      );
    } else if (value["type"] === "screen" && typeof value["screen"] === "string") {
      screens.value = value["screen"];
    }
    return;
  }
  stats.received += 1;
  if (decoder === undefined || decoder.state !== "configured") {
    return;
  }
  if (waitingKey && !message.key) {
    return;
  }
  // 解不过来（积压）：丢掉这一帧，从下一个关键帧接着解
  if (decoder.decodeQueueSize > 4 && !message.key) {
    waitingKey = true;
    api.send("desktop:view-control", { type: "keyframe" });
    return;
  }
  waitingKey = false;
  decoder.decode(
    new EncodedVideoChunk({
      type: message.key ? "key" : "delta",
      timestamp: message.timestamp,
      data: message.data,
    }),
  );
});

api.on("desktop:view-status", (raw) => {
  const status = raw as {
    readonly viewState?: string;
    readonly state?: string;
    readonly text?: string;
    readonly labels?: Labels & { readonly exitFullscreen?: string };
  };
  if (status.viewState !== undefined) {
    stats.viewState = status.viewState;
  }
  if (status.labels !== undefined) {
    labels = status.labels;
    fullscreen.textContent = labels.fullscreen ?? "";
    canvas.title = labels.release ?? "";
  }
  if (status.text !== undefined) {
    overlay.textContent = status.text;
    statusLine.textContent = status.state === "live" ? "" : status.text;
  }
  if (status.state === "ended" || status.state === "error") {
    resetDecoder();
  }
});

screens.addEventListener("change", () => {
  api.send("desktop:view-control", { type: "screen", screen: screens.value });
});
fullscreen.addEventListener("click", () => {
  api.send("desktop:view-control", { type: "fullscreen" });
});
window.addEventListener("beforeunload", resetDecoder);

api.send("desktop:view-ready", {});

// 当成模块（两个小页面的顶层变量各管各的）
export {};
