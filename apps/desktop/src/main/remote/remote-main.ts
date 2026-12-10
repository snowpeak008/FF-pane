/**
 * 远程主机在主进程的接线：IPC 处理（设置里「远程」一组用）。
 * 规矩在 remote-service.ts 和各个模块里；这里只把界面的请求转过去，出错回人能看懂的话。
 */

import { join } from "node:path";
import { isWorkbenchPermissionLevel } from "@ff-pane/shared";
import { createProjectRegistry } from "@ff-pane/storage";
import type { RemoteClientResult, RemoteHostResult } from "../../shared-ipc/contracts";
import type { InvokeHandlers } from "../../shared-ipc/server";
import { createSafeStorageBackend, createSecretStore, resolveSecretsFile } from "../secrets";
import { clearAuditLog, readAuditEntries } from "./audit";
import { isValidHost } from "./client-config";
import { isRemoteShell, isValidPort } from "./host-config";
import type { KeyVault } from "./identity";
import { RemoteService } from "./remote-service";

type RemoteChannel = Extract<keyof InvokeHandlers, `remote:${string}`>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function createRemoteHandlers(service: RemoteService): Pick<InvokeHandlers, RemoteChannel> {
  const host = async (action: () => Promise<void> | void): Promise<RemoteHostResult> => {
    try {
      await action();
      return { ok: true, host: await service.hostView() };
    } catch (error) {
      return { ok: false, error: message(error), host: await service.hostView() };
    }
  };
  const client = async (
    action: () => Promise<unknown> | undefined,
  ): Promise<RemoteClientResult> => {
    try {
      await action();
      return { ok: true, client: await service.clientView() };
    } catch (error) {
      return { ok: false, error: message(error), client: await service.clientView() };
    }
  };
  return {
    "remote:host-view": () => service.hostView(),
    "remote:set-name": ({ name }) => host(() => service.setName(String(name))),
    "remote:set-enabled": ({ enabled }) => host(() => service.setEnabled(enabled === true)),
    "remote:set-port": ({ port }) =>
      host(() => {
        if (!isValidPort(port)) {
          throw new Error("端口要在 1024 到 65535 之间");
        }
        return service.setPort(port);
      }),
    "remote:share-set": ({ projectId, maxPermission, shell }) =>
      host(() => {
        if (!isWorkbenchPermissionLevel(maxPermission) || !isRemoteShell(shell)) {
          throw new Error("权限档或命令行不对");
        }
        return service.setShare({ projectId: String(projectId), maxPermission, shell });
      }),
    "remote:share-remove": ({ projectId }) => host(() => service.removeShare(String(projectId))),
    "remote:pairing-create": ({ projectIds }) =>
      host(() => service.createPairing(Array.isArray(projectIds) ? projectIds.map(String) : [])),
    "remote:pairing-cancel": () => host(() => service.cancelPairing()),
    "remote:peer-remove": ({ deviceId }) => host(() => service.removePeer(String(deviceId))),
    "remote:peer-set-projects": ({ deviceId, projectIds }) =>
      host(() =>
        service.setPeerProjects(
          String(deviceId),
          Array.isArray(projectIds) ? projectIds.map(String) : [],
        ),
      ),
    "remote:peer-pause": ({ deviceId, paused }) =>
      host(() => service.setPeerPaused(String(deviceId), paused === true)),
    "remote:peer-disconnect": ({ deviceId }) =>
      host(() => service.disconnectPeer(String(deviceId))),
    "remote:client-view": () => service.clientView(),
    "remote:refresh": async () => {
      await service.refresh();
      return service.clientView();
    },
    "remote:discover": async () => ({ found: await service.discover() }),
    "remote:probe": async ({ host: address, port }) => {
      if (!isValidHost(address) || !isValidPort(port)) {
        return { ok: false, error: "地址或端口不对" };
      }
      try {
        return { ok: true, ...(await service.probe(address, port)) };
      } catch (error) {
        return { ok: false, error: message(error) };
      }
    },
    "remote:pair": ({ host: address, port, code, hostKey }) =>
      client(() => {
        if (!isValidHost(address) || !isValidPort(port)) {
          throw new Error("地址或端口不对");
        }
        if (!/^\d{6}$/.test(String(code).trim())) {
          throw new Error("配对码是 6 位数字");
        }
        return service.pair({ host: address, port, code: String(code), hostKey: String(hostKey) });
      }),
    "remote:device-remove": ({ deviceId }) => client(() => service.removeDevice(String(deviceId))),
    "remote:workspace-add": ({ projectId, deviceId, remoteProjectId, label }) =>
      client(() =>
        service.addWorkspace({
          projectId: String(projectId),
          deviceId: String(deviceId),
          remoteProjectId: String(remoteProjectId),
          label: String(label),
        }),
      ),
    "remote:workspace-remove": ({ id }) => client(() => service.removeWorkspace(String(id))),
    "remote:audit-list": async () => ({ entries: await readAuditEntries(service.auditLogFile) }),
    "remote:audit-clear": async () => {
      await clearAuditLog(service.auditLogFile);
      return { ok: true };
    },
  };
}

/** 主进程里的系统加密存储（Windows 上是 DPAPI）。 */
export function createRemoteKeyVault(globalRoot: string): KeyVault {
  const store = createSecretStore({
    backend: createSafeStorageBackend(),
    secretsFile: resolveSecretsFile(globalRoot),
  });
  return {
    storeSecret: async (plaintext) => String(await store.storeSecret(plaintext)),
    revealSecret: (ref) => store.revealSecret(ref as never),
  };
}

/** 建远程主机服务。失败只记日志（远程功能不可用），不影响 FF-pane 启动。 */
export async function startRemoteService(options: {
  readonly globalRoot: string;
  readonly onChanged?: () => void;
}): Promise<RemoteService | undefined> {
  try {
    const registry = createProjectRegistry(join(options.globalRoot, "projects.json"));
    const service = new RemoteService({
      globalRoot: options.globalRoot,
      vault: createRemoteKeyVault(options.globalRoot),
      listProjects: async () =>
        (await registry.listProjects()).map((p) => ({
          id: String(p.id),
          name: p.name,
          rootPath: p.rootPath,
        })),
      ...(options.onChanged !== undefined ? { onChanged: options.onChanged } : {}),
    });
    await service.start();
    return service;
  } catch (error) {
    console.error(`[remote] 远程主机没启动：${message(error)}`);
    return undefined;
  }
}
