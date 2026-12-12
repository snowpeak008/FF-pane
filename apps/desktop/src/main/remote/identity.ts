/**
 * 远程主机（docs/远程主机开发计划.md R1.1）：本机的设备身份。
 *
 * 每个 FF-pane 一份：设备 ID、名字、一对 ed25519 密钥。同一把钥匙两用：
 * 当 B 时是内置 SSH 服务的主机钥匙（指纹给对方核对），当 A 时是登录别人的钥匙。
 * 私钥交给系统加密存储（Windows 上是 DPAPI），`remote/identity.json` 里只有公钥和引用。
 */

import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { writeTextAtomic } from "@ff-pane/storage";
import { generateEd25519KeyPair, utils } from "./ssh2-lib";

// biome-ignore lint/suspicious/noControlCharactersInRegex: 有意剔除控制字符
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

export const REMOTE_DIR_NAME = "remote";
export const DEVICE_NAME_MAX = 40;

export function remoteDir(globalRoot: string): string {
  return join(globalRoot, REMOTE_DIR_NAME);
}

export function identityFile(globalRoot: string): string {
  return join(remoteDir(globalRoot), "identity.json");
}

/** 私钥放哪：主进程里接系统加密存储，测试里用内存。 */
export interface KeyVault {
  storeSecret(plaintext: string): Promise<string>;
  revealSecret(ref: string): Promise<string>;
  /** 删掉一份（移除配对的电脑时删共享密钥）；没有就算了。 */
  forgetSecret?(ref: string): Promise<void>;
}

export interface DeviceIdentity {
  readonly deviceId: string;
  readonly name: string;
  /** OpenSSH 一行格式：`ssh-ed25519 AAAA…`。 */
  readonly publicKey: string;
  readonly fingerprint: string;
  /** OpenSSH 私钥文本，只在主进程里用。 */
  readonly privateKey: string;
}

interface IdentityFileV1 {
  readonly v: 1;
  readonly deviceId: string;
  readonly name: string;
  readonly publicKey: string;
  readonly keyRef: string;
  readonly createdAt: number;
}

/** 公钥的指纹，和 OpenSSH 的 `SHA256:…` 写法一样。认不出的钥匙返回 undefined。 */
export function fingerprintOf(publicKey: string): string | undefined {
  const parsed = utils.parseKey(publicKey.trim());
  if (parsed instanceof Error) {
    return undefined;
  }
  const digest = createHash("sha256").update(parsed.getPublicSSH()).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

/** 从公钥二进制（SSH 线上格式）算指纹。 */
export function fingerprintOfBlob(blob: Buffer): string {
  return `SHA256:${createHash("sha256").update(blob).digest("base64").replace(/=+$/, "")}`;
}

/** 指纹给人核对时显示的前几位（去掉 `SHA256:`）。 */
export function fingerprintShort(fingerprint: string): string {
  return fingerprint.replace(/^SHA256:/, "").slice(0, 8);
}

/** 名字：去掉控制字符、首尾空白，限长；空了用电脑名。 */
export function cleanDeviceName(name: string, fallback = hostname()): string {
  const clean = name.replace(CONTROL_CHARS, "").trim().slice(0, DEVICE_NAME_MAX);
  if (clean !== "") {
    return clean;
  }
  const host = fallback.trim().slice(0, DEVICE_NAME_MAX);
  return host === "" ? "FF-pane" : host;
}

function parseIdentityFile(text: string): IdentityFileV1 | undefined {
  try {
    const raw = JSON.parse(text) as Partial<IdentityFileV1>;
    if (
      raw.v === 1 &&
      typeof raw.deviceId === "string" &&
      raw.deviceId !== "" &&
      typeof raw.name === "string" &&
      typeof raw.publicKey === "string" &&
      typeof raw.keyRef === "string" &&
      typeof raw.createdAt === "number"
    ) {
      return raw as IdentityFileV1;
    }
  } catch {
    // 坏了当没有
  }
  return undefined;
}

async function writeIdentityFile(file: string, data: IdentityFileV1): Promise<void> {
  await mkdir(dirname(file), { recursive: true });
  await writeTextAtomic(file, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * 读本机身份；没有（或私钥取不回来）就新建一份。
 * 新建等于换了一个设备：以前配对过的电脑要重新配对，这只在文件丢了、坏了时发生。
 */
export async function loadOrCreateIdentity(options: {
  readonly file: string;
  readonly vault: KeyVault;
  readonly now: () => number;
  readonly defaultName?: string;
}): Promise<DeviceIdentity> {
  let existing: IdentityFileV1 | undefined;
  try {
    existing = parseIdentityFile(await readFile(options.file, "utf8"));
  } catch {
    existing = undefined;
  }
  if (existing !== undefined) {
    try {
      const privateKey = await options.vault.revealSecret(existing.keyRef);
      const fingerprint = fingerprintOf(existing.publicKey);
      if (fingerprint !== undefined && !(utils.parseKey(privateKey) instanceof Error)) {
        return {
          deviceId: existing.deviceId,
          name: cleanDeviceName(existing.name, options.defaultName),
          publicKey: existing.publicKey,
          fingerprint,
          privateKey,
        };
      }
    } catch {
      // 私钥取不回来（换了 Windows 账户、加密存储坏了）：只能新建
    }
  }
  const pair = generateEd25519KeyPair();
  const publicKey = pair.publicKey;
  const fingerprint = fingerprintOf(publicKey);
  if (fingerprint === undefined) {
    throw new Error("生成的设备钥匙认不出来");
  }
  const keyRef = await options.vault.storeSecret(pair.privateKey);
  const data: IdentityFileV1 = {
    v: 1,
    deviceId: randomUUID(),
    name: cleanDeviceName(existing?.name ?? "", options.defaultName),
    publicKey,
    keyRef,
    createdAt: options.now(),
  };
  await writeIdentityFile(options.file, data);
  return {
    deviceId: data.deviceId,
    name: data.name,
    publicKey,
    fingerprint,
    privateKey: pair.privateKey,
  };
}

/** 改本机名字。 */
export async function renameIdentity(
  file: string,
  identity: DeviceIdentity,
  name: string,
): Promise<DeviceIdentity> {
  const text = await readFile(file, "utf8");
  const data = parseIdentityFile(text);
  if (data === undefined) {
    throw new Error("本机身份文件坏了");
  }
  const clean = cleanDeviceName(name);
  await writeIdentityFile(file, { ...data, name: clean });
  return { ...identity, name: clean };
}
