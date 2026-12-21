import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import type { KnowledgeEmbeddingStatus } from "../../../../shared-ipc/contracts";

/**
 * 窗口里的 AI 怎么用知识库（docs/知识库整理计划.md §3.4、§3.5）。
 *
 * 以前这里是「允许 Agent 主动检索知识库」的项目开关；2026-12-21 Tony 定去掉：
 * 知识库工具并进了工作台（ffpane_knowledge），所有窗口都能查。这里只说明现在按什么方式查、怎么升级，
 * 以及怎么让 AI 整理知识库。
 */
export function AgentToolPanel({
  embedding,
}: {
  readonly embedding: KnowledgeEmbeddingStatus;
}): ReactElement {
  const { t } = useTranslation();
  return (
    <section
      className="flex flex-col gap-1 rounded-md border border-border p-3"
      data-testid="knowledge-agent-access"
    >
      <span className="text-sm text-fg">{t("knowledge.agentTool.label")}</span>
      <p className="text-2xs text-fg-subtle" data-testid="knowledge-agent-tier">
        {embedding.available
          ? t("knowledge.agentTool.tierHybrid", {
              provider: embedding.providerName,
              model: embedding.model,
            })
          : t("knowledge.agentTool.tierKeyword")}
      </p>
      <p className="text-2xs text-fg-subtle">{t("knowledge.agentTool.curateHint")}</p>
    </section>
  );
}
