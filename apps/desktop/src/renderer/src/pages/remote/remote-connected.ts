/**
 * B 端「正被远程开发」（docs/远程多平台与联机方式计划.md §4.4）：现在连着本机的电脑、各自在开发哪些项目。
 * 本机主人断开了的不算（它连不进来）。
 */

import type { RemoteHostView } from "../../../../shared-ipc/contracts";

export interface ConnectedPeer {
  readonly deviceId: string;
  readonly name: string;
  /** 给这台电脑的项目的名字。 */
  readonly projects: readonly string[];
  /** 本机的主人暂停了这台的远程操作。 */
  readonly paused: boolean;
  /** 这台正开着本机的远程桌面（十）。 */
  readonly desktop: boolean;
}

export function connectedPeers(view: RemoteHostView | undefined): readonly ConnectedPeer[] {
  if (view === undefined) {
    return [];
  }
  const names = new Map(view.shares.map((s) => [s.projectId, s.projectName]));
  return view.peers
    .filter((p) => p.online && !p.disconnected)
    .map((p) => ({
      deviceId: p.deviceId,
      name: p.name,
      projects: p.projectIds.map((id) => names.get(id) ?? id),
      paused: p.paused,
      desktop: p.desktopActive,
    }));
}
