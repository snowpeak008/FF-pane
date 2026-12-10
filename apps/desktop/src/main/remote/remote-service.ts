/**
 * 远程主机：主进程里的总接线（R1.5–R1.8）。
 *
 * 一个 FF-pane 同时可以是 B（开着「允许连接」，内置 SSH 服务在听）和 A（连别的设备）。
 * 配置文件、身份、连接池、配对码、暂停状态都在这里；IPC 处理在 remote-main.ts。
 */

import type {
  RemoteClientView,
  RemoteDeviceView,
  RemoteFoundView,
  RemoteHostView,
  RemotePeerShareView,
} from "../../shared-ipc/contracts";
import { type AuditLogger, auditFile, createAuditLogger } from "./audit";
import { pairWithDevice, probeHostKey, RemoteDevicePool } from "./client";
import {
  addWorkspace,
  type ClientConfig,
  clientConfigFile,
  type KnownDevice,
  readClientConfig,
  withDevice,
  withDeviceName,
  withoutDevice,
  withoutWorkspace,
  writeClientConfig,
} from "./client-config";
import {
  type DiscoveryResponder,
  discoverDevices,
  discoveryPort,
  startDiscoveryResponder,
} from "./discovery";
import {
  type HostConfig,
  hostConfigFile,
  isDeviceId,
  type PairedPeer,
  type RemoteShare,
  readHostConfig,
  withEnabled,
  withoutPeer,
  withoutShare,
  withPeer,
  withPeerName,
  withPeerProjects,
  withPort,
  withShare,
  writeHostConfig,
} from "./host-config";
import { createHostHandler, type HostExecutor, type SharedProject } from "./host-handler";
import { type HostServerHandle, startHostServer } from "./host-server";
import type { HostSessions } from "./host-sessions";
import {
  type DeviceIdentity,
  fingerprintOf,
  identityFile,
  type KeyVault,
  loadOrCreateIdentity,
  renameIdentity,
} from "./identity";
import { PairingCodes } from "./pairing";
import type { RemoteRequest, RemoteResponse } from "./protocol";
import type { RemoteToolDeps, RemoteWorkspaceInfo } from "./remote-tool";

export interface RemoteServiceOptions {
  readonly globalRoot: string;
  readonly vault: KeyVault;
  readonly listProjects: () => Promise<readonly SharedProject[]>;
  readonly now?: () => number;
  readonly log?: (message: string) => void;
  /** 测试用：绑定地址（默认所有网卡）。 */
  readonly bindHost?: string;
  readonly discoveryPort?: number;
  /** 界面要刷新时（连上、断开、配对成功）。 */
  readonly onChanged?: () => void;
}

interface HelloInfo {
  readonly name: string;
  readonly paused: boolean;
  readonly shares: readonly RemotePeerShareView[];
}

function serialQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => undefined);
    return next;
  };
}

function parseShares(raw: unknown): RemotePeerShareView[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: RemotePeerShareView[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const r = item as Record<string, unknown>;
    if (typeof r["projectId"] === "string" && typeof r["name"] === "string") {
      out.push({
        projectId: r["projectId"],
        name: r["name"].slice(0, 200),
        maxPermission:
          r["maxPermission"] === "edit" ||
          r["maxPermission"] === "edit-exec" ||
          r["maxPermission"] === "yolo"
            ? r["maxPermission"]
            : "read-only",
        shell: r["shell"] === "cmd" ? "cmd" : "powershell",
      });
    }
  }
  return out;
}

export class RemoteService {
  private identity: DeviceIdentity | undefined;
  private server: HostServerHandle | undefined;
  private serverError: string | undefined;
  private responder: DiscoveryResponder | undefined;
  private readonly pairing: PairingCodes;
  private readonly paused = new Set<string>();
  private readonly notes = new Map<string, string[]>();
  private readonly hellos = new Map<string, HelloInfo>();
  private readonly hostQueue = serialQueue();
  private readonly clientQueue = serialQueue();
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  readonly pool: RemoteDevicePool;
  readonly audit: AuditLogger;
  private executor: HostExecutor | undefined;

  constructor(private readonly options: RemoteServiceOptions) {
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((message) => console.log(`[remote] ${message}`));
    this.pairing = new PairingCodes(this.now);
    this.audit = createAuditLogger(auditFile(options.globalRoot));
    this.pool = new RemoteDevicePool({
      identity: () => {
        const me = this.me();
        return { deviceId: me.deviceId, privateKey: me.privateKey };
      },
      now: this.now,
      onStatus: () => this.options.onChanged?.(),
    });
  }

  private get hostFile(): string {
    return hostConfigFile(this.options.globalRoot);
  }

  private get clientFile(): string {
    return clientConfigFile(this.options.globalRoot);
  }

  get auditLogFile(): string {
    return auditFile(this.options.globalRoot);
  }

  me(): DeviceIdentity {
    if (this.identity === undefined) {
      throw new Error("远程主机还没准备好");
    }
    return this.identity;
  }

  /** 第二期接上命令会话和文件操作。 */
  setExecutor(executor: HostExecutor): void {
    this.executor = executor;
  }

  /** 第二期：B 端的命令会话（断开、移除时一起关）。 */
  private sessions: HostSessions | undefined;

  attachSessions(sessions: HostSessions): void {
    this.sessions = sessions;
    this.executor = sessions.execute;
  }

  get hostSessions(): HostSessions | undefined {
    return this.sessions;
  }

  async start(): Promise<void> {
    this.identity = await loadOrCreateIdentity({
      file: identityFile(this.options.globalRoot),
      vault: this.options.vault,
      now: this.now,
    });
    const config = await readHostConfig(this.hostFile);
    if (config.enabled) {
      await this.startServer(config);
    }
  }

  private async startServer(config: HostConfig): Promise<void> {
    await this.stopServer();
    const identity = this.me();
    const handle = createHostHandler({
      readConfig: () => readHostConfig(this.hostFile),
      updatePeerName: (deviceId, name) =>
        this.updateHost((c) => withPeerName(c, deviceId, name)).then(() => undefined),
      listProjects: this.options.listProjects,
      self: () => ({ deviceId: this.me().deviceId, name: this.me().name }),
      isPaused: (deviceId) => this.paused.has(deviceId),
      takeNotes: (deviceId) => {
        const list = this.notes.get(deviceId) ?? [];
        this.notes.delete(deviceId);
        return list;
      },
      execute: (approved, request) =>
        this.executor !== undefined
          ? this.executor(approved, request)
          : Promise.resolve({
              ok: false,
              code: "failed",
              error: "对方的 FF-pane 还不支持这个操作",
            } as RemoteResponse),
      audit: this.audit,
      now: this.now,
    });
    try {
      this.server = await startHostServer(
        {
          port: config.port,
          ...(this.options.bindHost !== undefined ? { host: this.options.bindHost } : {}),
        },
        {
          hostKey: identity.privateKey,
          readConfig: () => readHostConfig(this.hostFile),
          pairing: this.pairing,
          onPaired: async (event) => {
            const next = await this.updateHost((c) =>
              withPeer(c, { ...event, name: "?", pairedAt: this.now() }),
            );
            this.options.onChanged?.();
            return next.peers.find((p) => p.deviceId === event.deviceId);
          },
          handle,
          log: this.log,
          onConnectionsChanged: () => this.options.onChanged?.(),
        },
      );
      this.serverError = undefined;
      this.responder = startDiscoveryResponder(
        () => ({
          deviceId: this.me().deviceId,
          name: this.me().name,
          port: this.server?.port ?? config.port,
          fingerprint: this.me().fingerprint,
        }),
        { port: this.options.discoveryPort ?? discoveryPort(), log: this.log },
      );
      this.log(`允许连接：在端口 ${this.server.port} 上听`);
    } catch (error) {
      this.server = undefined;
      const message = error instanceof Error ? error.message : String(error);
      this.serverError = /EADDRINUSE/.test(message)
        ? `端口 ${config.port} 被别的程序占了，换一个端口`
        : `没能开始监听：${message}`;
      this.log(this.serverError);
    }
  }

  private async stopServer(): Promise<void> {
    this.responder?.close();
    this.responder = undefined;
    const server = this.server;
    this.server = undefined;
    await server?.close();
  }

  private updateHost(fn: (config: HostConfig) => HostConfig): Promise<HostConfig> {
    return this.hostQueue(async () => {
      const next = fn(await readHostConfig(this.hostFile));
      await writeHostConfig(this.hostFile, next);
      return next;
    });
  }

  private updateClient(fn: (config: ClientConfig) => ClientConfig): Promise<ClientConfig> {
    return this.clientQueue(async () => {
      const next = fn(await readClientConfig(this.clientFile));
      await writeClientConfig(this.clientFile, next);
      return next;
    });
  }

  readHostConfig(): Promise<HostConfig> {
    return readHostConfig(this.hostFile);
  }

  readClientConfig(): Promise<ClientConfig> {
    return readClientConfig(this.clientFile);
  }

  // ---------- B 端 ----------

  async hostView(): Promise<RemoteHostView> {
    const config = await readHostConfig(this.hostFile);
    const projects = await this.options.listProjects();
    const names = new Map(projects.map((p) => [p.id, p.name]));
    const online = new Set(this.server?.connectedPeers() ?? []);
    const me = this.me();
    const pairing = this.pairing.current();
    return {
      deviceId: me.deviceId,
      name: me.name,
      fingerprint: me.fingerprint,
      enabled: config.enabled,
      port: config.port,
      listening: this.server !== undefined,
      ...(this.server !== undefined ? { listeningPort: this.server.port } : {}),
      ...(this.serverError !== undefined && config.enabled ? { error: this.serverError } : {}),
      shares: config.shares.map((s) => ({
        projectId: s.projectId,
        projectName: names.get(s.projectId) ?? s.projectId,
        missing: !names.has(s.projectId),
        maxPermission: s.maxPermission,
        shell: s.shell,
      })),
      peers: config.peers.map((p) => ({
        deviceId: p.deviceId,
        name: p.name,
        fingerprint: p.fingerprint,
        pairedAt: p.pairedAt,
        projectIds: p.projectIds,
        online: online.has(p.deviceId),
        paused: this.paused.has(p.deviceId),
      })),
      ...(pairing !== undefined ? { pairing } : {}),
    };
  }

  async setName(name: string): Promise<void> {
    this.identity = await renameIdentity(identityFile(this.options.globalRoot), this.me(), name);
  }

  async setEnabled(enabled: boolean): Promise<void> {
    const config = await this.updateHost((c) => withEnabled(c, enabled));
    if (enabled) {
      await this.startServer(config);
    } else {
      this.pairing.cancel();
      await this.stopServer();
    }
  }

  async setPort(port: number): Promise<void> {
    const config = await this.updateHost((c) => withPort(c, port));
    if (config.enabled) {
      await this.startServer(config);
    }
  }

  async setShare(share: RemoteShare): Promise<void> {
    const projects = await this.options.listProjects();
    if (!projects.some((p) => p.id === share.projectId)) {
      throw new Error("没有这个项目");
    }
    await this.updateHost((c) => withShare(c, share));
  }

  async removeShare(projectId: string): Promise<void> {
    await this.updateHost((c) => withoutShare(c, projectId));
  }

  async createPairing(projectIds: readonly string[]): Promise<void> {
    const config = await readHostConfig(this.hostFile);
    if (!config.enabled || this.server === undefined) {
      throw new Error("先打开「允许别的电脑连接」");
    }
    const shared = new Set(config.shares.map((s) => s.projectId));
    const chosen = projectIds.filter((id) => shared.has(id));
    if (chosen.length === 0) {
      throw new Error("先选至少一个开放的项目");
    }
    this.pairing.create(chosen);
  }

  cancelPairing(): void {
    this.pairing.cancel();
  }

  async removePeer(deviceId: string): Promise<void> {
    await this.sessions?.closePeer(deviceId);
    await this.updateHost((c) => withoutPeer(c, deviceId));
    this.paused.delete(deviceId);
    this.server?.disconnectPeer(deviceId);
  }

  async setPeerProjects(deviceId: string, projectIds: readonly string[]): Promise<void> {
    await this.updateHost((c) => withPeerProjects(c, deviceId, projectIds));
  }

  setPeerPaused(deviceId: string, paused: boolean): void {
    if (paused) {
      this.paused.add(deviceId);
    } else {
      this.paused.delete(deviceId);
    }
    this.options.onChanged?.();
  }

  disconnectPeer(deviceId: string): void {
    void this.sessions?.closePeer(deviceId);
    this.server?.disconnectPeer(deviceId);
  }

  isPeerPaused(deviceId: string): boolean {
    return this.paused.has(deviceId);
  }

  /** 给某台电脑攒一句提示，附在它下一次请求的结果里。 */
  addNote(deviceId: string, note: string): void {
    const list = this.notes.get(deviceId) ?? [];
    list.push(note);
    this.notes.set(deviceId, list.slice(-20));
  }

  peer(deviceId: string): Promise<PairedPeer | undefined> {
    return readHostConfig(this.hostFile).then((c) => c.peers.find((p) => p.deviceId === deviceId));
  }

  // ---------- A 端 ----------

  private deviceView(device: KnownDevice): RemoteDeviceView {
    const status = this.pool.status(device.deviceId);
    const hello = this.hellos.get(device.deviceId);
    return {
      deviceId: device.deviceId,
      name: device.name,
      fingerprint: device.fingerprint,
      host: device.host,
      port: device.port,
      state: status.state,
      ...(status.error !== undefined ? { error: status.error } : {}),
      ...(hello !== undefined ? { shares: hello.shares, paused: hello.paused } : {}),
    };
  }

  async clientView(): Promise<RemoteClientView> {
    const config = await readClientConfig(this.clientFile);
    const projects = await this.options.listProjects();
    const names = new Map(projects.map((p) => [p.id, p.name]));
    const devices = new Map(config.devices.map((d) => [d.deviceId, d]));
    return {
      devices: config.devices.map((d) => this.deviceView(d)),
      workspaces: config.workspaces.map((w) => {
        const remoteName = this.hellos
          .get(w.deviceId)
          ?.shares.find((s) => s.projectId === w.remoteProjectId)?.name;
        return {
          id: w.id,
          projectId: w.projectId,
          projectName: names.get(w.projectId) ?? w.projectId,
          deviceId: w.deviceId,
          deviceName: devices.get(w.deviceId)?.name ?? w.deviceId,
          remoteProjectId: w.remoteProjectId,
          ...(remoteName !== undefined ? { remoteProjectName: remoteName } : {}),
          label: w.label,
        };
      }),
    };
  }

  /** 向一台设备打个招呼，更新它开放给我的项目和暂停状态。 */
  async hello(device: KnownDevice): Promise<RemoteResponse> {
    const response = await this.pool.request(device, { op: "hello", name: this.me().name });
    if (response.ok) {
      const name = typeof response["name"] === "string" ? response["name"] : device.name;
      this.hellos.set(device.deviceId, {
        name,
        paused: response["paused"] === true,
        shares: parseShares(response["shares"]),
      });
      if (name !== device.name) {
        await this.updateClient((c) => withDeviceName(c, device.deviceId, name));
      }
    }
    return response;
  }

  async refresh(): Promise<void> {
    const config = await readClientConfig(this.clientFile);
    await Promise.all(config.devices.map((d) => this.hello(d)));
  }

  async discover(): Promise<readonly RemoteFoundView[]> {
    const config = await readClientConfig(this.clientFile);
    const known = new Set(config.devices.map((d) => d.deviceId));
    const myId = this.me().deviceId;
    const found = await discoverDevices({ port: this.options.discoveryPort ?? discoveryPort() });
    return found
      .filter((f) => f.deviceId !== myId)
      .map((f) => ({ ...f, known: known.has(f.deviceId) }));
  }

  probe(host: string, port: number): Promise<{ hostKey: string; fingerprint: string }> {
    return probeHostKey({ host, port });
  }

  /** 配对。成功后登记设备并记下它开放给我的项目。 */
  async pair(input: {
    readonly host: string;
    readonly port: number;
    readonly code: string;
    readonly hostKey: string;
  }): Promise<KnownDevice> {
    const fingerprint = fingerprintOf(input.hostKey);
    if (fingerprint === undefined) {
      throw new Error("对方的钥匙认不出来");
    }
    const me = this.me();
    const response = await pairWithDevice(
      { host: input.host, port: input.port },
      { deviceId: me.deviceId, privateKey: me.privateKey },
      { expectedHostKey: input.hostKey, code: input.code.trim(), myName: me.name },
    );
    if (!response.ok) {
      throw new Error(response.error);
    }
    const deviceId = response["deviceId"];
    if (!isDeviceId(deviceId)) {
      throw new Error("对方没报设备 ID");
    }
    const device: KnownDevice = {
      deviceId,
      name: typeof response["name"] === "string" ? response["name"].slice(0, 40) : input.host,
      hostKey: input.hostKey.trim(),
      fingerprint,
      host: input.host,
      port: input.port,
      addedAt: this.now(),
    };
    this.pool.disconnect(deviceId);
    await this.updateClient((c) => withDevice(c, device));
    this.hellos.set(deviceId, {
      name: device.name,
      paused: response["paused"] === true,
      shares: parseShares(response["shares"]),
    });
    void this.audit({
      at: this.now(),
      side: "client",
      deviceId,
      deviceName: device.name,
      op: "pair",
      ok: true,
    });
    // 配对用的是一条临时连接；接着用连接池打个招呼，之后就一直用这条。
    await this.hello(device);
    return device;
  }

  async removeDevice(deviceId: string): Promise<void> {
    this.pool.disconnect(deviceId);
    this.hellos.delete(deviceId);
    await this.updateClient((c) => withoutDevice(c, deviceId));
  }

  async addWorkspace(input: {
    readonly projectId: string;
    readonly deviceId: string;
    readonly remoteProjectId: string;
    readonly label: string;
  }): Promise<void> {
    const projects = await this.options.listProjects();
    if (!projects.some((p) => p.id === input.projectId)) {
      throw new Error("没有这个项目");
    }
    let error: string | undefined;
    await this.updateClient((c) => {
      const result = addWorkspace(c, input);
      if (!result.ok) {
        error = result.error;
        return c;
      }
      return result.config;
    });
    if (error !== undefined) {
      throw new Error(error);
    }
  }

  async removeWorkspace(id: string): Promise<void> {
    await this.updateClient((c) => withoutWorkspace(c, id));
  }

  /** A 端发请求（第三期的工作台工具用）。 */
  async request(
    deviceId: string,
    request: RemoteRequest,
    timeoutMs?: number,
  ): Promise<RemoteResponse> {
    const device = (await readClientConfig(this.clientFile)).devices.find(
      (d) => d.deviceId === deviceId,
    );
    if (device === undefined) {
      return { ok: false, code: "failed", error: "没有登记这台设备" };
    }
    return this.pool.request(device, request, timeoutMs);
  }

  /** 第三期：某个本机项目的远程工作区（给 AI 工具和角色说明）。没打过招呼的设备先打一次。 */
  async workspaceInfos(projectId: string): Promise<readonly RemoteWorkspaceInfo[]> {
    const config = await readClientConfig(this.clientFile);
    const mine = config.workspaces.filter((w) => w.projectId === projectId);
    const devices = new Map(config.devices.map((d) => [d.deviceId, d]));
    for (const deviceId of new Set(mine.map((w) => w.deviceId))) {
      const device = devices.get(deviceId);
      if (device !== undefined && !this.hellos.has(deviceId)) {
        await this.hello(device).catch(() => undefined);
      }
    }
    return mine.map((w) => {
      const share = this.hellos
        .get(w.deviceId)
        ?.shares.find((s) => s.projectId === w.remoteProjectId);
      return {
        id: w.id,
        label: w.label,
        deviceId: w.deviceId,
        deviceName: devices.get(w.deviceId)?.name ?? w.deviceId,
        remoteProjectId: w.remoteProjectId,
        ...(share !== undefined
          ? {
              remoteProjectName: share.name,
              maxPermission: share.maxPermission,
              shell: share.shell,
            }
          : {}),
        state: this.pool.status(w.deviceId).state,
      };
    });
  }

  /** 第三期：给工作台工具用的依赖。 */
  toolDeps(): RemoteToolDeps {
    return {
      workspaces: (projectId) => this.workspaceInfos(projectId),
      request: (deviceId, request, timeoutMs) => this.request(deviceId, request, timeoutMs),
      audit: this.audit,
      now: this.now,
    };
  }

  /** A 端：找远程工作区对应的设备和对方项目。 */
  private async workspaceTarget(
    workspaceId: string,
  ): Promise<{ deviceId: string; remoteProjectId: string; label: string }> {
    const config = await readClientConfig(this.clientFile);
    const workspace = config.workspaces.find((w) => w.id === workspaceId);
    if (workspace === undefined) {
      throw new Error("没有这个远程工作区");
    }
    return {
      deviceId: workspace.deviceId,
      remoteProjectId: workspace.remoteProjectId,
      label: workspace.label,
    };
  }

  /** A 端的人在界面上敲命令、看会话时用的身份：档报全放开，由 B 的上限说了算。 */
  private humanCaller() {
    return { permission: "yolo" as const, windowTitle: `${this.me().name} 的人（界面）` };
  }

  async clientSession(workspaceId: string, after: number): Promise<RemoteResponse> {
    const target = await this.workspaceTarget(workspaceId);
    return this.request(target.deviceId, {
      op: "session.read",
      projectId: target.remoteProjectId,
      after,
      caller: this.humanCaller(),
    });
  }

  async clientRun(workspaceId: string, command: string): Promise<RemoteResponse> {
    const target = await this.workspaceTarget(workspaceId);
    const response = await this.request(target.deviceId, {
      op: "shell.exec",
      projectId: target.remoteProjectId,
      command,
      waitSec: 0,
      caller: this.humanCaller(),
    });
    void this.audit({
      at: this.now(),
      side: "client",
      deviceId: target.deviceId,
      windowTitle: "（界面）",
      projectId: target.remoteProjectId,
      op: "shell.exec",
      command,
      ok: response.ok,
      ...(response.ok ? {} : { error: response.error }),
    });
    return response;
  }

  async clientInterrupt(workspaceId: string): Promise<RemoteResponse> {
    const target = await this.workspaceTarget(workspaceId);
    return this.request(target.deviceId, {
      op: "shell.interrupt",
      projectId: target.remoteProjectId,
      caller: this.humanCaller(),
    });
  }

  async close(): Promise<void> {
    await this.sessions?.close();
    this.pool.close();
    await this.stopServer();
  }
}
