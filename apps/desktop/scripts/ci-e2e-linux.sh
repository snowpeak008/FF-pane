#!/usr/bin/env bash
# CI 的 Linux e2e：要在 dbus 会话里跑（ci.yml 里 dbus-run-session -- bash 本脚本）。
# 平台的密钥只存系统钥匙串、不退成明文，所以先起 gnome-keyring 并解锁，再跑 e2e。
set -euo pipefail

# 默认钥匙串叫 login；没有这个「默认」记录时存密钥会去弹窗问建哪个，无头环境里就失败了
mkdir -p "$HOME/.local/share/keyrings"
printf 'login' > "$HOME/.local/share/keyrings/default"
printf 'ci' | gnome-keyring-daemon --replace --unlock --components=secrets > /dev/null

cd "$(dirname "$0")/.."
# 先看一眼 Electron 选中的密钥后端，钥匙串没起来时一眼看出来（不挡后面的 e2e）
xvfb-run -a pnpm exec electron --no-sandbox scripts/ci-keyring-check.cjs ||
  echo "[ci] 钥匙串检查没过：看上一行 backend"
xvfb-run -a pnpm exec playwright test
