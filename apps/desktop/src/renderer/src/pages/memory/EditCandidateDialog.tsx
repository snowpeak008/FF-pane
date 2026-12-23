import type { MemoryEntry } from "@ff-pane/shared";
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
import { applyWhenForm, type MemoryWhenForm, whenFormOf } from "./memory-view";
import { WhenFields, WhenSentence } from "./WhenFields";

export interface EditCandidateDialogProps {
  readonly projectRoot: string;
  /** 正在编辑的条目；null = 关闭。候选：改完通过；已生效：改完保存（状态不变）。 */
  readonly entry: MemoryEntry | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onSaved: () => void;
}

/**
 * 编辑候选并通过（W3.8b「编辑后通过」）：改标题 / 正文后以 active 状态整条写回，
 * saveEntry 会把文件从 candidates/ 迁到类别目录（自愈旧址副本）。
 * 时机（做法固定下来计划 §2.1）：先给一句大白话，对就不用动；不对点「改」展开勾选框。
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
  const [form, setForm] = useState<MemoryWhenForm>({
    types: [],
    moments: [],
    tools: "",
    level: "remind",
  });
  const [editingWhen, setEditingWhen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | undefined>(undefined);
  const isCandidate = entry?.status === "candidate";

  useEffect(() => {
    if (entry !== null) {
      setTitle(entry.title);
      setBody(entry.body);
      setForm(whenFormOf(entry));
      setEditingWhen(false);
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
      form,
    );
    if (!applied.ok) {
      setError(t("memory.when.mustNeedsVerdict"));
      setEditingWhen(true);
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
          <section className="flex flex-col gap-2">
            <div className="flex items-center gap-2">
              <span className="text-xs text-fg-muted">{t("memory.sentence.label")}</span>
              <Button
                variant="ghost"
                size="sm"
                data-testid="memory-when-toggle"
                onClick={() => setEditingWhen((open) => !open)}
              >
                {t(editingWhen ? "memory.sentence.done" : "memory.sentence.change")}
              </Button>
            </div>
            <WhenSentence form={form} testId="memory-dialog-when" />
            {editingWhen ? <WhenFields value={form} onChange={setForm} /> : null}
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
