/**
 * 终端里点链接（OSC 8 超链接，Claude Code / Codex 都会输出）时的确认框。
 * xterm 自带的做法是弹浏览器的 confirm 再 window.open() 一个空白页，空白页被主进程的安全基线拦掉，
 * 用户只看到一个没头没尾的框、链接也打不开。这里换成自己的框：说清是什么链接、会怎么打开。
 * 网页链接经 window.open 交给主进程的 setWindowOpenHandler，由系统默认浏览器打开；别的协议只给复制。
 */

import { type ReactElement, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../../components/ui/Button";
import { Dialog, DialogContent, DialogFooter, DialogHeader } from "../../components/ui/Dialog";

/** 只有 http / https 交给浏览器。 */
export function isWebLink(url: string): boolean {
  try {
    const protocol = new URL(url).protocol;
    return protocol === "http:" || protocol === "https:";
  } catch {
    return false;
  }
}

export interface TerminalLinkDialogProps {
  /** 要确认的链接；undefined 时不显示。 */
  readonly url: string | undefined;
  readonly onClose: () => void;
}

export function TerminalLinkDialog({ url, onClose }: TerminalLinkDialogProps): ReactElement {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (url !== undefined) {
      setCopied(false);
    }
  }, [url]);
  const web = url !== undefined && isWebLink(url);

  return (
    <Dialog
      open={url !== undefined}
      onOpenChange={(open) => {
        if (!open) {
          onClose();
        }
      }}
    >
      <DialogContent size="confirm" showClose={false} data-testid="terminal-link-dialog">
        <DialogHeader
          title={t("workbench.terminal.link.title")}
          description={web ? t("workbench.terminal.link.web") : t("workbench.terminal.link.other")}
        />
        <div
          className="max-h-32 overflow-auto break-all rounded border border-border bg-surface-sunken px-2 py-1.5 font-mono text-xs text-fg"
          data-testid="terminal-link-url"
        >
          {url}
        </div>
        <DialogFooter>
          <Button
            size="lg"
            variant="secondary"
            data-testid="terminal-link-copy"
            onClick={() => {
              if (url !== undefined) {
                void navigator.clipboard.writeText(url).then(() => setCopied(true));
              }
            }}
          >
            {copied ? t("workbench.terminal.link.copied") : t("workbench.terminal.link.copy")}
          </Button>
          <Button size="lg" variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          {web ? (
            <Button
              size="lg"
              variant="primary"
              data-testid="terminal-link-open"
              onClick={() => {
                // 主进程的 setWindowOpenHandler 把 http(s) 交给系统浏览器，并拒绝开新窗口。
                window.open(url, "_blank", "noopener");
                onClose();
              }}
            >
              {t("workbench.terminal.link.open")}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
