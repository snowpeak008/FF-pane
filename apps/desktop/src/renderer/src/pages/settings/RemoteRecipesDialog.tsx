/**
 * B 的主人给一个开放项目登记「做法」（七-2 第 2 步，docs/远程多平台与联机方式计划.md §9.2）。
 *
 * 做法写清楚：程序、固定参数（AI 改不了、去不掉）、AI 能填的参数（每个有格式）、锁、内存前提、最长时间、
 * 保护的目录。有现成的 Unity 模板，填好路径就能用。碰了保护的目录的做法在这里标红，点「我看过了」才能再用。
 * 最近跑过的也在这里，能停。只在点开时轮询，不弹窗。
 */

import { type ReactElement, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type {
  RemoteRecipeParamView,
  RemoteRecipeRunView,
  RemoteRecipeView,
} from "../../../../shared-ipc/contracts";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Dialog, DialogBody, DialogContent, DialogHeader } from "../../components/ui/Dialog";
import { Input } from "../../components/ui/Input";
import { inputVariants } from "../../components/ui/input.variants";
import { invokeQuery } from "../../ipc/query";
import { cn } from "../../lib/cn";

type Template = Omit<RemoteRecipeView, "id"> & { readonly template: string };

interface Draft {
  readonly id: string;
  readonly name: string;
  readonly program: string;
  readonly args: string;
  readonly params: readonly RemoteRecipeParamView[];
  readonly lock: string;
  readonly minFreeMemoryGb: string;
  readonly maxMinutes: string;
  readonly protectedDirs: string;
  readonly endMarker: string;
  readonly gui: boolean;
  readonly captureWindow: string;
}

function newId(): string {
  return `r-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function toDraft(recipe: Omit<RemoteRecipeView, "id">, id: string): Draft {
  return {
    id,
    name: recipe.name,
    program: recipe.program,
    args: recipe.args.join("\n"),
    params: recipe.params,
    lock: recipe.lock ?? "",
    minFreeMemoryGb: recipe.minFreeMemoryGb !== undefined ? String(recipe.minFreeMemoryGb) : "",
    maxMinutes: String(recipe.maxMinutes),
    protectedDirs: recipe.protectedDirs.join("\n"),
    endMarker: recipe.endMarker ?? "",
    gui: recipe.gui === true,
    captureWindow: recipe.captureWindow ?? "",
  };
}

function fromDraft(draft: Draft): RemoteRecipeView {
  const lines = (text: string) =>
    text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line !== "");
  return {
    id: draft.id,
    name: draft.name.trim(),
    program: draft.program.trim(),
    args: lines(draft.args),
    params: draft.params
      .filter((p) => p.name.trim() !== "")
      .map((p) => ({
        name: p.name.trim(),
        flag: p.flag.trim(),
        pattern: p.pattern.trim(),
        ...(p.required === true ? { required: true } : {}),
        ...(p.description !== undefined && p.description.trim() !== ""
          ? { description: p.description.trim() }
          : {}),
      })),
    ...(draft.lock.trim() !== "" ? { lock: draft.lock.trim() } : {}),
    ...(draft.minFreeMemoryGb.trim() !== ""
      ? { minFreeMemoryGb: Number(draft.minFreeMemoryGb) }
      : {}),
    maxMinutes: Number(draft.maxMinutes),
    protectedDirs: lines(draft.protectedDirs),
    ...(draft.endMarker.trim() !== "" ? { endMarker: draft.endMarker.trim() } : {}),
    ...(draft.gui ? { gui: true } : {}),
    ...(draft.captureWindow.trim() !== "" ? { captureWindow: draft.captureWindow.trim() } : {}),
  };
}

const textareaClass =
  "min-h-20 rounded-md border border-border bg-surface px-2 py-1 font-mono text-xs text-fg";

export function RemoteRecipesButton({
  projectId,
  projectName,
  count,
  needReview,
}: {
  readonly projectId: string;
  readonly projectName: string;
  readonly count: number;
  readonly needReview: number;
}): ReactElement {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button
        size="sm"
        variant="ghost"
        data-testid={`remote-share-${projectId}-recipes`}
        onClick={() => setOpen(true)}
      >
        {t("remote.recipes.open", { count })}
        {needReview > 0 ? (
          <Badge tone="danger" className="ml-1">
            {t("remote.recipes.needReviewBadge", { count: needReview })}
          </Badge>
        ) : null}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="diff" data-testid="remote-recipes">
          <DialogHeader
            title={t("remote.recipes.title", { project: projectName })}
            description={t("remote.recipes.intro")}
          />
          <DialogBody>{open ? <RecipesBody projectId={projectId} /> : null}</DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}

function RecipesBody({ projectId }: { readonly projectId: string }): ReactElement {
  const { t } = useTranslation();
  const [recipes, setRecipes] = useState<readonly RemoteRecipeView[]>([]);
  const [runs, setRuns] = useState<readonly RemoteRecipeRunView[]>([]);
  const [templates, setTemplates] = useState<readonly Template[]>([]);
  const [draft, setDraft] = useState<Draft | undefined>();
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const settled = await invokeQuery("remote:recipes", { projectId });
    if (settled.status === "success") {
      setRecipes(settled.data.recipes);
      setRuns(settled.data.runs);
      setTemplates(settled.data.templates);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
    const timer = window.setInterval(() => void load(), 2000);
    return () => window.clearInterval(timer);
  }, [load]);

  const act = (
    run: () => ReturnType<typeof invokeQuery<"remote:recipe-delete">>,
    after?: () => void,
  ) => {
    setBusy(true);
    void run().then((settled) => {
      setBusy(false);
      if (settled.status === "success" && settled.data.ok) {
        after?.();
        void load();
        return;
      }
      toast.error(
        settled.status === "error"
          ? settled.error.message
          : (settled.data.error ?? t("remote.saveFailed")),
      );
    });
  };

  if (draft !== undefined) {
    const set = (patch: Partial<Draft>) => setDraft({ ...draft, ...patch });
    const setParam = (index: number, patch: Partial<RemoteRecipeParamView>) =>
      set({ params: draft.params.map((p, i) => (i === index ? { ...p, ...patch } : p)) });
    return (
      <form
        className="flex flex-col gap-2 text-xs"
        data-testid="remote-recipe-form"
        onSubmit={(event) => {
          event.preventDefault();
          act(
            () => invokeQuery("remote:recipe-save", { projectId, recipe: fromDraft(draft) }),
            () => setDraft(undefined),
          );
        }}
      >
        <label className="flex flex-col gap-1" htmlFor="recipe-name">
          {t("remote.recipes.name")}
          <Input
            id="recipe-name"
            value={draft.name}
            data-testid="remote-recipe-name"
            onChange={(e) => set({ name: e.target.value })}
          />
        </label>
        <label className="flex flex-col gap-1" htmlFor="recipe-program">
          {t("remote.recipes.program")}
          <Input
            id="recipe-program"
            value={draft.program}
            data-testid="remote-recipe-program"
            onChange={(e) => set({ program: e.target.value })}
          />
        </label>
        <label className="flex flex-col gap-1">
          {t("remote.recipes.args")}
          <textarea
            className={textareaClass}
            value={draft.args}
            data-testid="remote-recipe-args"
            onChange={(e) => set({ args: e.target.value })}
          />
          <span className="text-2xs text-fg-subtle">{t("remote.recipes.argsHint")}</span>
        </label>
        <div className="flex flex-col gap-1">
          <span>{t("remote.recipes.params")}</span>
          {draft.params.map((param, index) => (
            <div
              // biome-ignore lint/suspicious/noArrayIndexKey: 编辑中的行，名字可能空或重复
              key={index}
              className="flex flex-wrap items-center gap-1"
              data-testid="remote-recipe-param"
            >
              <Input
                className="w-32"
                placeholder={t("remote.recipes.paramName")}
                aria-label={t("remote.recipes.paramName")}
                value={param.name}
                onChange={(e) => setParam(index, { name: e.target.value })}
              />
              <Input
                className="w-32"
                placeholder={t("remote.recipes.paramFlag")}
                aria-label={t("remote.recipes.paramFlag")}
                value={param.flag}
                onChange={(e) => setParam(index, { flag: e.target.value })}
              />
              <Input
                className="w-44 font-mono"
                placeholder={t("remote.recipes.paramPattern")}
                aria-label={t("remote.recipes.paramPattern")}
                value={param.pattern}
                onChange={(e) => setParam(index, { pattern: e.target.value })}
              />
              <Input
                className="w-56"
                placeholder={t("remote.recipes.paramDescription")}
                aria-label={t("remote.recipes.paramDescription")}
                value={param.description ?? ""}
                onChange={(e) => setParam(index, { description: e.target.value })}
              />
              <label className="flex items-center gap-1">
                <input
                  type="checkbox"
                  checked={param.required === true}
                  onChange={(e) => setParam(index, { required: e.target.checked })}
                />
                {t("remote.recipes.paramRequired")}
              </label>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                onClick={() => set({ params: draft.params.filter((_, i) => i !== index) })}
              >
                {t("remote.recipes.paramRemove")}
              </Button>
            </div>
          ))}
          <div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() =>
                set({
                  params: [
                    ...draft.params,
                    { name: "", flag: "", pattern: "[A-Za-z0-9._]{1,100}" },
                  ],
                })
              }
            >
              {t("remote.recipes.paramAdd")}
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap gap-3">
          <label className="flex flex-col gap-1" htmlFor="recipe-lock">
            {t("remote.recipes.lock")}
            <Input
              id="recipe-lock"
              className="w-32"
              value={draft.lock}
              data-testid="remote-recipe-lock"
              onChange={(e) => set({ lock: e.target.value })}
            />
          </label>
          <label className="flex flex-col gap-1" htmlFor="recipe-memory">
            {t("remote.recipes.memory")}
            <Input
              id="recipe-memory"
              className="w-24"
              inputMode="decimal"
              value={draft.minFreeMemoryGb}
              onChange={(e) => set({ minFreeMemoryGb: e.target.value })}
            />
          </label>
          <label className="flex flex-col gap-1" htmlFor="recipe-maxMinutes">
            {t("remote.recipes.maxMinutes")}
            <Input
              id="recipe-maxMinutes"
              className="w-24"
              inputMode="numeric"
              value={draft.maxMinutes}
              data-testid="remote-recipe-max"
              onChange={(e) => set({ maxMinutes: e.target.value })}
            />
          </label>
        </div>
        <label className="flex flex-col gap-1">
          {t("remote.recipes.protected")}
          <textarea
            className={textareaClass}
            value={draft.protectedDirs}
            data-testid="remote-recipe-protected"
            onChange={(e) => set({ protectedDirs: e.target.value })}
          />
          <span className="text-2xs text-fg-subtle">{t("remote.recipes.protectedHint")}</span>
        </label>
        <label className="flex flex-col gap-1" htmlFor="recipe-endMarker">
          {t("remote.recipes.endMarker")}
          <Input
            id="recipe-endMarker"
            value={draft.endMarker}
            data-testid="remote-recipe-end-marker"
            onChange={(e) => set({ endMarker: e.target.value })}
          />
          <span className="text-2xs text-fg-subtle">{t("remote.recipes.endMarkerHint")}</span>
        </label>
        <label className="flex items-center gap-2 text-xs text-fg">
          <input
            type="checkbox"
            checked={draft.gui}
            data-testid="remote-recipe-gui"
            onChange={(e) => set({ gui: e.target.checked })}
          />
          {t("remote.recipes.gui")}
        </label>
        <label className="flex flex-col gap-1" htmlFor="recipe-captureWindow">
          {t("remote.recipes.captureWindow")}
          <Input
            id="recipe-captureWindow"
            value={draft.captureWindow}
            data-testid="remote-recipe-capture-window"
            onChange={(e) => set({ captureWindow: e.target.value })}
          />
          <span className="text-2xs text-fg-subtle">{t("remote.recipes.captureWindowHint")}</span>
        </label>
        <div className="flex gap-2">
          <Button
            type="submit"
            size="sm"
            variant="primary"
            disabled={busy}
            data-testid="remote-recipe-save"
          >
            {t("remote.recipes.save")}
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => setDraft(undefined)}>
            {t("remote.recipes.cancel")}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <div className="flex flex-col gap-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <select
          className={cn(inputVariants({}), "w-64 cursor-pointer")}
          aria-label={t("remote.recipes.fromTemplate")}
          data-testid="remote-recipe-template"
          value=""
          onChange={(e) => {
            const template = templates.find((tpl) => tpl.template === e.target.value);
            setDraft(
              template !== undefined
                ? toDraft(template, newId())
                : toDraft(
                    {
                      name: "",
                      program: "",
                      args: [],
                      params: [],
                      maxMinutes: 30,
                      protectedDirs: [],
                    },
                    newId(),
                  ),
            );
          }}
        >
          <option value="" disabled>
            {t("remote.recipes.fromTemplate")}
          </option>
          {templates.map((tpl) => (
            <option key={tpl.template} value={tpl.template}>
              {tpl.name}
            </option>
          ))}
          <option value="blank">{t("remote.recipes.blank")}</option>
        </select>
      </div>
      {recipes.length === 0 ? <p className="text-fg-muted">{t("remote.recipes.empty")}</p> : null}
      {recipes.map((recipe) => (
        <div
          key={recipe.id}
          className={cn(
            "flex flex-col gap-1 rounded-sm border px-2 py-1",
            recipe.needsReview !== undefined ? "border-danger" : "border-border",
          )}
          data-testid="remote-recipe"
          data-review={recipe.needsReview !== undefined ? "true" : "false"}
        >
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm text-fg">{recipe.name}</span>
            <span className="break-all font-mono text-fg-muted">{recipe.program}</span>
            <span className="text-fg-subtle">
              {t("remote.recipes.summary", {
                minutes: recipe.maxMinutes,
                params: recipe.params.map((p) => p.name).join(", ") || "-",
              })}
              {recipe.lock !== undefined
                ? ` · ${t("remote.recipes.lockOf", { lock: recipe.lock })}`
                : ""}
              {recipe.protectedDirs.length > 0
                ? ` · ${t("remote.recipes.protectsCount", { count: recipe.protectedDirs.length })}`
                : ""}
            </span>
            <span className="ml-auto flex gap-1">
              <Button
                size="sm"
                variant="ghost"
                onClick={() => setDraft(toDraft(recipe, recipe.id))}
              >
                {t("remote.recipes.edit")}
              </Button>
              <Button
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  act(() => invokeQuery("remote:recipe-delete", { projectId, id: recipe.id }))
                }
              >
                {t("remote.recipes.delete")}
              </Button>
            </span>
          </div>
          {recipe.needsReview !== undefined ? (
            <div
              className="flex flex-col gap-1 text-danger-text"
              data-testid="remote-recipe-review"
            >
              <span>
                {t("remote.recipes.touched", {
                  time: new Date(recipe.needsReview.at).toLocaleString(),
                  count: recipe.needsReview.changed.length,
                })}
              </span>
              <span className="break-all font-mono">
                {recipe.needsReview.changed.slice(0, 10).join("\n")}
              </span>
              <div>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  data-testid="remote-recipe-reviewed"
                  onClick={() =>
                    act(() => invokeQuery("remote:recipe-reviewed", { projectId, id: recipe.id }))
                  }
                >
                  {t("remote.recipes.reviewed")}
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ))}
      <section className="flex flex-col gap-1">
        <h4 className="font-medium text-fg">{t("remote.recipes.runs")}</h4>
        {runs.length === 0 ? <p className="text-fg-muted">{t("remote.recipes.noRuns")}</p> : null}
        {runs.map((run) => (
          <div
            key={run.runId}
            className="flex flex-wrap items-center gap-2 rounded-sm border border-border px-2 py-1"
            data-testid="remote-recipe-run"
            data-status={run.status}
          >
            <Badge
              tone={
                run.status === "running"
                  ? "warning"
                  : run.status === "exited" && run.exitCode === 0
                    ? "success"
                    : run.status === "exited"
                      ? "neutral"
                      : "danger"
              }
            >
              {t(`remote.recipes.status.${run.status}`)}
            </Badge>
            <span className="text-fg">{run.recipeName}</span>
            <span className="text-fg-muted">
              {run.deviceName} · {run.by} · {new Date(run.startedAt).toLocaleString()}
              {run.exitCode !== undefined
                ? ` · ${t("remote.recipes.exitCode", { code: run.exitCode })}`
                : ""}
            </span>
            <span className="font-mono text-fg-subtle">{run.taskDir}</span>
            {run.status === "running" ? (
              <Button
                size="sm"
                variant="ghost"
                className="ml-auto"
                disabled={busy}
                data-testid="remote-recipe-run-stop"
                onClick={() => act(() => invokeQuery("remote:recipe-stop", { runId: run.runId }))}
              >
                {t("remote.recipes.stop")}
              </Button>
            ) : null}
            {run.error !== undefined ? (
              <p className="basis-full text-danger-text">{run.error}</p>
            ) : null}
          </div>
        ))}
      </section>
    </div>
  );
}
