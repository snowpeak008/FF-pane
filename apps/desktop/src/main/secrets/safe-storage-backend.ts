import { safeStorage } from "electron";
import type { EncryptionBackend } from "./backend";

/**
 * 真实加密后端：薄封装 Electron safeStorage（技术选型 §6）。
 * Windows 底层为 DPAPI（绑定当前用户账户），macOS Keychain / Linux libsecret。
 * 只能在 Electron 主进程调用（app ready 之后）；Node 单测环境拿不到 safeStorage，
 * 本实现的可用性由 pnpm smoke 的 secrets-roundtrip 自测持续回归。
 */
export function createSafeStorageBackend(): EncryptionBackend {
  return {
    isAvailable: () =>
      safeStorage.isEncryptionAvailable() &&
      !plainTextOnLinux(process.platform, () => safeStorage.getSelectedStorageBackend()),
    encrypt: (plaintext) => safeStorage.encryptString(plaintext),
    decrypt: (ciphertext) => safeStorage.decryptString(ciphertext),
  };
}

/**
 * Linux 上没有 gnome-keyring / KWallet 时，Electron 退成 basic_text（用写死的钥匙「加密」，等于明文）。
 * 本应用不做明文降级（W1.5b），这时当成加密不可用（九，docs/远程多平台与联机方式计划.md §20 第 2 步）。
 */
export function plainTextOnLinux(platform: NodeJS.Platform, backend: () => string): boolean {
  if (platform !== "linux") {
    return false;
  }
  try {
    return backend() === "basic_text";
  } catch {
    return false;
  }
}
