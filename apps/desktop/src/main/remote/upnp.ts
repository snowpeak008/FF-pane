/**
 * 远程主机：UPnP 端口映射（七-3 第 4 步，docs/远程多平台与联机方式计划.md §5、§18）。可选，默认关。
 *
 * B 的主人打开后，在家里路由器上开一个口子：外网的某个端口转到本机内置 SSH 服务的端口；
 * 再问路由器的外网地址，打招呼时报给 A（host-addresses.ts）。30 分钟续一次，关掉、退出时删掉。
 *
 * - 只和局域网里的路由器说话：SSDP 回答要来自局域网地址，路由器说明（LOCATION）里的主机必须就是回答的那台；
 *   只用 http，回复限长。
 * - 路由器给的外网地址本身是私有地址或 100.64/10（运营商没给公网 IP、或者前面还有一层路由器）：
 *   口子开了也没用，删掉，告诉 B 的主人走云服务器中转。
 * - 不用第三方库：SSDP 是一个 UDP 包，控制是一个 SOAP 的 HTTP POST。
 */

import { createSocket } from "node:dgram";
import { request as httpRequest } from "node:http";
import { classifySource } from "./addresses";

const SSDP_ADDRESS = "239.255.255.250";
const SSDP_PORT = 1900;
const SEARCH_TARGETS = [
  "urn:schemas-upnp-org:device:InternetGatewayDevice:1",
  "urn:schemas-upnp-org:device:InternetGatewayDevice:2",
  "urn:schemas-upnp-org:service:WANIPConnection:1",
  "urn:schemas-upnp-org:service:WANIPConnection:2",
  "urn:schemas-upnp-org:service:WANPPPConnection:1",
];
const HTTP_MAX_BYTES = 256 * 1024;
const HTTP_TIMEOUT_MS = 5000;
/** 口子开多久（秒）；30 分钟续一次。 */
export const UPNP_LEASE_SEC = 3600;
export const UPNP_RENEW_MS = 30 * 60 * 1000;
export const UPNP_DESCRIPTION = "FF-pane";
/** 外部端口被别的映射占了时，往后再试几个。 */
const PORT_TRIES = 5;

export class UpnpError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** 局域网里的地址（含本机，测试时假路由器在本机）。 */
function isLocalHost(host: string): boolean {
  const kind = classifySource(host.replace(/^\[|\]$/g, ""));
  return kind === "lan" || kind === "loopback";
}

// ---------- SSDP ----------

export interface SsdpAnswer {
  readonly location: string;
  /** 谁回的。 */
  readonly from: string;
}

/** 读一条 SSDP 回答，拿出 LOCATION。不是 http、主机不是回答的那台，都不要。 */
export function parseSsdpAnswer(text: string, from: string): SsdpAnswer | undefined {
  if (!/^HTTP\/1\.[01] 200/i.test(text)) {
    return undefined;
  }
  const match = /^location:\s*(\S+)\s*$/im.exec(text);
  const location = match?.[1];
  if (location === undefined) {
    return undefined;
  }
  try {
    const url = new URL(location);
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (url.protocol !== "http:" || host !== from.replace(/^::ffff:/i, "") || !isLocalHost(host)) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return { location, from };
}

/** 在局域网里喊一声「路由器在哪」，收一段时间的回答。 */
export function ssdpDiscover(waitMs = 2500): Promise<readonly SsdpAnswer[]> {
  return new Promise((resolve) => {
    const found = new Map<string, SsdpAnswer>();
    const socket = createSocket({ type: "udp4", reuseAddr: true });
    const finish = (): void => {
      try {
        socket.close();
      } catch {
        // 已经关了
      }
      resolve([...found.values()]);
    };
    socket.on("error", finish);
    socket.on("message", (message, rinfo) => {
      const answer = parseSsdpAnswer(message.toString("utf8"), rinfo.address);
      if (answer !== undefined && !found.has(answer.location)) {
        found.set(answer.location, answer);
      }
    });
    socket.bind(0, () => {
      for (const st of SEARCH_TARGETS) {
        const text = [
          "M-SEARCH * HTTP/1.1",
          `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}`,
          'MAN: "ssdp:discover"',
          "MX: 2",
          `ST: ${st}`,
          "",
          "",
        ].join("\r\n");
        socket.send(Buffer.from(text), SSDP_PORT, SSDP_ADDRESS, () => {});
      }
      setTimeout(finish, waitMs).unref?.();
    });
  });
}

// ---------- 路由器说明、SOAP ----------

export interface WanService {
  readonly serviceType: string;
  readonly controlUrl: string;
}

function tag(xml: string, name: string): string | undefined {
  const match = new RegExp(`<(?:\\w+:)?${name}>\\s*([^<]*?)\\s*</(?:\\w+:)?${name}>`, "i").exec(
    xml,
  );
  return match?.[1];
}

/** 从路由器说明里找能开口子的那个服务（WANIPConnection 或 WANPPPConnection）。 */
export function findWanService(xml: string, location: string): WanService | undefined {
  const base = tag(xml, "URLBase") ?? location;
  const services = xml.match(/<(?:\w+:)?service>[\s\S]*?<\/(?:\w+:)?service>/gi) ?? [];
  // WANIPConnection 优先，没有再用 WANPPPConnection
  const ranked = services
    .map((block) => ({
      serviceType: tag(block, "serviceType") ?? "",
      controlUrl: tag(block, "controlURL") ?? "",
    }))
    .filter((s) => /:WAN(IP|PPP)Connection:\d+$/.test(s.serviceType) && s.controlUrl !== "")
    .sort((a, b) => Number(/PPP/.test(a.serviceType)) - Number(/PPP/.test(b.serviceType)));
  const first = ranked[0];
  if (first === undefined) {
    return undefined;
  }
  try {
    const url = new URL(first.controlUrl, base);
    const locationHost = new URL(location).hostname;
    // 控制地址也必须在那台路由器上
    if (url.protocol !== "http:" || url.hostname !== locationHost) {
      return undefined;
    }
    return { serviceType: first.serviceType, controlUrl: url.toString() };
  } catch {
    return undefined;
  }
}

interface HttpResult {
  readonly status: number;
  readonly body: string;
  /** 本机连路由器用的地址（开口子时告诉路由器转到哪）。 */
  readonly localAddress: string;
}

function http(
  url: string,
  options: {
    readonly method?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string;
  },
): Promise<HttpResult> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" || !isLocalHost(parsed.hostname)) {
      reject(new UpnpError(`只和局域网里的路由器说话：${parsed.hostname}`));
      return;
    }
    const req = httpRequest(
      parsed,
      {
        method: options.method ?? "GET",
        headers: {
          ...(options.headers ?? {}),
          ...(options.body !== undefined
            ? { "Content-Length": String(Buffer.byteLength(options.body)) }
            : {}),
        },
        timeout: HTTP_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > HTTP_MAX_BYTES) {
            req.destroy(new UpnpError("路由器回的东西太大"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            localAddress: (req.socket?.localAddress ?? "").replace(/^::ffff:/i, ""),
          });
        });
        res.on("error", reject);
      },
    );
    req.on("timeout", () => req.destroy(new UpnpError("路由器没回应（超时）")));
    req.on("error", (error) =>
      reject(error instanceof UpnpError ? error : new UpnpError(`连不上路由器：${error.message}`)),
    );
    req.end(options.body);
  });
}

function escapeXml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

/** 调路由器的一个动作。出错时带上路由器给的错误号。 */
export async function soapCall(
  service: WanService,
  action: string,
  args: Readonly<Record<string, string | number>>,
): Promise<HttpResult> {
  const body = [
    '<?xml version="1.0"?>',
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">',
    "<s:Body>",
    `<u:${action} xmlns:u="${escapeXml(service.serviceType)}">`,
    ...Object.entries(args).map(([k, v]) => `<${k}>${escapeXml(String(v))}</${k}>`),
    `</u:${action}>`,
    "</s:Body>",
    "</s:Envelope>",
  ].join("");
  const result = await http(service.controlUrl, {
    method: "POST",
    headers: {
      "Content-Type": 'text/xml; charset="utf-8"',
      SOAPAction: `"${service.serviceType}#${action}"`,
    },
    body,
  });
  if (result.status !== 200) {
    const code = Number(tag(result.body, "errorCode"));
    const description = tag(result.body, "errorDescription") ?? `HTTP ${result.status}`;
    throw new UpnpError(
      `路由器拒绝了 ${action}：${description}${Number.isFinite(code) ? `（${code}）` : ""}`,
      Number.isFinite(code) ? code : undefined,
    );
  }
  return result;
}

// ---------- 开口子 ----------

export type UpnpState =
  | { readonly state: "off" }
  | { readonly state: "working" }
  | {
      readonly state: "on";
      readonly externalHost: string;
      readonly externalPort: number;
      readonly gateway: string;
    }
  /** 开好了，但路由器的外网地址不是公网地址：公网直连用不了。 */
  | { readonly state: "no-public"; readonly externalHost: string; readonly gateway: string }
  | { readonly state: "error"; readonly error: string };

export interface UpnpMapperDeps {
  /** 找路由器（测试换成假的）。 */
  readonly discover?: () => Promise<readonly SsdpAnswer[]>;
  readonly log?: (message: string) => void;
  readonly onState?: (state: UpnpState) => void;
  readonly renewMs?: number;
}

interface Mapping {
  readonly service: WanService;
  readonly externalPort: number;
  readonly internalPort: number;
}

/** B：在路由器上开一个口子转到本机端口，定期续，关的时候删掉。 */
export class UpnpMapper {
  private current: Mapping | undefined;
  private timer: NodeJS.Timeout | undefined;
  private wanted: number | undefined;
  private running: Promise<void> = Promise.resolve();
  state: UpnpState = { state: "off" };

  constructor(private readonly deps: UpnpMapperDeps = {}) {}

  private setState(state: UpnpState): void {
    this.state = state;
    this.deps.onState?.(state);
  }

  /** 要把外网转到本机这个端口（再调一次换端口；同一个端口只续）。 */
  start(port: number): Promise<void> {
    this.wanted = port;
    return this.queue(() => this.map(port));
  }

  /** 关掉：删口子。 */
  stop(): Promise<void> {
    this.wanted = undefined;
    clearTimeout(this.timer);
    this.timer = undefined;
    return this.queue(async () => {
      await this.unmap();
      this.setState({ state: "off" });
    });
  }

  private queue(fn: () => Promise<void>): Promise<void> {
    this.running = this.running.then(fn, fn);
    return this.running;
  }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      if (this.wanted !== undefined) {
        void this.start(this.wanted);
      }
    }, this.deps.renewMs ?? UPNP_RENEW_MS);
    this.timer.unref?.();
  }

  private async unmap(): Promise<void> {
    const mapping = this.current;
    this.current = undefined;
    if (mapping === undefined) {
      return;
    }
    await soapCall(mapping.service, "DeletePortMapping", {
      NewRemoteHost: "",
      NewExternalPort: mapping.externalPort,
      NewProtocol: "TCP",
    }).catch((error: unknown) => {
      this.deps.log?.(
        `UPnP 删口子没成功：${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  private async findService(): Promise<WanService> {
    const answers = await (this.deps.discover ?? ssdpDiscover)();
    if (answers.length === 0) {
      throw new UpnpError("局域网里没找到支持 UPnP 的路由器（路由器没开 UPnP，或者不支持）");
    }
    for (const answer of answers) {
      try {
        const description = await http(answer.location, {});
        const service = findWanService(description.body, answer.location);
        if (service !== undefined) {
          return service;
        }
      } catch {
        // 试下一个
      }
    }
    throw new UpnpError("找到了路由器，但它不让开端口映射");
  }

  private async map(port: number): Promise<void> {
    if (this.wanted !== port) {
      return;
    }
    if (this.state.state !== "on") {
      this.setState({ state: "working" });
    }
    try {
      if (this.current !== undefined && this.current.internalPort !== port) {
        await this.unmap();
      }
      const service = this.current?.service ?? (await this.findService());
      const ip = await soapCall(service, "GetExternalIPAddress", {});
      const externalHost = tag(ip.body, "NewExternalIPAddress") ?? "";
      const gateway = new URL(service.controlUrl).hostname;
      const kind = classifySource(externalHost);
      if (kind !== "public") {
        await this.unmap();
        this.setState({ state: "no-public", externalHost, gateway });
        this.schedule();
        return;
      }
      const internalClient = ip.localAddress;
      let externalPort = this.current?.externalPort ?? port;
      let lease = UPNP_LEASE_SEC;
      for (let attempt = 0; ; attempt += 1) {
        try {
          await soapCall(service, "AddPortMapping", {
            NewRemoteHost: "",
            NewExternalPort: externalPort,
            NewProtocol: "TCP",
            NewInternalPort: port,
            NewInternalClient: internalClient,
            NewEnabled: 1,
            NewPortMappingDescription: UPNP_DESCRIPTION,
            NewLeaseDuration: lease,
          });
          break;
        } catch (error) {
          const code = error instanceof UpnpError ? error.code : undefined;
          if (code === 725 && lease !== 0) {
            // 这台路由器只认永久的口子：照开，关的时候删
            lease = 0;
            continue;
          }
          if ((code === 718 || code === 729) && attempt < PORT_TRIES) {
            // 这个外部端口被别的映射占了：往后挪一个
            externalPort = externalPort >= 65535 ? 1024 : externalPort + 1;
            continue;
          }
          throw error;
        }
      }
      this.current = { service, externalPort, internalPort: port };
      this.setState({ state: "on", externalHost, externalPort, gateway });
      this.schedule();
    } catch (error) {
      this.setState({
        state: "error",
        error: error instanceof Error ? error.message : String(error),
      });
      // 过一阵再试（路由器重启、刚开 UPnP）
      this.schedule();
    }
  }
}
