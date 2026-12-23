/**
 * 本机嵌入模型（docs/收尾五项计划.md §6）：只用 CPU、只听本机 11435、作为内置嵌入来源排最前。
 * 真机（Ollama 0.40.15、bge-m3）核对过：/api/ps 的 size_vram 为 0，「静音」能查到「严禁外放」那条。
 */

import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLocalEmbeddingService,
  LOCAL_EMBEDDING_PORT,
  localEmbeddingProvider,
  modelListed,
  ollamaEnv,
} from "../src/main/local-embedding";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function fakeProgram(): string {
  const dir = mkdtempSync(join(tmpdir(), "ffpane-ollama-"));
  dirs.push(dir);
  const file = join(dir, "ollama.exe");
  writeFileSync(file, "");
  return file;
}

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  killed = false;
  kill(): boolean {
    this.killed = true;
    this.exitCode = 0;
    return true;
  }
}

describe("本机嵌入模型", () => {
  it("环境：只听本机 11435、四种显卡开关都关、模型目录照填；别的会话身份变量不带", () => {
    const env = ollamaEnv(
      { enabled: true, ollamaPath: "x", modelsDir: "D:\\models", model: "bge-m3" },
      { CLAUDECODE: "1", PATH: "p" },
    );
    expect(env["OLLAMA_HOST"]).toBe(`127.0.0.1:${LOCAL_EMBEDDING_PORT}`);
    expect(env["CUDA_VISIBLE_DEVICES"]).toBe("-1");
    expect(env["HIP_VISIBLE_DEVICES"]).toBe("-1");
    expect(env["GGML_VK_VISIBLE_DEVICES"]).toBe("-1");
    expect(env["OLLAMA_LLM_LIBRARY"]).toBe("cpu");
    expect(env["OLLAMA_MODELS"]).toBe("D:\\models");
    expect(env["CLAUDECODE"]).toBeUndefined();
    expect(env["PATH"]).toBe("p");
  });

  it("模型名带不带 :latest 都认；内置来源是 OpenAI 兼容、不要密钥", () => {
    expect(modelListed(["bge-m3:latest"], "bge-m3")).toBe(true);
    expect(modelListed(["bge-m3:latest"], "bge-m3:latest")).toBe(true);
    expect(modelListed(["nomic-embed-text:latest"], "bge-m3")).toBe(false);
    const provider = localEmbeddingProvider("bge-m3");
    expect(provider.templateId).toBe("openai-compatible");
    expect(provider.baseUrl).toBe(`http://127.0.0.1:${LOCAL_EMBEDDING_PORT}/v1`);
    expect(provider.apiKeyRef).toBeUndefined();
  });

  it("打开：起进程、等到接口通了算运行中；模型在才给出内置来源；关掉时结束进程", async () => {
    const child = new FakeChild();
    let up = false;
    const service = createLocalEmbeddingService({
      spawnProcess: () => {
        setTimeout(() => {
          up = true;
        }, 5);
        return child as never;
      },
      fetchJson: async () => {
        if (!up) {
          throw new Error("ECONNREFUSED");
        }
        return { models: [{ name: "bge-m3:latest" }] };
      },
      sleep: (ms) => new Promise((done) => setTimeout(done, Math.min(ms, 5))),
    });
    const state = await service.apply({
      enabled: true,
      ollamaPath: fakeProgram(),
      model: "bge-m3",
    });
    expect(state).toMatchObject({ state: "running", modelReady: true });
    expect(service.providers().map((item) => item.embeddingModel)).toEqual(["bge-m3"]);
    await service.apply({ enabled: false, ollamaPath: "x", model: "bge-m3" });
    expect(child.killed).toBe(true);
    expect(service.providers()).toEqual([]);
  });

  it("模型目录里没有这个模型：运行中但不给内置来源；程序不存在：报找不到", async () => {
    const service = createLocalEmbeddingService({
      spawnProcess: () => new FakeChild() as never,
      fetchJson: async () => ({ models: [{ name: "nomic-embed-text:latest" }] }),
    });
    const noModel = await service.apply({
      enabled: true,
      ollamaPath: fakeProgram(),
      model: "bge-m3",
    });
    expect(noModel).toMatchObject({ state: "running", modelReady: false });
    expect(service.providers()).toEqual([]);
    const missing = await service.apply({
      enabled: true,
      ollamaPath: join(tmpdir(), "no-such-ollama.exe"),
      model: "bge-m3",
    });
    expect(missing).toMatchObject({ state: "error", reason: "missing-program" });
  });
});
