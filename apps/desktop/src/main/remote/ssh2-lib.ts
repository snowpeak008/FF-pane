/**
 * ssh2 是 CommonJS 包，主进程打包成 ESM 后不能用具名导入（启动时报「Named export 'Server' not found」）。
 * 统一在这里用 require 取出来，其他文件都从这里拿。
 */

import { createRequire } from "node:module";
import type * as Ssh2 from "ssh2";

const ssh2 = createRequire(import.meta.url)("ssh2") as typeof Ssh2;

export const Client = ssh2.Client;
export type Client = Ssh2.Client;
export const Server = ssh2.Server;
export type Server = Ssh2.Server;
export const utils = ssh2.utils;
export type { AuthContext, ClientChannel, Connection } from "ssh2";

/**
 * 生成一对 ed25519 钥匙（OpenSSH 格式）。
 * ssh2 自己生成的钥匙偶尔解析不回来（实测约几十分之一报「Malformed OpenSSH private key」），
 * 所以生成后先解析、签一次名验一次，不行就重新生成。
 */
export function generateEd25519KeyPair(): {
  readonly privateKey: string;
  readonly publicKey: string;
} {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const pair = utils.generateKeyPairSync("ed25519");
    const parsedPrivate = utils.parseKey(pair.private);
    const parsedPublic = utils.parseKey(pair.public);
    if (parsedPrivate instanceof Error || parsedPublic instanceof Error) {
      continue;
    }
    const data = Buffer.from("ffpane-key-check");
    const signature = parsedPrivate.sign(data);
    if (signature instanceof Error || parsedPublic.verify(data, signature) !== true) {
      continue;
    }
    return { privateKey: pair.private, publicKey: pair.public.trim() };
  }
  throw new Error("生成设备钥匙失败");
}
