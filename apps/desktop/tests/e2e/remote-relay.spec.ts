/**
 * 远程主机第四期（docs/远程主机开发计划.md R4）：经云服务器中转。
 * 测试进程里用 ssh2 起一个假的服务器（像 OpenSSH 一样只做反向转发和转发，认签过名的钥匙），
 * 两个 FF-pane 都配它：B 经它接受连接，A 在界面上勾「经云服务器连」、填 B 的服务器端口、核对指纹、配对，
 * 然后在会话里跑一条命令；设备上标着「经云服务器」；假服务器转发的数据里找不到明文命令。
 */

import { createRequire } from "node:module";
import { createServer, type Server as NetServer, Socket } from "node:net";
import { expect, type Page, test } from "@playwright/test";
import { e2eTempDir, gotoRoute, type LaunchedApp, launchApp, removeE2eTempDirs } from "./_launch";

test.afterEach(removeE2eTempDirs);

// biome-ignore lint/suspicious/noExplicitAny: 测试里直接用 ssh2 的服务端
const ssh2 = createRequire(import.meta.url)("ssh2") as any;

async function startFakeRelay(): Promise<{ port: number; captured: Buffer[]; close: () => void }> {
  const pair = ssh2.utils.generateKeyPairSync("ed25519");
  const captured: Buffer[] = [];
  const listeners: NetServer[] = [];
  // biome-ignore lint/suspicious/noExplicitAny: ssh2 回调
  const server = new ssh2.Server({ hostKeys: [pair.private] }, (client: any) => {
    // biome-ignore lint/suspicious/noExplicitAny: ssh2 回调
    client.on("authentication", (ctx: any) => {
      if (ctx.method !== "publickey") {
        ctx.reject(["publickey"]);
        return;
      }
      const key = ssh2.utils.parseKey(`${ctx.key.algo} ${ctx.key.data.toString("base64")}`);
      if (
        ctx.signature !== undefined &&
        key.verify(ctx.blob, ctx.signature, ctx.hashAlgo) !== true
      ) {
        ctx.reject();
        return;
      }
      ctx.accept();
    });
    client.on("ready", () => {
      // biome-ignore lint/suspicious/noExplicitAny: ssh2 回调
      client.on("request", (accept: any, reject: any, name: string, info: any) => {
        if (name !== "tcpip-forward") {
          reject?.();
          return;
        }
        const listener = createServer((socket) => {
          client.forwardOut(
            info.bindAddr,
            info.bindPort,
            "127.0.0.1",
            socket.remotePort ?? 0,
            // biome-ignore lint/suspicious/noExplicitAny: ssh2 回调
            (error: any, channel: any) => {
              if (error) {
                socket.destroy();
                return;
              }
              socket.on("data", (d: Buffer) => captured.push(Buffer.from(d)));
              socket.pipe(channel).pipe(socket);
            },
          );
        });
        listener.listen(info.bindPort, "127.0.0.1", () => accept?.());
        listeners.push(listener);
      });
      // biome-ignore lint/suspicious/noExplicitAny: ssh2 回调
      client.on("tcpip", (accept: any, _reject: any, info: any) => {
        const channel = accept();
        const socket = new Socket();
        socket.connect(info.destPort, "127.0.0.1", () => socket.pipe(channel).pipe(socket));
        socket.on("error", () => channel.close());
      });
    });
    client.on("error", () => {});
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  return {
    port: server.address().port,
    captured,
    close: () => {
      for (const l of listeners) {
        l.close();
      }
      server.close();
    },
  };
}

async function createProject(app: LaunchedApp, dir: string, name: string): Promise<void> {
  await app.app.evaluate(async ({ dialog }, path) => {
    // biome-ignore lint/suspicious/noExplicitAny: E2E 打桩
    (dialog as any).showOpenDialog = async () => ({ canceled: false, filePaths: [path] });
  }, dir);
  await gotoRoute(app.page, "/projects");
  await app.page.getByRole("button", { name: "New project" }).click();
  await app.page.getByRole("button", { name: /Choose directory/i }).click();
  await app.page.locator("#create-project-name").fill(name);
  await app.page.getByRole("button", { name: "Create", exact: true }).click();
  await expect(app.page.getByRole("button", { name: new RegExp(`^${name}`) })).toBeVisible();
}

async function setupRelay(
  page: Page,
  relayPort: number,
  publish: boolean,
  listenPort: string,
): Promise<void> {
  await gotoRoute(page, "/settings?group=remote");
  const panel = page.getByTestId("remote-relay");
  await panel.getByTestId("remote-relay-host").fill("127.0.0.1");
  await panel.getByTestId("remote-relay-port").fill(String(relayPort));
  await panel.getByTestId("remote-relay-listen-port").fill(listenPort);
  await panel.getByTestId("remote-relay-save").click();
  await panel.getByRole("button", { name: "Check server" }).click();
  await panel.getByRole("button", { name: "Yes, this server" }).click();
  await expect(panel.getByTestId("remote-relay-fingerprint")).toBeVisible();
  if (publish) {
    await panel.getByTestId("remote-relay-publish").check();
  }
}

test("经云服务器中转：B 经服务器接受连接，A 经服务器核对指纹、配对、跑命令；服务器上看不到明文", async () => {
  test.setTimeout(150_000);
  const relay = await startFakeRelay();
  const discoveryPort = String(40000 + Math.floor(Math.random() * 10000));
  const hostApp = await launchApp({ extraEnv: { FF_PANE_REMOTE_DISCOVERY_PORT: discoveryPort } });
  const clientApp = await launchApp({ extraEnv: { FF_PANE_REMOTE_DISCOVERY_PORT: discoveryPort } });
  try {
    const b = hostApp.page;
    const a = clientApp.page;
    await createProject(hostApp, e2eTempDir("ffpane-e2e-relay-b-"), "B Relay");
    await createProject(clientApp, e2eTempDir("ffpane-e2e-relay-a-"), "A Relay");
    const listenPort = String(42000 + Math.floor(Math.random() * 5000));

    // ---- B：允许连接、开放项目（全放开上限）、配云服务器并经它接受连接 ----
    await gotoRoute(b, "/settings?group=remote");
    const sshPort = String(50000 + Math.floor(Math.random() * 10000));
    await b.getByTestId("remote-host-port").fill(sshPort);
    await b.getByTestId("remote-host-port").blur();
    await expect(b.getByTestId("remote-host-port")).toHaveValue(sshPort);
    await b.getByTestId("remote-host-enabled").check();
    await expect(b.getByTestId("remote-host-listening")).toBeVisible();
    await b.getByTestId("remote-share-pick").selectOption({ label: "B Relay" });
    await b.getByTestId("remote-share-add").click();
    await b
      .locator('[data-testid^="remote-share-"][data-testid$="-permission"]')
      .selectOption("yolo");
    await setupRelay(b, relay.port, true, listenPort);
    await expect(b.getByTestId("remote-relay-state")).toHaveText("Connected to server", {
      timeout: 15_000,
    });
    await b.locator('[data-testid^="remote-pairing-pick-"]').check();
    await b.getByTestId("remote-pairing-create").click();
    const code = (await b.getByTestId("remote-pairing-code").textContent())?.trim() ?? "";

    // ---- A：配同一台服务器，勾「经云服务器连」、填 B 的服务器端口、核对指纹、配对 ----
    await setupRelay(a, relay.port, false, String(Number(listenPort) + 1));
    await a.getByTestId("remote-add-via-relay").check();
    await a.getByTestId("remote-add-relay-port").fill(listenPort);
    await a.getByTestId("remote-add-check").click();
    const bFp = (await b.getByTestId("remote-host-fingerprint").textContent()) ?? "";
    await expect(a.getByTestId("remote-add-confirm")).toContainText(
      bFp.replace(/^.*\s/, "").trim(),
    );
    await a.getByTestId("remote-add-code").fill(code);
    await a.getByTestId("remote-add-pair").click();
    await expect(a.locator('[data-testid^="remote-device-"][data-testid$="-state"]')).toHaveText(
      "Online",
      {
        timeout: 20_000,
      },
    );
    await expect(a.locator('[data-testid^="remote-device-"][data-testid$="-route"]')).toHaveText(
      "Via relay",
    );

    // ---- 挂工作区、在会话里跑命令 ----
    await a.locator('[data-testid^="remote-mount-project-"]').selectOption({ label: "A Relay" });
    await a.locator('[data-testid^="remote-mount-label-"]').fill("relayed");
    await a.locator('[data-testid^="remote-mount-add-"]').click();
    await a.getByTestId("remote-open-sessions").click();
    await a.getByTestId("remote-tab-outgoing").click();
    await a.getByTestId("remote-client-input").fill('Write-Output ("VIA_RELAY_" + 7*6)');
    await a.getByTestId("remote-client-send").click();
    await expect(a.getByTestId("remote-outgoing-transcript")).toContainText("VIA_RELAY_42", {
      timeout: 30_000,
    });

    const all = Buffer.concat(relay.captured);
    expect(all.length).toBeGreaterThan(1000);
    expect(all.includes(Buffer.from("VIA_RELAY_"))).toBe(false);
  } finally {
    await clientApp.cleanup();
    await hostApp.cleanup();
    relay.close();
  }
});
