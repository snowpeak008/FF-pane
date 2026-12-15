// CI 用：Linux 上 e2e 之前先看 Electron 的密钥存储能不能用（平台不做明文降级，钥匙串起不来时开配置、远程都会失败）。
// 用法：electron --no-sandbox scripts/ci-keyring-check.cjs
// 打印选中的后端、能不能加解密；能用退出 0，不能用退出 1。
const { app, safeStorage } = require("electron");

app.whenReady().then(() => {
  const available = safeStorage.isEncryptionAvailable();
  const backend =
    process.platform === "linux" ? safeStorage.getSelectedStorageBackend() : "(not linux)";
  let roundTrip = false;
  try {
    roundTrip = safeStorage.decryptString(safeStorage.encryptString("ffpane")) === "ffpane";
  } catch (error) {
    console.log(`encrypt/decrypt error: ${String(error)}`);
  }
  console.log(
    `safeStorage available=${available} backend=${backend} roundTrip=${roundTrip} XDG_CURRENT_DESKTOP=${process.env.XDG_CURRENT_DESKTOP ?? ""} DBUS=${process.env.DBUS_SESSION_BUS_ADDRESS ? "set" : "unset"}`,
  );
  app.exit(available && backend !== "basic_text" && roundTrip ? 0 : 1);
});
