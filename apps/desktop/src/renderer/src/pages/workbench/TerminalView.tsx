/**
 * xterm 终端视图（T10.1 / T10.2）：按 windowId 槽位复用 PTY；卸载只退订不杀进程。
 */

import type { WorkbenchAiKind } from "@ff-pane/shared";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal } from "@xterm/xterm";
import { TerminalSquare } from "lucide-react";
import { type ReactElement, useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { TerminalInfo } from "../../../../shared-ipc/contracts";
import { Button } from "../../components/ui/Button";
import { Tooltip } from "../../components/ui/Tooltip";
import { invokeQuery } from "../../ipc/query";
import { useSubscription } from "../../ipc/useSubscription";
import { cn } from "../../lib/cn";
import { useTheme } from "../../theme";
import { forgetLiveTerminal, peekLiveTerminal, rememberLiveTerminal } from "./live-terminals";
import { createRelaunchGuard } from "./relaunch-guard";
import { TerminalLinkDialog } from "./TerminalLinkDialog";
import { CTRL_V, terminalKeyAction, terminalRightClickAction } from "./terminal-clipboard";
import { ackTerminalOutput } from "./terminal-output-ack";
import { terminalWebgl } from "./terminal-webgl";
import "@xterm/xterm/css/xterm.css";

/** 尺寸停止变化多久后才调伪终端（毫秒）。ConPTY 每调一次都整屏重画（1.0.8 查过）。 */
const PTY_RESIZE_SETTLE_MS = 150;

export interface TerminalViewProps {
  /** 工作台窗口 id（槽位键；与 PTY id 分离）。 */
  readonly windowId: string;
  readonly projectId: string;
  /** 工作目录；缺省时主进程回退用户主目录。 */
  readonly cwd?: string;
  /** cwd 不可用时的回退目录（项目根）。 */
  readonly fallbackCwd?: string;
  readonly className?: string;
  readonly onTerminalIdChange?: (terminalId: string | undefined) => void;
  readonly onExitCodeChange?: (exitCode: number | undefined) => void;
  readonly onCwdFallback?: () => void;
  /** AI 窗口：不自动 spawn shell，改走 workbench:launch-cli。 */
  readonly cliLaunch?: {
    readonly kind: WorkbenchAiKind;
    readonly projectRoot: string;
    readonly nativeSessionId?: string;
    readonly initialPrompt?: string;
    readonly resume?: boolean;
    readonly permission?: import("@ff-pane/shared").WorkbenchPermissionLevel;
    readonly role?: import("@ff-pane/shared").WorkbenchRole;
    /** false = 应用恢复的已停止窗口，不自动启动。 */
    readonly autoStart: boolean;
  };
  /** AI 窗口退出后的额外操作按钮。 */
  readonly onResume?: () => void;
  readonly onRestartFresh?: () => void;
  readonly onConvertToShell?: () => void;
  /** 启动成功后回写原生会话 id。 */
  readonly onNativeSessionId?: (nativeSessionId: string | undefined) => void;
  /** T10.5'：启动时权限被祖先封顶。 */
  readonly onPermissionCapped?: (
    effective: import("@ff-pane/shared").WorkbenchPermissionLevel,
  ) => void;
  /** 没有 node.exe 时回合信号装不上，投递一直要手动确认。 */
  readonly onTurnSignal?: (signal: "auto" | "manual") => void;
  /** T11.9：这次挂了哪些技能、跳过了哪些。 */
  readonly onSkills?: (
    report: import("../../../../shared-ipc/contracts").WindowSkillsReport | undefined,
  ) => void;
  readonly onLaunchRoute?: (route: {
    readonly connectionMode: "local_cli" | "relay";
    readonly providerName?: string;
    readonly model?: string;
    readonly reasoningEffort?: string;
  }) => void;
  /** 外部触发启动（续接 / 重新开始）。 */
  readonly launchNonce?: number;
  /** 用户点续接或重新开始之前。返回 false 则不启动。 */
  readonly beforeUserRelaunch?: () => boolean | Promise<boolean>;
  /** 由父级 nonce 触发的再拉起结束。成功时 ok 为 true。 */
  readonly onRelaunchSettled?: (ok: boolean, error?: string) => void;
}

interface ThemeColors {
  readonly background: string;
  readonly foreground: string;
  readonly cursor: string;
  readonly selectionBackground: string;
}

function readThemeColors(): ThemeColors {
  const styles = getComputedStyle(document.documentElement);
  const background = styles.getPropertyValue("--ff-surface-sunken").trim() || "#0a0d11";
  const foreground = styles.getPropertyValue("--ff-fg").trim() || "#e7eaf0";
  const cursor = styles.getPropertyValue("--ff-fg-muted").trim() || foreground;
  const selectionBackground = styles.getPropertyValue("--ff-surface-active").trim() || "#232a34";
  return { background, foreground, cursor, selectionBackground };
}

function monoFontFamily(): string {
  const styles = getComputedStyle(document.documentElement);
  const fromToken = styles.getPropertyValue("--font-mono").trim();
  return fromToken || '"Cascadia Mono", Consolas, ui-monospace, "SFMono-Regular", Menlo, monospace';
}

export function TerminalView({
  windowId,
  projectId,
  cwd,
  fallbackCwd,
  className,
  onTerminalIdChange,
  onExitCodeChange,
  onCwdFallback,
  cliLaunch,
  onResume,
  onRestartFresh,
  onConvertToShell,
  onNativeSessionId,
  onPermissionCapped,
  onTurnSignal,
  onSkills,
  onLaunchRoute,
  launchNonce = 0,
  beforeUserRelaunch,
  onRelaunchSettled,
}: TerminalViewProps): ReactElement {
  const { t } = useTranslation();
  const { resolvedTheme } = useTheme();
  const hostRef = useRef<HTMLDivElement | null>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const infoRef = useRef<TerminalInfo | null>(null);
  const [info, setInfo] = useState<TerminalInfo | null>(null);
  const [exitCode, setExitCode] = useState<number | undefined>(undefined);
  const [error, setError] = useState<string | undefined>(undefined);
  /** 终端里点了的链接，等用户在说明框里决定。 */
  const [linkUrl, setLinkUrl] = useState<string | undefined>(undefined);
  const [stopped, setStopped] = useState(
    () => cliLaunch !== undefined && cliLaunch.autoStart === false,
  );
  const [resumePickerHint, setResumePickerHint] = useState(false);
  // 「请在终端里选要续接的对话」只是提醒，几秒后自己收起（§9 界面精简）。
  useEffect(() => {
    if (!resumePickerHint) {
      return;
    }
    const timer = setTimeout(() => setResumePickerHint(false), 8000);
    return () => clearTimeout(timer);
  }, [resumePickerHint]);

  const onTerminalIdChangeRef = useRef(onTerminalIdChange);
  onTerminalIdChangeRef.current = onTerminalIdChange;
  const onExitCodeChangeRef = useRef(onExitCodeChange);
  onExitCodeChangeRef.current = onExitCodeChange;
  const onCwdFallbackRef = useRef(onCwdFallback);
  onCwdFallbackRef.current = onCwdFallback;
  const cliLaunchRef = useRef(cliLaunch);
  cliLaunchRef.current = cliLaunch;
  const nativeSessionIdRef = useRef<string | undefined>(cliLaunch?.nativeSessionId);
  if (cliLaunch?.nativeSessionId !== undefined) {
    nativeSessionIdRef.current = cliLaunch.nativeSessionId;
  }
  const onNativeSessionIdRef = useRef(onNativeSessionId);
  onNativeSessionIdRef.current = onNativeSessionId;
  const onPermissionCappedRef = useRef(onPermissionCapped);
  onPermissionCappedRef.current = onPermissionCapped;
  const onTurnSignalRef = useRef(onTurnSignal);
  onTurnSignalRef.current = onTurnSignal;
  const onSkillsRef = useRef(onSkills);
  onSkillsRef.current = onSkills;
  const onLaunchRouteRef = useRef(onLaunchRoute);
  onLaunchRouteRef.current = onLaunchRoute;
  const onRelaunchSettledRef = useRef(onRelaunchSettled);
  onRelaunchSettledRef.current = onRelaunchSettled;

  const writeToPty = useCallback((data: string) => {
    const current = infoRef.current;
    if (current === null || current.exited) {
      return;
    }
    void invokeQuery("terminal:write", { id: current.id, data });
  }, []);

  /** 当前挂着输出的终端（T11.0d：主进程只推挂着的）。 */
  const attachedIdRef = useRef<string | null>(null);
  /**
   * 先挂上再取回放：挂上之后的输出要么在回放里、要么在回放之后到，回放前到的会被 reset 清掉，不会丢也不会重。
   */
  const loadReplay = useCallback(async (term: Terminal, id: string): Promise<void> => {
    const previous = attachedIdRef.current;
    if (previous !== id) {
      attachedIdRef.current = id;
      if (previous !== null) {
        void invokeQuery("terminal:attach", { id: previous, attached: false });
      }
      await invokeQuery("terminal:attach", { id, attached: true });
    }
    const replay = await invokeQuery("terminal:get-replay", { id });
    if (replay.status === "success" && replay.data.data.length > 0) {
      // 等回放期间已经写进来的实时输出也在回放里：先清掉，免得写两遍。
      term.reset();
      term.write(replay.data.data);
    }
  }, []);

  const attachExisting = useCallback(
    async (existingId: string, cols: number, rows: number): Promise<boolean> => {
      const term = termRef.current;
      if (term === null) {
        return false;
      }
      const listed = await invokeQuery("terminal:list");
      const found =
        listed.status === "success"
          ? listed.data.find((item) => item.id === existingId && !item.exited)
          : undefined;
      if (found === undefined) {
        forgetLiveTerminal(windowId);
        return false;
      }
      infoRef.current = found;
      setInfo(found);
      onTerminalIdChangeRef.current?.(found.id);
      void invokeQuery("terminal:resize", { id: found.id, cols, rows });
      await loadReplay(term, found.id);
      return true;
    },
    [loadReplay, windowId],
  );

  const createWithCwd = useCallback(
    async (targetCwd: string | undefined, cols: number, rows: number) => {
      return invokeQuery("terminal:create", {
        ...(targetCwd === undefined ? {} : { cwd: targetCwd }),
        cols,
        rows,
        metadata: { windowId, projectId },
      });
    },
    [projectId, windowId],
  );

  const launchCli = useCallback(
    async (cols: number, rows: number, override?: Partial<NonNullable<typeof cliLaunch>>) => {
      const launch = { ...cliLaunchRef.current, ...override };
      if (
        launch.kind === undefined ||
        launch.projectRoot === undefined ||
        launch.projectRoot.trim() === ""
      ) {
        return { status: "error" as const, error: { message: "missing cli launch config" } };
      }
      const resuming = launch.resume === true;
      const sessionId = resuming
        ? (override?.nativeSessionId ?? launch.nativeSessionId ?? nativeSessionIdRef.current)
        : undefined;
      return invokeQuery("workbench:launch-cli", {
        windowId,
        projectId: projectId as never,
        projectRoot: launch.projectRoot,
        kind: launch.kind,
        cols,
        rows,
        ...(cwd !== undefined ? { cwd } : {}),
        ...(launch.initialPrompt !== undefined ? { initialPrompt: launch.initialPrompt } : {}),
        ...(resuming ? { resume: true } : {}),
        ...(sessionId !== undefined ? { nativeSessionId: sessionId } : {}),
        ...(launch.permission !== undefined ? { permission: launch.permission } : {}),
        ...(launch.role !== undefined ? { role: launch.role } : {}),
      });
    },
    [cwd, projectId, windowId],
  );

  const spawnTerminal = useCallback(async () => {
    const host = hostRef.current;
    const term = termRef.current;
    const fit = fitRef.current;
    if (host === null || term === null || fit === null) {
      return;
    }
    setError(undefined);
    setExitCode(undefined);
    setStopped(false);
    onExitCodeChangeRef.current?.(undefined);
    fit.fit();
    const cols = Math.max(term.cols, 2);
    const rows = Math.max(term.rows, 2);

    const existingId = peekLiveTerminal(windowId);
    if (existingId !== undefined) {
      if (await attachExisting(existingId, cols, rows)) {
        return;
      }
    }

    if (cliLaunchRef.current !== undefined) {
      const settled = await launchCli(cols, rows);
      if (settled.status === "error") {
        setError(settled.error.message);
        setStopped(true);
        onTerminalIdChangeRef.current?.(undefined);
        return;
      }
      rememberLiveTerminal(windowId, settled.data.terminal.id);
      infoRef.current = settled.data.terminal;
      setInfo(settled.data.terminal);
      onTerminalIdChangeRef.current?.(settled.data.terminal.id);
      if (settled.data.nativeSessionId !== undefined) {
        nativeSessionIdRef.current = settled.data.nativeSessionId;
      }
      onNativeSessionIdRef.current?.(settled.data.nativeSessionId);
      if (settled.data.permissionCapped === true) {
        onPermissionCappedRef.current?.(settled.data.effectivePermission);
      }
      onTurnSignalRef.current?.(settled.data.turnSignal);
      onSkillsRef.current?.(settled.data.skills);
      onLaunchRouteRef.current?.({
        connectionMode: settled.data.connectionMode,
        ...(settled.data.providerName !== undefined
          ? { providerName: settled.data.providerName }
          : {}),
        ...(settled.data.model !== undefined ? { model: settled.data.model } : {}),
        ...(settled.data.reasoningEffort !== undefined
          ? { reasoningEffort: settled.data.reasoningEffort }
          : {}),
      });
      setResumePickerHint(settled.data.resumePicker === true);
      await loadReplay(term, settled.data.terminal.id);
      return;
    }

    let settled = await createWithCwd(cwd, cols, rows);
    if (settled.status === "error" && fallbackCwd !== undefined && fallbackCwd !== cwd) {
      settled = await createWithCwd(fallbackCwd, cols, rows);
      if (settled.status === "success") {
        onCwdFallbackRef.current?.();
      }
    }
    if (settled.status === "error") {
      setError(settled.error.message);
      onTerminalIdChangeRef.current?.(undefined);
      return;
    }
    rememberLiveTerminal(windowId, settled.data.id);
    infoRef.current = settled.data;
    setInfo(settled.data);
    onTerminalIdChangeRef.current?.(settled.data.id);
    await loadReplay(term, settled.data.id);
  }, [attachExisting, createWithCwd, cwd, fallbackCwd, launchCli, loadReplay, windowId]);

  const restart = useCallback(async () => {
    const previous = infoRef.current;
    if (previous !== null) {
      forgetLiveTerminal(windowId);
      await invokeQuery("terminal:kill", { id: previous.id });
    }
    infoRef.current = null;
    setInfo(null);
    onTerminalIdChangeRef.current?.(undefined);
    termRef.current?.reset();
    await spawnTerminal();
  }, [spawnTerminal, windowId]);

  const relaunchGuardRef = useRef(createRelaunchGuard());
  const relaunchBusyRef = useRef(false);
  const [launching, setLaunching] = useState(false);

  const relaunchWith = useCallback(
    async (override: Partial<NonNullable<typeof cliLaunch>>) => {
      if (!relaunchGuardRef.current.tryEnter()) {
        return;
      }
      relaunchBusyRef.current = true;
      setLaunching(true);
      const host = hostRef.current;
      const term = termRef.current;
      const fit = fitRef.current;
      if (host === null || term === null || fit === null) {
        relaunchGuardRef.current.leave();
        relaunchBusyRef.current = false;
        setLaunching(false);
        onRelaunchSettledRef.current?.(false);
        return;
      }
      try {
        const previous = infoRef.current;
        if (previous !== null) {
          forgetLiveTerminal(windowId);
          await invokeQuery("terminal:kill", { id: previous.id });
        }
        infoRef.current = null;
        setInfo(null);
        setError(undefined);
        setExitCode(undefined);
        setStopped(false);
        setResumePickerHint(false);
        onExitCodeChangeRef.current?.(undefined);
        onTerminalIdChangeRef.current?.(undefined);
        term.reset();
        fit.fit();
        const cols = Math.max(term.cols, 2);
        const rows = Math.max(term.rows, 2);
        const settled = await launchCli(cols, rows, override);
        if (settled.status === "error") {
          setError(settled.error.message);
          setStopped(true);
          onRelaunchSettledRef.current?.(false, settled.error.message);
          return;
        }
        rememberLiveTerminal(windowId, settled.data.terminal.id);
        infoRef.current = settled.data.terminal;
        setInfo(settled.data.terminal);
        onTerminalIdChangeRef.current?.(settled.data.terminal.id);
        if (settled.data.nativeSessionId !== undefined) {
          nativeSessionIdRef.current = settled.data.nativeSessionId;
          onNativeSessionIdRef.current?.(settled.data.nativeSessionId);
        }
        if (settled.data.permissionCapped === true) {
          onPermissionCappedRef.current?.(settled.data.effectivePermission);
        }
        onTurnSignalRef.current?.(settled.data.turnSignal);
        onSkillsRef.current?.(settled.data.skills);
        onLaunchRouteRef.current?.({
          connectionMode: settled.data.connectionMode,
          ...(settled.data.providerName !== undefined
            ? { providerName: settled.data.providerName }
            : {}),
          ...(settled.data.model !== undefined ? { model: settled.data.model } : {}),
          ...(settled.data.reasoningEffort !== undefined
            ? { reasoningEffort: settled.data.reasoningEffort }
            : {}),
        });
        setResumePickerHint(settled.data.resumePicker === true);
        await loadReplay(term, settled.data.terminal.id);
      } finally {
        relaunchGuardRef.current.leave();
        relaunchBusyRef.current = false;
        setLaunching(false);
      }
    },
    [launchCli, loadReplay, windowId],
  );

  // 外部 nonce：父级驱动的再拉起（若仍使用）
  const lastNonceRef = useRef(0);
  useEffect(() => {
    if (launchNonce === 0 || launchNonce === lastNonceRef.current) {
      return;
    }
    lastNonceRef.current = launchNonce;
    const launch = cliLaunchRef.current;
    const resume = launch?.resume === true;
    if (resume) {
      if (launch?.nativeSessionId === undefined) {
        nativeSessionIdRef.current = undefined;
      }
      void relaunchWith({
        resume: true,
        ...(launch?.nativeSessionId !== undefined
          ? { nativeSessionId: launch.nativeSessionId }
          : {}),
      });
    } else {
      nativeSessionIdRef.current = undefined;
      void relaunchWith({ resume: false });
    }
  }, [launchNonce, relaunchWith]);

  useEffect(() => {
    const host = hostRef.current;
    if (host === null) {
      return;
    }
    const colors = readThemeColors();
    const term = new Terminal({
      convertEol: true,
      cursorBlink: true,
      fontFamily: monoFontFamily(),
      fontSize: 13,
      theme: {
        background: colors.background,
        foreground: colors.foreground,
        cursor: colors.cursor,
        selectionBackground: colors.selectionBackground,
      },
      allowProposedApi: true,
      // 终端里的超链接（OSC 8）点开先弹自己的说明框；xterm 默认的 confirm + 空白窗口会被安全基线拦掉。
      linkHandler: {
        activate: (event, uri) => {
          event.preventDefault();
          setLinkUrl(uri);
        },
        allowNonHttpProtocols: true,
      },
    });
    // 字宽按 Unicode 11 算（emoji 占两格），和 Claude Code / Codex 自己算的一致。
    // 用 xterm 默认的 Unicode 6 时 ✅🎉 这类只算一格，CLI 往回挪光标重画输入框会挪错行，
    // 输出里 emoji 越攒越多，输入框就越画越偏。
    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;
    const detachWebgl = terminalWebgl.attach(term);

    term.onData((data) => {
      writeToPty(data);
    });

    // 复制粘贴规则见 terminal-clipboard.ts：所有 CLI 一样。
    const copySelection = (): void => {
      const selection = term.getSelection();
      if (selection.length > 0) {
        void navigator.clipboard.writeText(selection);
      }
      term.clearSelection();
    };
    const pasteClipboard = (fallbackCtrlV: boolean): void => {
      void navigator.clipboard
        .readText()
        .catch(() => "")
        .then((text) => {
          if (text.length > 0) {
            // term.paste 会按 CLI 是否开了括号粘贴来包，多行不会被拆成一行行提交。
            term.paste(text);
          } else if (fallbackCtrlV) {
            // 剪贴板里没有文字（多半是图片）：交给 CLI，它自己的贴图功能照常用。
            writeToPty(CTRL_V);
          }
        });
    };
    term.attachCustomKeyEventHandler((event) => {
      const action = terminalKeyAction(event, term.hasSelection());
      if (action === "pass") {
        return true;
      }
      // 自己处理，不让浏览器再触发一次原生粘贴。
      event.preventDefault();
      if (action === "copy") {
        copySelection();
      } else if (action === "paste") {
        pasteClipboard(!event.shiftKey);
      }
      return false;
    });

    // 容器每动一下都会回调；行列没变不发，免得伪终端整屏重画。
    // 拖分隔线、拖窗口时尺寸连着变（T11.2c）：画面跟着变，伪终端等停下来再按最终尺寸调一次。
    let sentSize = "";
    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const sendSize = (): void => {
      resizeTimer = undefined;
      const current = infoRef.current;
      const size = current === null ? "" : `${current.id}:${term.cols}x${term.rows}`;
      if (current !== null && !current.exited && size !== sentSize) {
        sentSize = size;
        void invokeQuery("terminal:resize", {
          id: current.id,
          cols: term.cols,
          rows: term.rows,
        });
      }
    };
    const observer = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        // ignore fit races during teardown
        return;
      }
      if (resizeTimer !== undefined) {
        clearTimeout(resizeTimer);
      }
      resizeTimer = setTimeout(sendSize, PTY_RESIZE_SETTLE_MS);
    });
    observer.observe(host);

    // 右键：有选中就复制，没选中就粘贴。在捕获阶段先拦下，不让终端把右键当鼠标事件转给 CLI，
    // 否则开了鼠标模式的 CLI 会各自处理右键，表现不统一。
    const onRightButton = (event: MouseEvent): void => {
      if (event.button === 2) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onContextMenu = (event: MouseEvent): void => {
      event.preventDefault();
      event.stopPropagation();
      if (terminalRightClickAction(term.hasSelection()) === "copy") {
        copySelection();
      } else {
        pasteClipboard(false);
      }
      term.focus();
    };
    host.addEventListener("mousedown", onRightButton, true);
    host.addEventListener("mouseup", onRightButton, true);
    host.addEventListener("contextmenu", onContextMenu, true);

    // 输入法选词时终端收不到字，主进程以为没人在打字；告诉它，选词期间不投递。
    const reportComposing = (composing: boolean) => (): void => {
      const current = infoRef.current;
      if (current !== null && !current.exited) {
        void invokeQuery("terminal:composing", { id: current.id, composing });
      }
    };
    const onCompositionStart = reportComposing(true);
    const onCompositionEnd = reportComposing(false);
    host.addEventListener("compositionstart", onCompositionStart);
    host.addEventListener("compositionend", onCompositionEnd);

    const shouldAutoStart =
      cliLaunchRef.current === undefined || cliLaunchRef.current.autoStart !== false;
    if (shouldAutoStart || peekLiveTerminal(windowId) !== undefined) {
      void spawnTerminal();
    } else {
      setStopped(true);
    }

    return () => {
      host.removeEventListener("mousedown", onRightButton, true);
      host.removeEventListener("mouseup", onRightButton, true);
      host.removeEventListener("contextmenu", onContextMenu, true);
      host.removeEventListener("compositionstart", onCompositionStart);
      host.removeEventListener("compositionend", onCompositionEnd);
      observer.disconnect();
      if (resizeTimer !== undefined) {
        clearTimeout(resizeTimer);
      }
      detachWebgl();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [spawnTerminal, writeToPty, windowId]);

  useEffect(() => {
    const term = termRef.current;
    if (term === null) {
      return;
    }
    void resolvedTheme;
    const colors = readThemeColors();
    term.options.theme = {
      background: colors.background,
      foreground: colors.foreground,
      cursor: colors.cursor,
      selectionBackground: colors.selectionBackground,
    };
  }, [resolvedTheme]);

  useSubscription("terminal:output", (payload) => {
    const current = infoRef.current;
    const term = termRef.current;
    if (current === null || payload.id !== current.id || term === null) {
      // 不是这个视图的也回执，主进程那边不会因此卡住。
      ackTerminalOutput(payload.id, payload.data.length);
      return;
    }
    if (payload.reset === true) {
      term.reset();
    }
    term.write(payload.data, () => {
      ackTerminalOutput(payload.id, payload.data.length);
    });
  });

  useEffect(
    () => () => {
      const id = attachedIdRef.current;
      attachedIdRef.current = null;
      if (id !== null) {
        void invokeQuery("terminal:attach", { id, attached: false });
      }
    },
    [],
  );

  useSubscription("terminal:exit", (payload) => {
    const current = infoRef.current;
    if (current === null || payload.id !== current.id) {
      return;
    }
    forgetLiveTerminal(windowId);
    infoRef.current = { ...current, exited: true, exitCode: payload.exitCode };
    setInfo(infoRef.current);
    setExitCode(payload.exitCode);
    setStopped(cliLaunchRef.current !== undefined);
    onExitCodeChangeRef.current?.(payload.exitCode);
  });

  // 布局里的编号由 WorkbenchFlushBridge 记（窗口不显示时也要记）；这里只换续接用的编号。
  useSubscription("workbench:session-claimed", (payload) => {
    if (payload.windowId !== windowId) {
      return;
    }
    nativeSessionIdRef.current = payload.nativeSessionId;
  });

  // 平台正在重启这个窗口：旧终端结束到新终端接上之间不给重启按钮。
  const [platformRestarting, setPlatformRestarting] = useState(false);
  useSubscription("workbench:terminal-relaunching", (payload) => {
    if (payload.windowId === windowId) {
      setPlatformRestarting(payload.active);
    }
  });

  // 平台自己重启了这个窗口：旧终端已结束，改接新终端。
  useSubscription("workbench:terminal-replaced", (payload) => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (payload.windowId !== windowId || term === null || fit === null) {
      return;
    }
    setPlatformRestarting(false);
    if (infoRef.current?.id === payload.terminalId) {
      return;
    }
    setError(undefined);
    setExitCode(undefined);
    setStopped(false);
    setResumePickerHint(false);
    onExitCodeChangeRef.current?.(undefined);
    nativeSessionIdRef.current = payload.nativeSessionId;
    onTurnSignalRef.current?.(payload.turnSignal);
    onSkillsRef.current?.(payload.skills);
    fit.fit();
    void attachExisting(payload.terminalId, Math.max(term.cols, 2), Math.max(term.rows, 2));
  });

  const showCliActions =
    cliLaunch !== undefined && !platformRestarting && (stopped || exitCode !== undefined);

  return (
    <div className={cn("relative flex min-h-0 flex-1 flex-col bg-surface-sunken", className)}>
      <div ref={hostRef} className="min-h-0 flex-1 p-1" data-testid="terminal-host" />
      <TerminalLinkDialog
        url={linkUrl}
        onClose={() => {
          setLinkUrl(undefined);
          termRef.current?.focus();
        }}
      />
      {error !== undefined ? (
        <div className="absolute inset-x-0 bottom-0 border-t border-danger-border bg-danger-surface px-3 py-2 text-xs text-danger-text">
          {error}
          <Button className="ml-2" size="sm" variant="secondary" onClick={() => void restart()}>
            {t("workbench.terminal.restart")}
          </Button>
        </div>
      ) : null}
      {platformRestarting ? (
        <div
          className="absolute inset-x-0 bottom-0 z-10 border-t border-border bg-surface px-3 py-2 text-xs text-fg-muted"
          data-testid="terminal-platform-restarting"
        >
          {t("workbench.terminal.platformRestarting")}
        </div>
      ) : null}
      {resumePickerHint && !showCliActions ? (
        <div
          className="absolute inset-x-0 bottom-0 z-10 border-t border-border bg-surface px-3 py-2 text-xs text-fg-muted"
          data-testid="terminal-resume-picker-hint"
        >
          {t("workbench.terminal.resumePickerHint")}
        </div>
      ) : null}
      {showCliActions ? (
        <div
          className="absolute inset-x-0 bottom-0 z-10 flex flex-wrap items-center gap-2 border-t border-border bg-surface px-3 py-2 text-xs text-fg-muted"
          data-testid="terminal-cli-stopped"
        >
          {exitCode !== undefined ? (
            <span className="font-mono">{t("workbench.terminal.exited", { code: exitCode })}</span>
          ) : (
            <span>{t("workbench.window.status.stopped")}</span>
          )}
          <Button
            size="sm"
            variant="secondary"
            data-testid="cli-resume"
            disabled={launching}
            onClick={() => {
              if (relaunchBusyRef.current) {
                return;
              }
              relaunchBusyRef.current = true;
              setLaunching(true);
              void (async () => {
                let accepted = true;
                try {
                  if (beforeUserRelaunch !== undefined) {
                    accepted = await beforeUserRelaunch();
                  }
                  if (!accepted) {
                    return;
                  }
                  onResume?.();
                } finally {
                  if (!accepted) {
                    relaunchBusyRef.current = false;
                    setLaunching(false);
                  }
                }
              })();
            }}
          >
            {t("workbench.terminal.resume")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            data-testid="cli-restart-fresh"
            disabled={launching}
            onClick={() => {
              if (relaunchBusyRef.current) {
                return;
              }
              relaunchBusyRef.current = true;
              setLaunching(true);
              void (async () => {
                let accepted = true;
                try {
                  if (beforeUserRelaunch !== undefined) {
                    accepted = await beforeUserRelaunch();
                  }
                  if (!accepted) {
                    return;
                  }
                  onRestartFresh?.();
                } finally {
                  if (!accepted) {
                    relaunchBusyRef.current = false;
                    setLaunching(false);
                  }
                }
              })();
            }}
          >
            {t("workbench.terminal.restartFresh")}
          </Button>
          <Tooltip content={t("workbench.terminal.convertToShell")}>
            <Button
              size="sm"
              variant="ghost"
              iconOnly
              aria-label={t("workbench.terminal.convertToShell")}
              data-testid="cli-convert-shell"
              onClick={() => onConvertToShell?.()}
            >
              <TerminalSquare aria-hidden size={14} />
            </Button>
          </Tooltip>
        </div>
      ) : exitCode !== undefined ? (
        <div
          className="absolute inset-x-0 bottom-0 flex items-center gap-2 border-t border-border bg-surface px-3 py-2 text-xs text-fg-muted"
          data-testid="terminal-exited"
        >
          <span className="font-mono">{t("workbench.terminal.exited", { code: exitCode })}</span>
          <Button size="sm" variant="secondary" onClick={() => void restart()}>
            {t("workbench.terminal.restart")}
          </Button>
        </div>
      ) : null}
      {info !== null ? (
        <span className="sr-only" data-testid="terminal-id">
          {info.id}
        </span>
      ) : null}
      <span className="sr-only" data-testid="workbench-window-id">
        {windowId}
      </span>
    </div>
  );
}
