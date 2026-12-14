/**
 * 七-3 第 4 步（docs/远程多平台与联机方式计划.md §18）：UPnP 端口映射。
 * 假路由器：本机一个 HTTP 服务，给说明、接 SOAP 动作；SSDP 换成直接告诉它在哪。
 */

import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { KeyVault } from "../src/main/remote/identity";
import { RemoteService } from "../src/main/remote/remote-service";
import {
  findWanService,
  parseSsdpAnswer,
  UpnpMapper,
  type UpnpState,
} from "../src/main/remote/upnp";

const closers: (() => Promise<void> | void)[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("找路由器", () => {
  it("SSDP 回答：只要 http、主机就是回答的那台、在局域网里", () => {
    const answer = (location: string) =>
      `HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=120\r\nLOCATION: ${location}\r\nST: urn:x\r\n\r\n`;
    expect(parseSsdpAnswer(answer("http://192.168.1.1:5000/desc.xml"), "192.168.1.1")).toEqual({
      location: "http://192.168.1.1:5000/desc.xml",
      from: "192.168.1.1",
    });
    expect(parseSsdpAnswer(answer("http://192.168.1.1/d.xml"), "::ffff:192.168.1.1")).toBeDefined();
    expect(parseSsdpAnswer(answer("https://192.168.1.1/d.xml"), "192.168.1.1")).toBeUndefined();
    expect(parseSsdpAnswer(answer("http://192.168.1.9/d.xml"), "192.168.1.1")).toBeUndefined();
    expect(parseSsdpAnswer(answer("http://8.8.8.8/d.xml"), "8.8.8.8")).toBeUndefined();
    expect(parseSsdpAnswer("NOTIFY * HTTP/1.1\r\n\r\n", "192.168.1.1")).toBeUndefined();
  });

  it("路由器说明里找能开口子的服务：WANIPConnection 优先，相对地址拼好，控制地址不在那台路由器上不要", () => {
    const xml = (control: string, base = "") => `<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">${base}
<device><serviceList>
<service><serviceType>urn:schemas-upnp-org:service:WANPPPConnection:1</serviceType><controlURL>/ppp</controlURL></service>
<service><serviceType>urn:schemas-upnp-org:service:Layer3Forwarding:1</serviceType><controlURL>/l3</controlURL></service>
<service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>${control}</controlURL></service>
</serviceList></device></root>`;
    expect(findWanService(xml("/ctl/ip"), "http://192.168.1.1:5000/desc.xml")).toEqual({
      serviceType: "urn:schemas-upnp-org:service:WANIPConnection:1",
      controlUrl: "http://192.168.1.1:5000/ctl/ip",
    });
    expect(
      findWanService(
        xml("ip", "<URLBase>http://192.168.1.1:6000/</URLBase>"),
        "http://192.168.1.1:5000/d.xml",
      )?.controlUrl,
    ).toBe("http://192.168.1.1:6000/ip");
    expect(
      findWanService(xml("http://10.0.0.9/ctl"), "http://192.168.1.1:5000/d.xml"),
    ).toBeUndefined();
    expect(findWanService("<root/>", "http://192.168.1.1/d.xml")).toBeUndefined();
  });
});

interface FakeRouter {
  readonly location: string;
  readonly mappings: Map<number, { internalPort: number; client: string; lease: number }>;
  calls: string[];
  externalIp: string;
  /** 被别的映射占着的外部端口。 */
  readonly taken: Set<number>;
  permanentOnly: boolean;
}

function soapArg(body: string, name: string): string {
  return new RegExp(`<${name}>([^<]*)</${name}>`).exec(body)?.[1] ?? "";
}

async function fakeRouter(): Promise<FakeRouter> {
  const state: FakeRouter = {
    location: "",
    mappings: new Map(),
    calls: [],
    externalIp: "36.110.9.9",
    taken: new Set(),
    permanentOnly: false,
  };
  const fault = (code: number, text: string) =>
    `<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>${code}</errorCode><errorDescription>${text}</errorDescription></UPnPError></detail></s:Fault></s:Body></s:Envelope>`;
  const server: Server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.on("data", (chunk: Buffer) => {
      body += chunk.toString("utf8");
    });
    req.on("end", () => {
      if (req.method === "GET" && req.url === "/desc.xml") {
        res.end(`<?xml version="1.0"?><root><device><serviceList>
<service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:1</serviceType><controlURL>/ctl</controlURL></service>
</serviceList></device></root>`);
        return;
      }
      const action = /#(\w+)"?$/.exec(String(req.headers["soapaction"] ?? ""))?.[1] ?? "";
      state.calls.push(action);
      if (action === "GetExternalIPAddress") {
        res.end(
          `<s:Envelope><s:Body><u:GetExternalIPAddressResponse><NewExternalIPAddress>${state.externalIp}</NewExternalIPAddress></u:GetExternalIPAddressResponse></s:Body></s:Envelope>`,
        );
        return;
      }
      if (action === "AddPortMapping") {
        const external = Number(soapArg(body, "NewExternalPort"));
        const lease = Number(soapArg(body, "NewLeaseDuration"));
        if (state.permanentOnly && lease !== 0) {
          res.statusCode = 500;
          res.end(fault(725, "OnlyPermanentLeasesSupported"));
          return;
        }
        if (state.taken.has(external)) {
          res.statusCode = 500;
          res.end(fault(718, "ConflictInMappingEntry"));
          return;
        }
        state.mappings.set(external, {
          internalPort: Number(soapArg(body, "NewInternalPort")),
          client: soapArg(body, "NewInternalClient"),
          lease,
        });
        res.end("<s:Envelope><s:Body/></s:Envelope>");
        return;
      }
      if (action === "DeletePortMapping") {
        state.mappings.delete(Number(soapArg(body, "NewExternalPort")));
        res.end("<s:Envelope><s:Body/></s:Envelope>");
        return;
      }
      res.statusCode = 500;
      res.end(fault(401, "Invalid Action"));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const port = (server.address() as { port: number }).port;
  return Object.assign(state, { location: `http://127.0.0.1:${port}/desc.xml` });
}

function mapperFor(router: FakeRouter, renewMs?: number) {
  const states: UpnpState[] = [];
  const mapper = new UpnpMapper({
    discover: async () => [{ location: router.location, from: "127.0.0.1" }],
    onState: (s) => states.push(s),
    ...(renewMs !== undefined ? { renewMs } : {}),
  });
  closers.push(() => mapper.stop());
  return { mapper, states };
}

describe("开口子", () => {
  it("开、问外网地址、续期、删掉", async () => {
    const router = await fakeRouter();
    const { mapper } = mapperFor(router, 50);
    await mapper.start(47210);
    expect(mapper.state).toEqual({
      state: "on",
      externalHost: "36.110.9.9",
      externalPort: 47210,
      gateway: "127.0.0.1",
    });
    expect(router.mappings.get(47210)).toEqual({
      internalPort: 47210,
      client: "127.0.0.1",
      lease: 3600,
    });
    // 到点续一次
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(router.calls.filter((c) => c === "AddPortMapping").length).toBeGreaterThan(1);
    await mapper.stop();
    expect(router.mappings.size).toBe(0);
    expect(mapper.state).toEqual({ state: "off" });
  });

  it("外部端口被占了往后挪；路由器只认永久的口子就开永久的", async () => {
    const router = await fakeRouter();
    router.taken.add(47210);
    router.permanentOnly = true;
    const { mapper } = mapperFor(router);
    await mapper.start(47210);
    expect(mapper.state).toMatchObject({ state: "on", externalPort: 47211 });
    expect(router.mappings.get(47211)).toMatchObject({ internalPort: 47210, lease: 0 });
  });

  it("路由器的外网地址不是公网地址：不留口子，说明公网直连用不了", async () => {
    const router = await fakeRouter();
    router.externalIp = "100.72.1.5";
    const { mapper } = mapperFor(router);
    await mapper.start(47210);
    expect(mapper.state).toEqual({
      state: "no-public",
      externalHost: "100.72.1.5",
      gateway: "127.0.0.1",
    });
    expect(router.mappings.size).toBe(0);
  });

  it("没找到路由器：写清楚", async () => {
    const mapper = new UpnpMapper({ discover: async () => [] });
    closers.push(() => mapper.stop());
    await mapper.start(47210);
    expect(mapper.state.state).toBe("error");
    expect(mapper.state.state === "error" ? mapper.state.error : "").toContain(
      "没找到支持 UPnP 的路由器",
    );
  });
});

function memoryVault(): KeyVault {
  const store = new Map<string, string>();
  let n = 0;
  return {
    storeSecret: async (plain) => {
      n += 1;
      store.set(`k${n}`, plain);
      return `k${n}`;
    },
    revealSecret: async (ref) => store.get(ref) ?? "",
    forgetSecret: async (ref) => {
      store.delete(ref);
    },
  };
}

async function freePort(kind: "tcp" | "udp" = "tcp"): Promise<number> {
  if (kind === "udp") {
    const socket = createSocket("udp4");
    await new Promise<void>((resolve) => socket.bind(0, "127.0.0.1", () => resolve()));
    const port = socket.address().port;
    await new Promise<void>((resolve) => socket.close(() => resolve()));
    return port;
  }
  const server = createTcpServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as { port: number }).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

describe("B 打开 UPnP", () => {
  it("开着「允许连接」「允许从公网连接」和 UPnP 才开口子；报给对方的地址里有它；关掉「允许连接」就删", async () => {
    const router = await fakeRouter();
    const dir = mkdtempSync(join(tmpdir(), "ffpane-upnp-"));
    dirs.push(dir);
    const b = new RemoteService({
      globalRoot: dir,
      vault: memoryVault(),
      listProjects: async () => [],
      bindHost: "127.0.0.1",
      discoveryPort: await freePort("udp"),
      log: () => {},
      upnpDiscover: async () => [{ location: router.location, from: "127.0.0.1" }],
    });
    await b.start();
    closers.push(() => b.close());
    await b.setPort(await freePort());
    await b.setEnabled(true);
    const port = (await b.hostView()).listeningPort as number;
    // 只开 UPnP 不开公网：不开口子
    await b.setPublicAccess({ enabled: false, upnp: true });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(router.mappings.size).toBe(0);
    expect((await b.hostView()).publicAccess.upnp).toBe(true);
    // 开公网：开口子
    await b.setPublicAccess({ enabled: true });
    for (let i = 0; i < 50 && (await b.hostView()).upnp.state !== "on"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const view = await b.hostView();
    expect(view.upnp).toMatchObject({
      state: "on",
      externalHost: "36.110.9.9",
      externalPort: port,
    });
    expect(view.addresses).toContainEqual({
      host: "36.110.9.9",
      port,
      kind: "public",
      source: "upnp",
    });
    expect(router.mappings.get(port)?.internalPort).toBe(port);
    // 关掉「允许连接」：口子删掉
    await b.setEnabled(false);
    expect(router.mappings.size).toBe(0);
    expect((await b.hostView()).upnp).toEqual({ state: "off" });
  }, 30_000);
});
