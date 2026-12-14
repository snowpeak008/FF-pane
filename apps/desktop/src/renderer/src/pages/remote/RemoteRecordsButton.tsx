/**
 * B 端「远程开发记录」（七-1 第 7 步，docs/远程多平台与联机方式计划.md §6.2）。
 *
 * 别的电脑（A）在本机这个项目上做远程开发时，A 会把管理记录同步一份过来。B 的主人不连远程也能看：
 * 任务账本（哪些做完、在做、卡住，谁在做）、管理者和执行者的消息和汇报、A 在本机跑过的命令和改过的文件。
 * 只读：原件在 A。顶上写「最后同步：几分钟前」。没有同步过来的记录时不显示按钮。
 */

import type { ProjectId } from "@ff-pane/shared";
import { type ReactElement, useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { groupTaskBoard, type TaskAge, taskAgeOf } from "../../../../shared/workbench/task-board";
import type { RemoteRecordsView } from "../../../../shared-ipc/contracts";
import { Button } from "../../components/ui/Button";
import { Dialog, DialogBody, DialogContent, DialogHeader } from "../../components/ui/Dialog";
import { invokeQuery } from "../../ipc/query";
import { cn } from "../../lib/cn";

const POLL_MS = 15_000;
/** 开着的时候多久刷新一次。 */
const OPEN_POLL_MS = 5_000;

const OP_KEYS: Readonly<Record<string, string>> = {
  "shell.exec": "exec",
  "shell.interrupt": "interrupt",
  "fs.write": "write",
  "fs.read": "read",
  "fs.list": "list",
  "session.read": "log",
  "transfer.begin": "transferIn",
  "transfer.finish": "transferDone",
  "transfer.place": "transferPlace",
  "transfer.pull": "transferOut",
  "transfer.cancel": "transferCancel",
  "switch.request": "switchRequest",
  "recipe.run": "recipeRun",
  "recipe.stop": "recipeStop",
  "recipe.capture": "recipeCapture",
};
const THREAD_STATUS = ["done", "blocked", "failed", "progress"];

type Tab = "tasks" | "threads" | "ops";

export function RemoteRecordsButton({
  projectId,
}: {
  readonly projectId: ProjectId;
}): ReactElement | null {
  const { t } = useTranslation();
  const [view, setView] = useState<RemoteRecordsView | undefined>();
  const [open, setOpen] = useState(false);
  const [folderIndex, setFolderIndex] = useState(0);
  const [tab, setTab] = useState<Tab>("tasks");
  const [now, setNow] = useState(() => Date.now());
  /** 每台电脑的留言各写各的（切到别的电脑不会把写了一半的话带过去）。 */
  const [notes, setNotes] = useState<Readonly<Record<string, string>>>({});
  const [sending, setSending] = useState(false);
  const [has, setHas] = useState(false);

  /** 关着的时候只问一下有没有记录（便宜）；打开了才读整份。 */
  const check = useCallback(async () => {
    const settled = await invokeQuery("remote:records-has", { projectId });
    if (settled.status === "success") {
      setHas(settled.data.has);
    }
  }, [projectId]);

  const load = useCallback(async () => {
    const settled = await invokeQuery("remote:records-view", { projectId });
    if (settled.status === "success") {
      setView(settled.data);
      setHas(settled.data.folders.length > 0);
      setNow(Date.now());
    }
  }, [projectId]);

  useEffect(() => {
    void check();
    const timer = window.setInterval(() => void check(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [check]);

  useEffect(() => {
    if (!open) {
      return undefined;
    }
    void load();
    const timer = window.setInterval(() => void load(), OPEN_POLL_MS);
    return () => window.clearInterval(timer);
  }, [open, load]);

  if (!has) {
    return null;
  }
  const folders = view?.folders ?? [];
  const folder = folders[Math.min(folderIndex, folders.length - 1)];
  const ageText = (age: TaskAge): string =>
    age.unit === "now"
      ? t("workbench.canvas.tasks.age.now")
      : t(`workbench.canvas.tasks.age.${age.unit}`, { count: age.count });

  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        data-testid="remote-records-open"
        onClick={() => setOpen(true)}
      >
        {t("remote.records.open")}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent size="diff" data-testid="remote-records">
          <DialogHeader title={t("remote.records.title")} description={t("remote.records.intro")} />
          <DialogBody className="flex flex-col gap-2">
            {folders.length > 1 ? (
              <div className="flex flex-wrap gap-2">
                {folders.map((f, index) => (
                  <Button
                    key={f.folder}
                    type="button"
                    size="sm"
                    variant={index === folderIndex ? "primary" : "secondary"}
                    onClick={() => setFolderIndex(index)}
                  >
                    {f.deviceName}
                  </Button>
                ))}
              </div>
            ) : null}
            {folder !== undefined ? (
              <>
                <p className="text-xs text-fg" data-testid="remote-records-synced">
                  {folder.lastSyncAt !== undefined
                    ? t("remote.records.lastSync", {
                        device: folder.deviceName,
                        age: ageText(taskAgeOf(folder.lastSyncAt, now)),
                      })
                    : t("remote.records.neverSynced", { device: folder.deviceName })}
                </p>
                <div className="flex gap-2">
                  {(["tasks", "threads", "ops"] as const).map((key) => (
                    <Button
                      key={key}
                      type="button"
                      size="sm"
                      variant={tab === key ? "primary" : "ghost"}
                      data-testid={`remote-records-tab-${key}`}
                      onClick={() => setTab(key)}
                    >
                      {t(`remote.records.tab.${key}`)}
                    </Button>
                  ))}
                </div>
                <div className="max-h-[60vh] overflow-y-auto text-xs">
                  {tab === "tasks" ? (
                    folder.tasks.length === 0 ? (
                      <p className="text-fg-muted">{t("remote.records.noTasks")}</p>
                    ) : (
                      groupTaskBoard(folder.tasks).map((group) =>
                        group.items.length === 0 ? null : (
                          <section
                            key={group.key}
                            className="mb-2"
                            data-testid={`remote-records-group-${group.key}`}
                          >
                            <h4 className="mb-1 font-medium text-fg-muted">
                              {t(`workbench.canvas.tasks.group.${group.key}`, {
                                count: group.items.length,
                              })}
                            </h4>
                            <ul className="flex flex-col gap-1">
                              {group.items.map((item) => (
                                <li
                                  key={item.id}
                                  className="rounded-sm border border-border px-2 py-1"
                                  data-testid="remote-records-task"
                                >
                                  <span className="text-fg">{item.title}</span>
                                  <span className="ml-2 text-fg-muted">
                                    {item.assignee ?? t("workbench.canvas.tasks.unassigned")} ·{" "}
                                    {ageText(taskAgeOf(item.updatedAt, now))}
                                  </span>
                                  {item.progress !== undefined ? (
                                    <p className="line-clamp-2 text-fg-muted">{item.progress}</p>
                                  ) : null}
                                  {item.allow !== undefined ? (
                                    <p
                                      className="text-warning-text"
                                      data-testid="remote-records-task-allow"
                                    >
                                      {t("remote.records.allow", {
                                        what: [
                                          ...(item.allow.recipes ?? []),
                                          ...(item.allow.fileTypes ?? []),
                                          ...(item.allow.downloads !== undefined
                                            ? [item.allow.downloads]
                                            : []),
                                        ].join(t("remote.featureSep")),
                                      })}
                                    </p>
                                  ) : null}
                                </li>
                              ))}
                            </ul>
                          </section>
                        ),
                      )
                    )
                  ) : null}
                  {tab === "threads" ? (
                    folder.threads.length === 0 ? (
                      <p className="text-fg-muted">{t("remote.records.noThreads")}</p>
                    ) : (
                      <ul className="flex flex-col gap-1">
                        {folder.threads.map((m) => (
                          <li
                            key={m.id}
                            className="rounded-sm border border-border px-2 py-1"
                            data-testid="remote-records-thread"
                          >
                            <p className="text-fg-muted">
                              {new Date(m.ts).toLocaleString()} · {m.from} → {m.to}
                              {m.status !== undefined
                                ? ` · ${
                                    THREAD_STATUS.includes(m.status)
                                      ? t(`remote.records.status.${m.status}`)
                                      : m.status
                                  }`
                                : ""}
                            </p>
                            <p className="whitespace-pre-wrap break-words text-fg">{m.text}</p>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}
                  {tab === "ops" ? (
                    folder.ops.length === 0 ? (
                      <p className="text-fg-muted">{t("remote.records.noOps")}</p>
                    ) : (
                      <ul className="flex flex-col gap-1">
                        {folder.ops.map((op, index) => (
                          <li
                            // biome-ignore lint/suspicious/noArrayIndexKey: 只读列表，操作记录没有编号，同一毫秒可能有两条
                            key={`${op.at}-${index}`}
                            className={cn(
                              "rounded-sm border px-2 py-1",
                              op.ok ? "border-border" : "border-danger",
                            )}
                            data-testid="remote-records-op"
                          >
                            <span className="text-fg-muted">
                              {new Date(op.at).toLocaleString()} ·{" "}
                              {op.by === "owner"
                                ? t("remote.records.byOwner")
                                : (op.windowTitle ?? t("remote.records.byRemote"))}
                              {" · "}
                              {OP_KEYS[op.op] !== undefined
                                ? t(`remote.records.op.${OP_KEYS[op.op]}`)
                                : op.op}
                              {op.exitCode !== undefined
                                ? ` · ${
                                    op.exitCode === 0
                                      ? t("remote.records.exitOk")
                                      : t("remote.records.exitFailed", { code: op.exitCode })
                                  }`
                                : ""}
                            </span>
                            {op.command !== undefined || op.path !== undefined ? (
                              <p className="break-all font-mono text-fg">{op.command ?? op.path}</p>
                            ) : null}
                            {op.error !== undefined ? (
                              <p className="text-danger-text">{op.error}</p>
                            ) : null}
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}
                </div>
                {/* §6.4：B 的主人给那台电脑的管理者留言，对方下次同步时取走，和用户本人发的消息一样处理 */}
                <div
                  className="flex flex-col gap-1 border-t border-border pt-2"
                  data-testid="remote-records-notes"
                >
                  <span className="text-xs font-medium text-fg">
                    {t("remote.records.noteTitle", { device: folder.deviceName })}
                  </span>
                  <textarea
                    className="min-h-16 rounded-md border border-border bg-surface px-2 py-1 text-sm text-fg"
                    value={notes[folder.folder] ?? ""}
                    maxLength={4000}
                    aria-label={t("remote.records.noteTitle", { device: folder.deviceName })}
                    placeholder={t("remote.records.notePlaceholder")}
                    data-testid="remote-records-note-input"
                    onChange={(event) =>
                      setNotes((before) => ({ ...before, [folder.folder]: event.target.value }))
                    }
                  />
                  <div>
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      disabled={(notes[folder.folder] ?? "").trim() === "" || sending}
                      data-testid="remote-records-note-send"
                      onClick={() => {
                        const target = folder.folder;
                        setSending(true);
                        void invokeQuery("remote:records-note", {
                          projectId,
                          folder: target,
                          text: notes[target] ?? "",
                        }).then((settled) => {
                          setSending(false);
                          if (settled.status === "success" && settled.data.ok) {
                            setNotes((before) => ({ ...before, [target]: "" }));
                            void load();
                            return;
                          }
                          toast.error(
                            settled.status === "error"
                              ? settled.error.message
                              : (settled.data.error ?? t("remote.saveFailed")),
                          );
                        });
                      }}
                    >
                      {t("remote.records.noteSend")}
                    </Button>
                  </div>
                  {folder.notes.some((n) => !n.delivered) ? (
                    <p className="text-2xs text-fg-subtle">
                      {t("remote.records.notePendingHint", { device: folder.deviceName })}
                    </p>
                  ) : null}
                  {folder.notes.map((n) => (
                    <p
                      key={n.id}
                      className="text-xs text-fg-muted"
                      data-testid="remote-records-note"
                      data-delivered={n.delivered ? "true" : "false"}
                    >
                      {new Date(n.at).toLocaleString()} ·{" "}
                      {n.delivered
                        ? t("remote.records.noteDelivered")
                        : t("remote.records.notePending")}
                      {" · "}
                      {n.text}
                    </p>
                  ))}
                </div>
              </>
            ) : null}
          </DialogBody>
        </DialogContent>
      </Dialog>
    </>
  );
}
