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
  readonly you?: string;
  readonly other?: string;
  readonly nobody?: string;
  readonly waiting?: string;
  readonly localBusy?: string;
  readonly noInput?: string;
  readonly request?: string;
  readonly giveBack?: string;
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

// ---------- 键鼠（十第 4 步，§14.4） ----------

const controlButton = document.getElementById("control") as HTMLButtonElement;
const controlStatus = document.getElementById("controlStatus") as HTMLSpanElement;
/** 现在是不是本机在操作（B 说的）。 */
let iControl = false;
let canInput = true;
/** 按着没放的键（失焦、交出时发松开，免得对方卡键）。 */
const held = new Set<string>();
let lastMove = 0;

function sendInput(event: Record<string, unknown>): void {
  if (canInput) {
    api.send("desktop:view-input", event);
  }
}

/** 鼠标在画布上的位置 → 画面里的比例（画布按比例缩放、两边可能留黑边）。 */
function toRatio(event: MouseEvent): { x: number; y: number } | undefined {
  if (canvas.width === 0 || canvas.height === 0) {
    return undefined;
  }
  const rect = canvas.getBoundingClientRect();
  const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
  const shownWidth = canvas.width * scale;
  const shownHeight = canvas.height * scale;
  const left = rect.left + (rect.width - shownWidth) / 2;
  const top = rect.top + (rect.height - shownHeight) / 2;
  const x = (event.clientX - left) / shownWidth;
  const y = (event.clientY - top) / shownHeight;
  if (x < 0 || x > 1 || y < 0 || y > 1) {
    return undefined;
  }
  return { x, y };
}

function releaseHeld(): void {
  for (const code of held) {
    sendInput({ t: "key", code, down: false });
  }
  held.clear();
}

function buttonOf(event: MouseEvent): 0 | 1 | 2 {
  return event.button === 1 ? 1 : event.button === 2 ? 2 : 0;
}

/** 滚轮换成 Windows 的单位（一格 120）。 */
function wheelUnits(value: number, mode: number): number {
  if (mode === 1) {
    return value * 40;
  }
  if (mode === 2) {
    return value * 360;
  }
  return (value / 100) * 120;
}

canvas.addEventListener("mousedown", (event) => {
  canvas.focus();
  const at = toRatio(event);
  if (at !== undefined) {
    event.preventDefault();
    sendInput({ t: "button", b: buttonOf(event), down: true, ...at });
  }
});
canvas.addEventListener("mouseup", (event) => {
  const at = toRatio(event);
  if (at !== undefined) {
    event.preventDefault();
    sendInput({ t: "button", b: buttonOf(event), down: false, ...at });
  }
});
canvas.addEventListener("mousemove", (event) => {
  const now = performance.now();
  if (now - lastMove < 16) {
    return;
  }
  lastMove = now;
  const at = toRatio(event);
  if (at !== undefined) {
    sendInput({ t: "move", ...at });
  }
});
canvas.addEventListener("contextmenu", (event) => event.preventDefault());
canvas.addEventListener(
  "wheel",
  (event) => {
    event.preventDefault();
    sendInput({
      t: "wheel",
      dx: wheelUnits(event.deltaX, event.deltaMode),
      dy: wheelUnits(event.deltaY, event.deltaMode),
    });
  },
  { passive: false },
);
canvas.addEventListener("keydown", (event) => {
  event.preventDefault();
  // Ctrl+Alt+Shift：把键盘还给本机
  if (event.ctrlKey && event.altKey && event.shiftKey) {
    releaseHeld();
    canvas.blur();
    return;
  }
  if (!event.repeat) {
    held.add(event.code);
  }
  sendInput({ t: "key", code: event.code, down: true });
});
canvas.addEventListener("keyup", (event) => {
  event.preventDefault();
  held.delete(event.code);
  sendInput({ t: "key", code: event.code, down: false });
});
canvas.addEventListener("blur", releaseHeld);
window.addEventListener("blur", releaseHeld);

controlButton.addEventListener("click", () => {
  if (iControl) {
    releaseHeld();
    sendInput({ t: "release" });
  } else {
    sendInput({ t: "request-control" });
  }
});

api.on("desktop:view-status", (raw) => {
  const input = (raw as { readonly input?: Record<string, unknown> }).input;
  if (input === undefined) {
    return;
  }
  if (input["type"] === "no-input") {
    canInput = false;
    controlButton.hidden = true;
    controlStatus.textContent = labels.noInput ?? "";
    return;
  }
  if (input["type"] !== "control") {
    return;
  }
  iControl = input["you"] === true;
  const controller = typeof input["controller"] === "string" ? input["controller"] : undefined;
  controlButton.textContent = (iControl ? labels.giveBack : labels.request) ?? "";
  controlStatus.textContent =
    input["localBusy"] === true
      ? (labels.localBusy ?? "")
      : iControl
        ? (labels.you ?? "")
        : input["waiting"] === true
          ? (labels.waiting ?? "")
          : controller !== undefined
            ? (labels.other ?? "").replace("{name}", controller)
            : (labels.nobody ?? "");
});

// 当成模块（两个小页面的顶层变量各管各的）
export {};
