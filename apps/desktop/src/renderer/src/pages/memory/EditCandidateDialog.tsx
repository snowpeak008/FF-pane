import { MEMORY_FIXED_MOMENTS, type MemoryEntry, type MemoryLevel } from "@ff-pane/shared";
import { type ReactElement, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/ui/Button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogFooter,
  DialogHeader,
} from "../../components/ui/Dialog";
import { Field, Input, Textarea } from "../../components/ui/Input";
import { invokeQuery } from "../../ipc/query";
import {
  applyWhenForm,
  type FixedMemoryMoment,
  MEMORY_TASK_TYPES,
  whenFormOf,
} from "./memory-view";

export interface EditCandidateDialogProps {
  readonly projectRoot: string;
  /** 正在编辑的条目；null = 关闭。候选：改完通过；已生效：只改适用时机后保存。 */
  readonly entry: MemoryEntry | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSaved: () => void;
}

function toggle<T>(list: readonly T[], item: T, on: boolean): T[] {
  return on ? [...new Set([...list, item])] : list.filter((value) => value !== item);
}

/**
 * 编辑候选并通过（W3.8b「编辑后通过」）：改标题 / 正文后以 active 状态整条写回，
 * saveEntry 会把文件从 candidates/ 迁到类别目录（自愈旧址副本）。
 * 记忆按时机送达（2026-12-23）：同一个框里设适用任务类型、时机、强度；
 * 已生效的条目也用它设时机（状态不变）。
 */
export function EditCandidateDialog({
  projectRoot,
  entry,
  onOpenChange,
  onSaved,
}: EditCandidateDialogProps): ReactElement {
  const { t } = useTranslation();
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [types, setTypes] = useState<readonly string[]>([]);
  const [moments, setMoments] = useState<readonly FixedMemoryMoment[]>([]);
  const [tools, setTools] = useState("");
  const [level, setLevel] = useState<MemoryLevel>("remind");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const isCandidate = entry?.status === "candidate";

  useEffect(() => {
    if (entry !== null) {
      const form = whenFormOf(entry);
      setTitle(entry.title);
      setBody(entry.body);
      setTypes(form.types);
      setMoments(form.moments);
      setTools(form.tools);
      setLevel(form.level);
      setError(undefined);
      setSaving(false);
    }
  }, [entry]);

  const save = async (): Promise<void> => {
    if (entry === null) {
      return;
    }
    const applied = applyWhenForm(
      {
        ...entry,
        title: title.trim(),
        body,
        status: isCandidate ? "active" : entry.status,
      },
      { types, moments, tools, level },
    );
    if (!applied.ok) {
      setError(t("memory.when.mustNeedsVerdict"));
      return;
    }
    setSaving(true);
    setError(undefined);
    const settled = await invokeQuery("memory:update", { projectRoot, entry: applied.entry });
    setSaving(false);
    if (settled.status === "error") {
      setError(settled.error.message);
      return;
    }
    onSaved();
    onOpenChange(false);
  };

  return (
    <Dialog open={entry !== null} onOpenChange={onOpenChange}>
      <DialogContent size="form">
        <DialogHeader
          title={t(isCandidate ? "memory.editDialog.title" : "memory.editDialog.activeTitle")}
          description={t(
            isCandidate ? "memory.editDialog.description" : "memory.editDialog.activeDescription",
          )}
        />
        <DialogBody className="flex flex-col gap-3 py-3">
          <Field htmlFor="memory-title" label={t("memory.field.title")} required>
            <Input id="memory-title" value={title} onChange={(e) => setTitle(e.target.value)} />
          </Field>
          <Field htmlFor="memory-body" label={t("memory.field.body")}>
            <Textarea
              id="memory-body"
              rows={5}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </Field>
          <Field
            htmlFor="memory-moment-plan"
            label={t("memory.when.moments")}
            hint={t("memory.when.momentsHint")}
          >
            <div className="flex flex-wrap gap-3">
              {MEMORY_FIXED_MOMENTS.map((moment) => (
                <label key={moment} className="flex items-center gap-1.5 text-sm text-fg">
                  <input
                    type="checkbox"
                    id={`memory-moment-${moment}`}
                    data-testid={`memory-moment-${moment}`}
                    checked={moments.includes(moment)}
                    onChange={(event) => setMoments(toggle(moments, moment, event.target.checked))}
                  />
                  {t(`memory.when.moment.${moment}`)}
                </label>
              ))}
            </div>
          </Field>
          <Field
            htmlFor="memory-type-FEAT"
            label={t("memory.when.types")}
            hint={t("memory.when.typesHint")}
          >
            <div className="flex flex-wrap gap-3">
              {MEMORY_TASK_TYPES.map((type) => (
                <label key={type} className="flex items-center gap-1.5 font-mono text-sm text-fg">
                  <input
                    type="checkbox"
                    id={`memory-type-${type}`}
                    data-testid={`memory-type-${type}`}
                    checked={types.includes(type)}
                    onChange={(event) => setTypes(toggle(types, type, event.target.checked))}
                  />
                  {type}
                </label>
              ))}
            </div>
          </Field>
          <Field
            htmlFor="memory-tools"
            label={t("memory.when.tools")}
            hint={t("memory.when.toolsHint")}
          >
            <Input id="memory-tools" value={tools} onChange={(e) => setTools(e.target.value)} />
          </Field>
          <Field htmlFor="memory-level" label={t("memory.when.level")}>
            <select
              id="memory-level"
              className="h-7 rounded-md border border-border bg-surface px-2 text-sm text-fg"
              value={level}
              onChange={(e) => setLevel(e.target.value === "must" ? "must" : "remind")}
            >
              <option value="remind">{t("memory.when.levelValue.remind")}</option>
              <option value="must">{t("memory.when.levelValue.must")}</option>
            </select>
          </Field>
          {error !== undefined ? (
            <p className="font-mono text-xs text-danger-text select-text" role="alert">
              {error}
            </p>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="secondary" size="lg" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </Button>
          <Button
            variant="primary"
            size="lg"
            onClick={() => void save()}
            disabled={saving || title.trim().length === 0}
            loading={saving}
          >
            {t(isCandidate ? "memory.saveAndApprove" : "memory.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
