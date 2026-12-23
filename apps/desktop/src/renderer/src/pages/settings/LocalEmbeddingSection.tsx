import { DEFAULT_LOCAL_EMBEDDING_MODEL } from "@ff-pane/shared";
import { type ReactElement, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { LocalEmbeddingStatus } from "../../../../shared-ipc/contracts";
import { InlineLoading } from "../../components/states/LoadingState";
import { Button } from "../../components/ui/Button";
import { inputVariants } from "../../components/ui/input.variants";
import { invokeQuery, queryData } from "../../ipc/query";
import { useInvokeQuery } from "../../ipc/useInvokeQuery";
import { cn } from "../../lib/cn";
import { SettingRow } from "./SettingRow";

const inputClass = cn(inputVariants({}), "w-96");

/**
 * 本机嵌入模型（docs/收尾五项计划.md §6）：填 Ollama 程序、模型目录、模型名，打开后 FF-pane 在后台起一个
 * 只用 CPU 的 Ollama，记忆和知识库就能「按意思查」。由用户自己填，不自动去找。
 */
export function LocalEmbeddingSection(): ReactElement {
  const { t } = useTranslation();
  const { state, refetch } = useInvokeQuery("config:get");
  const config = queryData(state);
  const saved = config?.localEmbedding;
  const [ollamaPath, setOllamaPath] = useState("");
  const [modelsDir, setModelsDir] = useState("");
  const [model, setModel] = useState(DEFAULT_LOCAL_EMBEDDING_MODEL);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<LocalEmbeddingStatus | undefined>(undefined);

  useEffect(() => {
    setOllamaPath(saved?.ollamaPath ?? "");
    setModelsDir(saved?.modelsDir ?? "");
    setModel(saved?.model ?? DEFAULT_LOCAL_EMBEDDING_MODEL);
  }, [saved?.ollamaPath, saved?.modelsDir, saved?.model]);

  const loadStatus = async (): Promise<void> => {
    const settled = await invokeQuery("local-embedding:status");
    setStatus(settled.status === "success" ? settled.data : undefined);
  };
  // biome-ignore lint/correctness/useExhaustiveDependencies: 打开设置页时读一次
  useEffect(() => {
    void loadStatus();
  }, []);

  const save = async (enabled: boolean): Promise<void> => {
    setBusy(true);
    const settled = await invokeQuery("config:update", {
      localEmbedding: {
        enabled,
        ollamaPath: ollamaPath.trim(),
        ...(modelsDir.trim() !== "" ? { modelsDir: modelsDir.trim() } : {}),
        model: model.trim() === "" ? DEFAULT_LOCAL_EMBEDDING_MODEL : model.trim(),
      },
    });
    setBusy(false);
    if (settled.status === "error") {
      toast.error(t("settings.localEmbedding.error"), { description: settled.error.message });
      return;
    }
    refetch();
    await loadStatus();
  };

  const pick = async (kind: "file" | "dir"): Promise<void> => {
    const settled = await invokeQuery(
      kind === "file" ? "dialog:pick-file" : "dialog:pick-directory",
    );
    if (settled.status === "success" && !settled.data.cancelled) {
      if (kind === "file") {
        setOllamaPath(settled.data.path);
      } else {
        setModelsDir(settled.data.path);
      }
    }
  };

  const statusText = (): string => {
    if (status === undefined) {
      return t("settings.localEmbedding.status.unknown");
    }
    if (status.state === "running") {
      return status.modelReady
        ? t("settings.localEmbedding.status.running")
        : t("settings.localEmbedding.status.noModel", { model });
    }
    if (status.state === "error") {
      return t(`settings.localEmbedding.status.${status.reason}`, { detail: status.detail ?? "" });
    }
    return t(`settings.localEmbedding.status.${status.state}`);
  };

  return (
    <section className="flex flex-col gap-1" data-testid="local-embedding">
      <h2 className="text-sm font-medium text-fg">{t("settings.localEmbedding.title")}</h2>
      <p className="text-xs text-fg-muted">{t("settings.localEmbedding.description")}</p>
      {config === undefined ? (
        <InlineLoading />
      ) : (
        <>
          <SettingRow
            htmlFor="local-embedding-ollama"
            label={t("settings.localEmbedding.ollamaPath")}
            description={t("settings.localEmbedding.ollamaPathHint")}
          >
            <div className="flex items-center gap-2">
              <input
                id="local-embedding-ollama"
                className={inputClass}
                value={ollamaPath}
                onChange={(e) => setOllamaPath(e.target.value)}
              />
              <Button variant="secondary" size="sm" onClick={() => void pick("file")}>
                {t("settings.localEmbedding.pick")}
              </Button>
            </div>
          </SettingRow>
          <SettingRow
            htmlFor="local-embedding-models"
            label={t("settings.localEmbedding.modelsDir")}
            description={t("settings.localEmbedding.modelsDirHint")}
          >
            <div className="flex items-center gap-2">
              <input
                id="local-embedding-models"
                className={inputClass}
                value={modelsDir}
                onChange={(e) => setModelsDir(e.target.value)}
              />
              <Button variant="secondary" size="sm" onClick={() => void pick("dir")}>
                {t("settings.localEmbedding.pick")}
              </Button>
            </div>
          </SettingRow>
          <SettingRow
            htmlFor="local-embedding-model"
            label={t("settings.localEmbedding.model")}
            description={t("settings.localEmbedding.modelHint")}
          >
            <input
              id="local-embedding-model"
              className={cn(inputVariants({}), "w-48")}
              value={model}
              onChange={(e) => setModel(e.target.value)}
            />
          </SettingRow>
          <div className="flex items-center gap-2 py-2">
            <Button
              variant="primary"
              size="sm"
              disabled={busy || ollamaPath.trim() === ""}
              loading={busy}
              data-testid="local-embedding-enable"
              onClick={() => void save(true)}
            >
              {saved?.enabled === true
                ? t("settings.localEmbedding.restart")
                : t("settings.localEmbedding.enable")}
            </Button>
            {saved?.enabled === true ? (
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => void save(false)}>
                {t("settings.localEmbedding.disable")}
              </Button>
            ) : null}
            <span className="text-xs text-fg-muted" data-testid="local-embedding-status">
              {statusText()}
            </span>
          </div>
        </>
      )}
    </section>
  );
}
