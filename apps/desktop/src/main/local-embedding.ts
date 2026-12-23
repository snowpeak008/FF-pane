/**
 * 本机嵌入模型（docs/收尾五项计划.md §6）：设置里开着时，FF-pane 在后台起一个 Ollama 给记忆和知识库「按意思查」。
 *
 * - 只听本机，端口 LOCAL_EMBEDDING_PORT（11435），不和用户自己开的 Ollama（11434）抢；
 * - 只用 CPU：显卡留给 Unity（docs/知识库整理计划.md §5），CUDA_VISIBLE_DEVICES / HIP_VISIBLE_DEVICES 设成 -1；
 * - 作为一个内置的嵌入来源排在来源列表最前面，不写进 providers.json；
 * - FF-pane 退出时一起关。路径和模型都是用户自己填的，不自动去找。
 */

import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import type { LocalEmbeddingSettings, ModelId, Provider, ProviderId } from "@ff-pane/shared";
import { INHERITED_SESSION_ENV } from "./terminal/manager";

export const LOCAL_EMBEDDING_PORT = 11435;
export const LOCAL_EMBEDDING_PROVIDER_ID = "ffpane-local-embedding" as ProviderId;
/** 起来以后最多等这么久才算起不来。 */
const START_TIMEOUT_MS = 30_000;
const POLL_MS = 500;

export type LocalEmbeddingState =
  | { readonly state: "off" }
  | { readonly state: "starting" }
  | { readonly state: "running"; readonly modelReady: boolean; readonly models: readonly string[] }
  | {
      readonly state: "error";
      readonly reason: "missing-program" | "start-failed" | "exited";
      readonly detail?: string;
    };

export interface LocalEmbeddingDeps {
  readonly spawnProcess?: (file: string, env: NodeJS.ProcessEnv) => ChildProcess;
  readonly fetchJson?: (url: string) => Promise<unknown>;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** 模型名是否在 Ollama 的列表里（bge-m3 和 bge-m3:latest 都算）。 */
export function modelListed(models: readonly string[], model: string): boolean {
  const want = model.includes(":") ? model : `${model}:latest`;
  return models.some((name) => name === model || name === want);
}

/** 给 Ollama 的环境变量：只听本机这个端口，只用 CPU，模型目录按设置。 */
export function ollamaEnv(
  settings: LocalEmbeddingSettings,
  base: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of INHERITED_SESSION_ENV) {
    delete env[name];
  }
  env["OLLAMA_HOST"] = `127.0.0.1:${LOCAL_EMBEDDING_PORT}`;
  // 只用 CPU。真机（Ollama 0.40.15）只设 CUDA_VISIBLE_DEVICES 时模型照样整个进了显存（走的 Vulkan）；
  // 加 GGML_VK_VISIBLE_DEVICES=-1 或 OLLAMA_LLM_LIBRARY=cpu 后 /api/ps 的 size_vram 是 0。四个都设。
  env["CUDA_VISIBLE_DEVICES"] = "-1";
  env["HIP_VISIBLE_DEVICES"] = "-1";
  env["GGML_VK_VISIBLE_DEVICES"] = "-1";
  env["OLLAMA_LLM_LIBRARY"] = "cpu";
  env["OLLAMA_KEEP_ALIVE"] = "5m";
  if (settings.modelsDir !== undefined) {
    env["OLLAMA_MODELS"] = settings.modelsDir;
  }
  return env;
}

/** 内置嵌入来源：OpenAI 兼容接口，不要密钥。 */
export function localEmbeddingProvider(model: string): Provider {
  return {
    id: LOCAL_EMBEDDING_PROVIDER_ID,
    name: "本机 Ollama（嵌入）",
    templateId: "openai-compatible",
    baseUrl: `http://127.0.0.1:${LOCAL_EMBEDDING_PORT}/v1`,
    models: [],
    embeddingModel: model as ModelId,
    enabled: true,
  };
}

async function defaultFetchJson(url: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(3000) });
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }
  return (await response.json()) as unknown;
}

function defaultSpawn(file: string, env: NodeJS.ProcessEnv): ChildProcess {
  return spawn(file, ["serve"], { env, windowsHide: true, stdio: "ignore", detached: false });
}

export interface LocalEmbeddingService {
  /** 按设置起、停或换配置。 */
  apply(settings: LocalEmbeddingSettings | undefined): Promise<LocalEmbeddingState>;
  status(): Promise<LocalEmbeddingState>;
  /** 运行中、模型在的话给出内置嵌入来源。 */
  providers(): readonly Provider[];
  dispose(): void;
}

export function createLocalEmbeddingService(deps: LocalEmbeddingDeps = {}): LocalEmbeddingService {
  const spawnProcess = deps.spawnProcess ?? defaultSpawn;
  const fetchJson = deps.fetchJson ?? defaultFetchJson;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  let child: ChildProcess | undefined;
  let current: LocalEmbeddingSettings | undefined;
  let state: LocalEmbeddingState = { state: "off" };

  const stop = (): void => {
    const running = child;
    child = undefined;
    if (running !== undefined && running.exitCode === null) {
      running.kill();
    }
  };

  const listModels = async (): Promise<readonly string[] | undefined> => {
    try {
      const body = (await fetchJson(`http://127.0.0.1:${LOCAL_EMBEDDING_PORT}/api/tags`)) as {
        models?: { name?: unknown }[];
      };
      return (body.models ?? [])
        .map((item) => item.name)
        .filter((name): name is string => typeof name === "string");
    } catch {
      return undefined;
    }
  };

  const refresh = async (): Promise<LocalEmbeddingState> => {
    if (current === undefined || !current.enabled) {
      return { state: "off" };
    }
    if (state.state === "error") {
      return state;
    }
    const models = await listModels();
    if (models === undefined) {
      return state.state === "starting" ? state : { state: "error", reason: "exited" };
    }
    state = { state: "running", modelReady: modelListed(models, current.model), models };
    return state;
  };

  return {
    async apply(settings) {
      const same =
        settings !== undefined &&
        current !== undefined &&
        settings.enabled === current.enabled &&
        settings.ollamaPath === current.ollamaPath &&
        settings.modelsDir === current.modelsDir &&
        settings.model === current.model;
      if (same && child !== undefined && child.exitCode === null) {
        return refresh();
      }
      stop();
      current = settings;
      if (settings === undefined || !settings.enabled) {
        state = { state: "off" };
        return state;
      }
      if (!existsSync(settings.ollamaPath) || !statSync(settings.ollamaPath).isFile()) {
        state = { state: "error", reason: "missing-program", detail: settings.ollamaPath };
        return state;
      }
      state = { state: "starting" };
      try {
        const started = spawnProcess(settings.ollamaPath, ollamaEnv(settings, process.env));
        child = started;
        started.on("exit", (code) => {
          if (child === started) {
            child = undefined;
            state = { state: "error", reason: "exited", detail: `exit ${String(code)}` };
          }
        });
        started.on("error", (error) => {
          if (child === started) {
            child = undefined;
            state = { state: "error", reason: "start-failed", detail: error.message };
          }
        });
      } catch (error) {
        state = {
          state: "error",
          reason: "start-failed",
          detail: error instanceof Error ? error.message : String(error),
        };
        return state;
      }
      const deadline = now() + START_TIMEOUT_MS;
      // 进程的 exit / error 回调会改 state，这里每轮现读（不让类型收窄成 starting）。
      const latest = (): LocalEmbeddingState => state;
      while (now() < deadline) {
        const seen = latest();
        if (seen.state === "error") {
          return seen;
        }
        const models = await listModels();
        if (models !== undefined) {
          state = { state: "running", modelReady: modelListed(models, settings.model), models };
          return state;
        }
        await sleep(POLL_MS);
      }
      stop();
      state = { state: "error", reason: "start-failed", detail: "timeout" };
      return state;
    },
    status: refresh,
    providers() {
      return state.state === "running" && state.modelReady && current !== undefined
        ? [localEmbeddingProvider(current.model)]
        : [];
    },
    dispose: stop,
  };
}

/** 主进程里只有一份。 */
export const localEmbedding = createLocalEmbeddingService();

/** 来源列表前面加上内置嵌入来源（运行中、模型在时）。 */
export function withLocalEmbedding(providers: readonly Provider[]): readonly Provider[] {
  return [...localEmbedding.providers(), ...providers];
}
