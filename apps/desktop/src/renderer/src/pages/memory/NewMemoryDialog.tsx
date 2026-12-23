import { draftMemoryWhen, type MemoryCategory, type MemoryEntry } from "@ff-pane/shared";
import { type ReactElement, useEffect, useMemo, useState } from "react";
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
import { formToWhen, type MemoryWhenForm, whenFormOfDraft } from "./memory-view";
import { WhenFields, WhenSentence } from "./WhenFields";

type NewCategory = Exclude<MemoryCategory, "state">;
const NEW_CATEGORIES: readonly NewCategory[] = ["rule", "lesson", "decision"];

export interface NewMemoryDialogProps {
  readonly projectRoot: string;
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** 保存成功，带上新建的那条。 */
  readonly onSaved: (entry: MemoryEntry) => void;
}

/**
 * 记忆页新建（做法固定下来计划 §2.1、§2.3）：只写内容，可选贴一份做法全文；
 * 时机由平台按内容拟好，给一句大白话。对就保存，不对点「改」。保存后直接生效。
 */
export function NewMemoryDialog({
  projectRoot,
  open,
  onOpenChange,
  onSaved,
}: NewMemoryDialogProps): ReactElement {
  const { t } = useTranslation();
  const [category, setCategory] = useState<NewCategory>("rule");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [playbook, setPlaybook] = useState("");
  /** 用户点过「改」以后用自己改的，不再跟着内容重拟。 */
  const [custom, setCustom] = useState<MemoryWhenForm | undefined>(undefined);
  const [editingWhen, setEditingWhen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);

  useEffect(() => {
    if (open) {
      setCategory("rule");
      setTitle("");
      setBody("");
      setPlaybook("");
      setCustom(undefined);
      setEditingWhen(false);
      setError(undefined);
      setSaving(false);
    }
  }, [open]);

  const drafted = useMemo(
    () => whenFormOfDraft(draftMemoryWhen({ title, body: `${body}\n${playbook}` })),
    [title, body, playbook],
  );
  const form = custom ?? drafted;

  const save = async (): Promise<void> => {
    const applied = formToWhen(form);
    if (!applied.ok) {
      setError(t("memory.when.mustNeedsVerdict"));
      setEditingWhen(true);
      return;
    }
    setSaving(true);
    setError(undefined);
    const settled = await invokeQuery("memory:create", {
      projectRoot,
      category,
      title: title.trim(),
      body,
      ...(applied.when !== undefined ? { when: applied.when } : {}),
      ...(applied.level !== undefined ? { level: applied.level } : {}),
      ...(playbook.trim() !== "" ? { playbook: { name: title.trim(), content: playbook } } : {}),
    });
    setSaving(false);
    if (settled.status === "error") {
      setError(settled.error.message);
      return;
    }
    onSaved(settled.data);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="form">
        <DialogHeader
          title={t("memory.newDialog.title")}
          description={t("memory.newDialog.description")}
        />
        <DialogBody className="flex flex-col gap-3 py-3">
          <Field htmlFor="memory-new-category" label={t("memory.newDialog.category")}>
            <select
              id="memory-new-category"
              className="h-7 rounded-md border border-border bg-surface px-2 text-sm text-fg"
              value={category}
              onChange={(e) => {
                const next = NEW_CATEGORIES.find((item) => item === e.target.value);
                if (next !== undefined) {
                  setCategory(next);
                }
              }}
            >
              {NEW_CATEGORIES.map((item) => (
                <option key={item} value={item}>
                  {t(`memory.category.${item}`)}
                </option>
              ))}
            </select>
          </Field>
          <Field htmlFor="memory-new-title" label={t("memory.field.title")} required>
            <Input
              id="memory-new-title"
              data-testid="memory-new-title"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </Field>
          <Field
            htmlFor="memory-new-body"
            label={t("memory.field.body")}
            hint={t("memory.newDialog.bodyHint")}
          >
            <Textarea
              id="memory-new-body"
              rows={4}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </Field>
          <Field
            htmlFor="memory-new-playbook"
            label={t("memory.newDialog.playbook")}
            hint={t("memory.newDialog.playbookHint")}
          >
            <Textarea
              id="memory-new-playbook"
              rows={6}
              value={playbook}
              onChange={(e) => setPlaybook(e.target.value)}
            />
          </Field>
          <section className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs text-fg-muted">{t("memory.sentence.label")}</span>
              <Button
                variant="ghost"
                size="sm"
                data-testid="memory-when-toggle"
                onClick={() => {
                  if (!editingWhen && custom === undefined) {
                    setCustom(drafted);
                  }
                  setEditingWhen((value) => !value);
                }}
              >
                {t(editingWhen ? "memory.sentence.done" : "memory.sentence.change")}
              </Button>
            </div>
            <WhenSentence form={form} testId="memory-new-when" />
            {editingWhen ? <WhenFields value={form} onChange={setCustom} /> : null}
          </section>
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
            data-testid="memory-new-save"
            onClick={() => void save()}
            disabled={saving || title.trim().length === 0}
            loading={saving}
          >
            {t("memory.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
