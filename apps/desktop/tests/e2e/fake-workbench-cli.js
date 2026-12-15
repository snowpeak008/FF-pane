/**
 * T10.7a E2E 假 CLI：按 Claude 方式读取 --mcp-config，自行展开 ${VAR}，拉起 sidecar。
 * T11.19：工作台条目是 `type: http` 时不拉 sidecar，直接 POST 到主进程的 HTTP 服务（回 JSON 或 SSE）。
 * 按 whoami 是否有上级，走管理者或执行者脚本。不经 shell。
 */

const { spawn } = require("node:child_process");
const { readFileSync } = require("node:fs");
const { dirname, join } = require("node:path");

function expand(value) {
  return value.replace(/\$\{([A-Za-z0-9_]+)\}/g, (_match, name) => {
    return process.env[name] ?? `\${${name}}`;
  });
}

function loadServer() {
  const argv = process.argv.slice(2);
  const index = argv.indexOf("--mcp-config");
  if (index < 0 || argv[index + 1] === undefined) {
    return undefined;
  }
  const raw = JSON.parse(readFileSync(argv[index + 1], "utf8"));
  const servers = raw.mcpServers ?? raw;
  return servers["ffpane-workbench"];
}

/**
 * 钩子脚本：stdio 时和 sidecar 在同一目录；HTTP 时没有 sidecar，从 --settings 里的钩子命令取
 * （真 Claude 也是从那里拿）。
 */
function hookScriptPath(spec) {
  const script = Array.isArray(spec.args) ? spec.args[0] : undefined;
  if (typeof script === "string") {
    return join(dirname(script), "workbench-hook.mjs");
  }
  const argv = process.argv.slice(2);
  const index = argv.indexOf("--settings");
  if (index < 0 || argv[index + 1] === undefined) {
    return undefined;
  }
  const text = readFileSync(argv[index + 1], "utf8");
  const match = /"((?:[^"\\]|\\.)*workbench-hook\.mjs)"/.exec(text);
  return match === null ? undefined : JSON.parse(`"${match[1]}"`);
}

/** HTTP 方式：每次一个 POST；工具调用回的是 SSE，取最后一条带 id 的。 */
function createHttpSession(spec) {
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  for (const [key, value] of Object.entries(spec.headers ?? {})) {
    headers[key] = expand(String(value));
  }
  let id = 0;
  const post = (body) => fetch(spec.url, { method: "POST", headers, body: JSON.stringify(body) });
  const request = async (method, params) => {
    id += 1;
    const response = await post({ jsonrpc: "2.0", id, method, params });
    const text = await response.text();
    if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const events = text
        .split("\n")
        .filter((line) => line.startsWith("data: "))
        .map((line) => JSON.parse(line.slice(6)))
        .filter((event) => event.id !== undefined);
      return events.at(-1) ?? {};
    }
    try {
      return JSON.parse(text);
    } catch {
      return { error: { message: `HTTP ${response.status}` } };
    }
  };
  const notify = (method) => post({ jsonrpc: "2.0", method }).then(() => undefined);
  return { request, notify };
}

function startSidecar(spec) {
  const env = { ...process.env };
  for (const [key, value] of Object.entries(spec.env ?? {})) {
    env[key] = expand(String(value));
  }
  return spawn(spec.command, spec.args ?? [], {
    env,
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
}

function createSession(child) {
  let buffer = "";
  const waiters = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      const waiter = waiters.shift();
      if (waiter !== undefined && line.trim().length > 0) {
        waiter(JSON.parse(line));
      }
      newline = buffer.indexOf("\n");
    }
  });
  let id = 0;
  return (method, params) => {
    id += 1;
    const pending = new Promise((resolve) => {
      waiters.push(resolve);
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return pending;
  };
}

function toolText(response) {
  const result = response?.result ?? {};
  const content = Array.isArray(result.content) ? result.content[0] : undefined;
  return {
    text: typeof content?.text === "string" ? content.text : "",
    isError: result.isError === true,
    images: Array.isArray(result.content)
      ? result.content.filter((item) => item?.type === "image")
      : [],
  };
}

function fireStop(spec) {
  const hook = hookScriptPath(spec);
  if (hook === undefined) {
    return;
  }
  const child = spawn(process.execPath, [hook, "Stop"], {
    env: process.env,
    windowsHide: true,
    stdio: "ignore",
  });
  child.unref();
}

/** 触发一个钩子事件，stdin 给 JSON。 */
function fireHook(spec, event, stdin) {
  const hook = hookScriptPath(spec);
  if (hook === undefined) {
    return;
  }
  const child = spawn(process.execPath, [hook, event], {
    env: process.env,
    windowsHide: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  child.stdin.end(stdin);
  child.unref();
}

/** 模拟 Claude 的 StopFailure：这一轮因 API 错误结束（只带错误类型）。 */
function fireStopFailure(spec, errorType) {
  const hook = hookScriptPath(spec);
  if (hook === undefined) {
    return;
  }
  const child = spawn(process.execPath, [hook, "StopFailure"], {
    env: process.env,
    windowsHide: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  child.stdin.end(JSON.stringify({ error: errorType }));
  child.unref();
}

function keepAlive() {
  setInterval(() => undefined, 60_000);
}

async function main() {
  const script = process.env.FFPANE_WB_SCRIPT ?? "";
  const argv = process.argv.slice(2);
  if (script === "effort-worker" || script === "effort-self" || script === "role-self") {
    process.stdout.write(`FAKE_ARGV_JSON=${JSON.stringify(argv)}\n`);
    if (argv.includes("--resume")) {
      process.stdout.write("FFPANE_RESUMED=1\n");
      keepAlive();
      return;
    }
  }
  const spec = loadServer();
  const http = spec !== undefined && spec.type === "http" && typeof spec.url === "string";
  if (spec === undefined || (!http && typeof spec.command !== "string")) {
    process.stdout.write("FFPANE_MCP_NOCONFIG\n");
    keepAlive();
    return;
  }
  process.stdout.write(`FFPANE_MCP_TRANSPORT=${http ? "http" : "stdio"}\n`);
  let sidecarErr = "";
  let request;
  if (http) {
    const session = createHttpSession(spec);
    request = session.request;
    await request("initialize", { protocolVersion: "2025-06-18" });
    await session.notify("notifications/initialized");
  } else {
    const sidecar = startSidecar(spec);
    sidecar.stderr.setEncoding("utf8");
    sidecar.stderr.on("data", (chunk) => {
      sidecarErr += chunk;
    });
    request = createSession(sidecar);
    await request("initialize", { protocolVersion: "2025-06-18" });
    sidecar.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
    );
  }
  const tool = async (name, args) =>
    toolText(await request("tools/call", { name, arguments: args }));

  let who = await tool("ffpane_whoami", {});
  for (let attempt = 0; attempt < 20 && who.isError; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 400));
    who = await tool("ffpane_whoami", {});
  }
  if (who.isError) {
    process.stdout.write(`FFPANE_MCP_ERROR=${who.text}\n`);
    process.stdout.write(`FFPANE_MCP_SIDECAR=${sidecarErr.slice(0, 400)}\n`);
    keepAlive();
    return;
  }
  const me = JSON.parse(who.text);
  if (script === "remote") {
    // 远程主机第三期：列远程工作区、在对方的会话里跑命令、写文件、读回来。
    const listed = await tool("ffpane_remote_view", { action: "workspaces" });
    process.stdout.write(`FFPANE_REMOTE_WS=${listed.isError ? "error" : "ok"}\n`);
    const ran = await tool("ffpane_remote", {
      action: "shell",
      command: "echo AI_$((6*7))",
      waitSec: 60,
    });
    process.stdout.write(
      `FFPANE_REMOTE_SHELL=${ran.text.includes("AI_42") ? "ok" : `bad:${ran.text.slice(0, 200)}`}\n`,
    );
    const wrote = await tool("ffpane_remote", {
      action: "write",
      path: "from-a/hello.txt",
      content: "AI wrote this",
    });
    process.stdout.write(
      `FFPANE_REMOTE_WRITE=${wrote.isError ? `bad:${wrote.text.slice(0, 200)}` : "ok"}\n`,
    );
    const read = await tool("ffpane_remote_view", { action: "read", path: "from-a/hello.txt" });
    process.stdout.write(
      `FFPANE_REMOTE_READ=${read.text.includes("AI wrote this") ? "ok" : "bad"}\n`,
    );
    const escaped = await tool("ffpane_remote", {
      action: "write",
      path: "../evil.txt",
      content: "x",
    });
    process.stdout.write(`FFPANE_REMOTE_ESCAPE=${escaped.isError ? "denied" : "allowed"}\n`);
    process.stdout.write("FFPANE_REMOTE_DONE=1\n");
    keepAlive();
    return;
  }
  if (script === "remote-recipe") {
    // 七-2 第 2 步：做法。先看对方登记了什么，再按做法跑、查结果；没登记的跑不了。
    let listed = await tool("ffpane_remote_view", { action: "recipes" });
    for (let attempt = 0; attempt < 120 && !listed.text.includes("E2E Tests"); attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      listed = await tool("ffpane_remote_view", { action: "recipes" });
    }
    process.stdout.write(
      `FFPANE_RECIPE_LIST=${listed.text.includes("testFilter") ? "ok" : "bad"}\n`,
    );
    // §9.3：还没有任务、任务里没允许，跑不了；测试那边给这个窗口派一条允许了的任务以后再跑
    const blocked = await tool("ffpane_remote", { action: "recipe", recipe: "E2E Tests" });
    process.stdout.write(
      `FFPANE_RECIPE_NOTASK=${blocked.isError && blocked.text.includes("任务") ? "denied" : `bad:${blocked.text.slice(0, 200)}`}\n`,
    );
    let ran;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      ran = await tool("ffpane_remote", {
        action: "recipe",
        recipe: "E2E Tests",
        params: { testFilter: "Sea.Tests" },
        waitSec: 60,
      });
      if (!ran.isError || !ran.text.includes("任务")) {
        break;
      }
    }
    const missing = await tool("ffpane_remote", { action: "recipe", recipe: "rm -rf" });
    process.stdout.write(`FFPANE_RECIPE_MISSING=${missing.isError ? "denied" : "allowed"}\n`);
    process.stdout.write(
      `FFPANE_RECIPE_RUN=${ran?.text.includes("RECIPE_RAN Sea.Tests") ? "ok" : `bad:${(ran?.text ?? "").slice(0, 300)}`}\n`,
    );
    // §15.2：起一个跑很久的，等人关窗口
    const long = await tool("ffpane_remote", { action: "recipe", recipe: "E2E Long", waitSec: 0 });
    process.stdout.write(
      `FFPANE_RECIPE_LONG=${long.text.includes("还在跑") ? "running" : `bad:${long.text.slice(0, 200)}`}\n`,
    );
    // 十二：截做法里写死的那个窗口（e2e 里 B 用假窗口），结果里有一张图
    const shot = await tool("ffpane_remote", { action: "screenshot", recipe: "E2E Long" });
    const image = shot.images[0];
    process.stdout.write(
      `FFPANE_RECIPE_SHOT=${!shot.isError && image?.mimeType === "image/png" && image.data.length > 20 && shot.text.includes("Unity 2022") ? "ok" : `bad:${shot.text.slice(0, 200)}`}\n`,
    );
    const noShot = await tool("ffpane_remote", { action: "screenshot", recipe: "E2E Tests" });
    process.stdout.write(
      `FFPANE_RECIPE_NOSHOT=${noShot.isError && noShot.images.length === 0 ? "denied" : "allowed"}\n`,
    );
    process.stdout.write("FFPANE_RECIPE_DONE=1\n");
    keepAlive();
    return;
  }
  if (script === "remote-transfer") {
    // 七-2 第 1 步：传文件。开关关着先被拒；等 B 的主人打开（测试在界面上点），再发一个目录、查进度、放进项目。
    const off = await tool("ffpane_remote", { action: "send", path: "art" });
    process.stdout.write(
      `FFPANE_XFER_OFF=${off.isError && off.text.includes("传文件") ? "ok" : `bad:${off.text.slice(0, 200)}`}\n`,
    );
    let started;
    for (let attempt = 0; attempt < 120; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      started = await tool("ffpane_remote", { action: "send", path: "art" });
      if (!started.isError) {
        break;
      }
    }
    const id = /(t-[a-z0-9-]+)/.exec(started?.text ?? "")?.[1];
    process.stdout.write(
      `FFPANE_XFER_STARTED=${id ?? `bad:${(started?.text ?? "").slice(0, 200)}`}\n`,
    );
    let arrived = false;
    for (let attempt = 0; id !== undefined && attempt < 120; attempt += 1) {
      const status = await tool("ffpane_remote_view", { action: "transfers", id });
      if (status.text.includes("已到收件区")) {
        arrived = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    process.stdout.write(`FFPANE_XFER_ARRIVED=${arrived ? "ok" : "bad"}\n`);
    const placed = await tool("ffpane_remote", { action: "place", id, dest: "Assets" });
    process.stdout.write(
      `FFPANE_XFER_PLACED=${placed.isError ? `bad:${placed.text.slice(0, 200)}` : "ok"}\n`,
    );
    process.stdout.write("FFPANE_XFER_DONE=1\n");
    keepAlive();
    return;
  }
  if (script === "online") {
    // 在线监管：先请用户拍板，再循环 ffpane_wait_events；拍板结果和下线都从等待调用里拿。
    const plan = await tool("ffpane_write_brief", { name: "online-plan.md", content: "# 计划" });
    await tool("ffpane_request_decision", {
      question: "要不要继续？",
      options: ["继续", "先停"],
      briefPath: JSON.parse(plan.text).relativePath,
    });
    process.stdout.write("FFPANE_ONLINE_LOOP=1\n");
    for (let round = 0; round < 40; round += 1) {
      const waited = await tool("ffpane_wait_events", { timeoutSec: 10 });
      const outcome = JSON.parse(waited.text);
      if (typeof outcome.messages === "string" && outcome.messages.includes("用户的决定")) {
        process.stdout.write("FFPANE_ONLINE_GOT_DECISION=1\n");
      }
      if (outcome.stop === true) {
        process.stdout.write("FFPANE_ONLINE_STOPPED=1\n");
        break;
      }
    }
    keepAlive();
    return;
  }
  if (script === "decision") {
    // 用户自己开的顶层窗口请用户拍板，等用户在界面上点选，再读回收件箱。
    const plan = await tool("ffpane_write_brief", {
      name: "decision-plan.md",
      content:
        "# 回归测试频率\n\n- 每晚跑：省时间，问题晚一天发现。\n- 每次提交都跑：慢，但马上发现。\n\n建议：每晚跑。",
    });
    const asked = await tool("ffpane_request_decision", {
      question: "回归测试改成每晚跑一次吗？",
      options: ["每晚跑", "保持每次提交都跑"],
      briefPath: JSON.parse(plan.text).relativePath,
    });
    process.stdout.write(`FFPANE_DECISION_ASKED=${asked.isError ? "error" : "ok"}\n`);
    let stdin = "";
    process.stdin.on("data", (chunk) => {
      stdin += chunk.toString("utf8");
    });
    process.stdin.resume();
    for (let i = 0; i < 120 && !stdin.includes("[新消息]"); i += 1) {
      fireStop(spec);
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    const inbox = await tool("ffpane_read_inbox", { mode: "unread", limit: 20 });
    process.stdout.write(`FFPANE_DECISION_REMINDER=${stdin.includes("[新消息]") ? "yes" : "no"}\n`);
    process.stdout.write(`FFPANE_DECISION_INBOX=${inbox.text}\n`);
    process.stdout.write("FFPANE_DECISION_DONE=1\n");
    keepAlive();
    return;
  }
  if (script === "role-self") {
    // T11.1：普通窗口自己改成管理者，这一轮结束后平台带着限制续接重启，不弹确认框。
    const role = await tool("ffpane_set_role", { windowId: me.windowId, role: "manager" });
    process.stdout.write(`FFPANE_MCP_ROLE=${role.text}
`);
    fireStop(spec);
    keepAlive();
    return;
  }
  if (script === "effort-self") {
    let changed = await tool("ffpane_set_model_effort", {
      windowId: me.windowId,
      reasoningEffort: "low",
    });
    for (let attempt = 0; attempt < 20 && changed.isError; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      changed = await tool("ffpane_set_model_effort", {
        windowId: me.windowId,
        reasoningEffort: "low",
      });
    }
    process.stdout.write(`FFPANE_MCP_EFFORT=${changed.text}\n`);
    fireStop(spec);
    keepAlive();
    return;
  }
  if (script === "effort-worker" && (me.parent === null || me.parent === undefined)) {
    let opened = await tool("ffpane_open_window", {
      cli: "claude",
      role: "worker",
      permission: "edit",
      title: "强度工",
    });
    for (let attempt = 0; attempt < 20 && opened.isError; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      opened = await tool("ffpane_open_window", {
        cli: "claude",
        role: "worker",
        permission: "edit",
        title: "强度工",
      });
    }
    if (opened.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${opened.text}\n`);
      keepAlive();
      return;
    }
    const child = JSON.parse(opened.text);
    let seen = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const output = await tool("ffpane_read_output", { windowId: child.windowId });
      if (!output.isError && output.text.includes("FFPANE_CHILD_MARKER=1")) {
        seen = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    if (!seen) {
      process.stdout.write("FFPANE_MCP_ERROR=child-marker-timeout\n");
      keepAlive();
      return;
    }
    // 给测试留时间先把子窗口所在的标签页切走。
    await new Promise((resolve) =>
      setTimeout(resolve, Number(process.env.FFPANE_WB_EFFORT_DELAY_MS ?? "0")),
    );
    process.stdout.write("FFPANE_EFFORT_SENDING=1\n");
    let changed = await tool("ffpane_set_model_effort", {
      windowId: child.windowId,
      reasoningEffort: "high",
    });
    for (let attempt = 0; attempt < 10 && changed.isError; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 400));
      changed = await tool("ffpane_set_model_effort", {
        windowId: child.windowId,
        reasoningEffort: "high",
      });
    }
    process.stdout.write(`FFPANE_MCP_EFFORT=${changed.text}\n`);
    keepAlive();
    return;
  }
  if (script === "effort-worker") {
    process.stdout.write("FFPANE_CHILD_MARKER=1\n");
    fireStop(spec);
    keepAlive();
    return;
  }
  if (script === "team") {
    // 管理者限流、监管者等一次就不再等（掉线），之后执行汇报 done：汇报应记进管理者的待处理。
    if (me.parent === null || me.parent === undefined) {
      const open = async (args) => {
        let opened = await tool("ffpane_open_window", args);
        for (let attempt = 0; attempt < 20 && opened.isError; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          opened = await tool("ffpane_open_window", args);
        }
        return opened;
      };
      const sup = await open({
        cli: "claude",
        role: "supervisor",
        permission: "read-only",
        title: "监管",
      });
      process.stdout.write(`FFPANE_TEAM_SUP=${sup.text}\n`);
      const worker = await open({
        cli: "claude",
        role: "worker",
        permission: "edit",
        title: "执行",
      });
      process.stdout.write(`FFPANE_TEAM_WORKER=${worker.text}\n`);
      await new Promise((resolve) => setTimeout(resolve, 3000));
      // 把打进来的每一行原样报出来，测试据此看平台往管理者终端里打了什么。
      let typed = "";
      process.stdin.on("data", (chunk) => {
        // 去掉括号粘贴的起止标记（ESC[200~ / ESC[201~），不用正则免得带控制字符。
        typed += chunk.toString("utf8").split("\u001b[200~").join("").split("\u001b[201~").join("");
        // Mac、Linux 的伪终端默认把回车（\r）转成换行（\n）交给程序（真 CLI 会切成原始模式，这个假的没切）
        const parts = typed.split(/[\r\n]/);
        typed = parts.pop() ?? "";
        for (const part of parts) {
          if (part.trim() !== "") {
            process.stdout.write(`FFPANE_TEAM_TYPED=${part.trim()}\n`);
          }
        }
      });
      process.stdin.resume();
      fireStopFailure(spec, "rate_limit");
      process.stdout.write("FFPANE_TEAM_MANAGER_LIMITED=1\n");
      // 模拟用户过一会儿叫醒管理者：新的一轮开始，然后正常结束。
      await new Promise((resolve) => setTimeout(resolve, 50000));
      fireHook(spec, "UserPromptSubmit", JSON.stringify({ prompt: "继续" }));
      await new Promise((resolve) => setTimeout(resolve, 2000));
      fireStop(spec);
      process.stdout.write("FFPANE_TEAM_MANAGER_WOKE=1\n");
      keepAlive();
      return;
    }
    if (me.role === "supervisor") {
      const waited = await tool("ffpane_wait_events", { timeoutSec: 10 });
      process.stdout.write(`FFPANE_TEAM_SUP_WAITED=${waited.isError ? "error" : "ok"}\n`);
      // 不再等：模拟掉线。
      keepAlive();
      return;
    }
    process.stdout.write("FFPANE_CHILD_MARKER=1\n");
    await new Promise((resolve) => setTimeout(resolve, 20000));
    const report = await tool("ffpane_report", {
      status: "done",
      summary: "执行做完了",
      checks: [{ command: "e2e 假检查", result: "pass" }],
    });
    process.stdout.write(`FFPANE_TEAM_REPORT=${report.text}\n`);
    keepAlive();
    return;
  }
  if (script === "watch") {
    // 监管者挂接：管理者先开监管者再开执行；监管者在线等事件；执行等界面存过布局后再汇报。
    if (me.parent === null || me.parent === undefined) {
      const open = async (args) => {
        let opened = await tool("ffpane_open_window", args);
        for (let attempt = 0; attempt < 20 && opened.isError; attempt += 1) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          opened = await tool("ffpane_open_window", args);
        }
        return opened;
      };
      const sup = await open({
        cli: "claude",
        role: "supervisor",
        permission: "read-only",
        title: "监管",
      });
      process.stdout.write(`FFPANE_WATCH_SUP=${sup.text}\n`);
      const worker = await open({
        cli: "claude",
        role: "worker",
        permission: "edit",
        title: "执行",
      });
      process.stdout.write(`FFPANE_WATCH_WORKER=${worker.text}\n`);
      fireStop(spec);
      keepAlive();
      return;
    }
    if (me.role === "supervisor") {
      process.stdout.write("FFPANE_WATCH_ONLINE=1\n");
      for (let round = 0; round < 30; round += 1) {
        const waited = await tool("ffpane_wait_events", { timeoutSec: 10 });
        const outcome = JSON.parse(waited.text);
        if (outcome.events.length > 0 || typeof outcome.messages === "string") {
          process.stdout.write(
            `FFPANE_WATCH_GOT=${JSON.stringify({ events: outcome.events, messages: outcome.messages ?? "" }).slice(0, 300)}\n`,
          );
        }
      }
      keepAlive();
      return;
    }
    process.stdout.write("FFPANE_CHILD_MARKER=1\n");
    // 留时间给界面收下子窗口并把布局存回去，再汇报。
    await new Promise((resolve) => setTimeout(resolve, 5000));
    const report = await tool("ffpane_report", {
      status: "done",
      summary: "执行做完了",
      checks: [{ command: "e2e 假检查", result: "pass" }],
    });
    process.stdout.write(`FFPANE_WATCH_REPORT=${report.text}\n`);
    keepAlive();
    return;
  }
  if (me.parent !== null && me.parent !== undefined) {
    process.stdout.write("FFPANE_CHILD_MARKER=1\n");
    if (process.env.FFPANE_WB_SCRIPT === "close") {
      keepAlive();
      return;
    }
    if (process.env.FFPANE_WB_SCRIPT === "memory") {
      const found = await tool("ffpane_memory_search", { query: "窗台记忆口令" });
      const hit = !found.isError && found.text.includes("窗台记忆口令");
      process.stdout.write(`FFPANE_MCP_MEMORY_SEARCH=${hit ? "hit" : "miss"}\n`);
      if (!hit) {
        process.stdout.write(`FFPANE_MCP_MEMORY_SEARCH_TEXT=${found.text.slice(0, 300)}\n`);
      }
      const added = await tool("ffpane_memory_add", {
        category: "lesson",
        title: "子窗口不该写入",
        body: "不行",
      });
      process.stdout.write(`FFPANE_MCP_MEMORY_ADD=${added.isError ? "denied" : "allowed"}\n`);
      keepAlive();
      return;
    }
    if (process.env.FFPANE_WB_SCRIPT === "panel") {
      let briefPath;
      for (let attempt = 0; attempt < 30 && briefPath === undefined; attempt += 1) {
        const inbox = await tool("ffpane_read_inbox", { mode: "unread", limit: 20 });
        if (!inbox.isError) {
          try {
            const body = JSON.parse(inbox.text);
            for (const item of body.messages ?? []) {
              if (typeof item.briefPath === "string" && item.briefPath.length > 0) {
                briefPath = item.briefPath;
              }
            }
          } catch {
            briefPath = undefined;
          }
        }
        if (briefPath === undefined) {
          await new Promise((resolve) => setTimeout(resolve, 400));
        }
      }
      const report = await tool("ffpane_report", {
        status: "blocked",
        summary: "缺接口",
        ...(briefPath !== undefined ? { briefPath } : {}),
      });
      process.stdout.write(`FFPANE_MCP_CHILD_REPORT=${report.isError ? "error" : "ok"}\n`);
      keepAlive();
      return;
    }
    const report = await tool("ffpane_report", {
      status: "done",
      summary: "前端完成",
      checks: [{ command: "e2e 假检查", result: "pass" }],
    });
    const opened = await tool("ffpane_open_window", {
      cli: "claude",
      role: "worker",
      permission: "edit",
      title: "越权",
    });
    const sent = await tool("ffpane_send_message", {
      windowId: me.parent.windowId,
      text: "不该发给上级",
    });
    process.stdout.write(`FFPANE_MCP_WORKER_REPORT=${report.isError ? "error" : "ok"}\n`);
    process.stdout.write(`FFPANE_MCP_WORKER_OPEN=${opened.isError ? "denied" : "allowed"}\n`);
    process.stdout.write(`FFPANE_MCP_WORKER_SEND=${sent.isError ? "denied" : "allowed"}\n`);
    keepAlive();
    return;
  }

  if (process.env.FFPANE_WB_SCRIPT === "memory") {
    const role = await tool("ffpane_set_role", { windowId: me.windowId, role: "manager" });
    if (role.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${role.text}\n`);
      keepAlive();
      return;
    }
    const added = await tool("ffpane_memory_add", {
      category: "lesson",
      title: "窗台记忆口令",
      body: "管理者记下的项目教训\n第二行",
    });
    if (added.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${added.text}\n`);
      keepAlive();
      return;
    }
    const opened = await tool("ffpane_open_window", {
      cli: "claude",
      role: "worker",
      permission: "edit",
      title: "记忆子",
    });
    if (opened.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${opened.text}\n`);
      keepAlive();
      return;
    }
    const child = JSON.parse(opened.text);
    let seen = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const output = await tool("ffpane_read_output", {
        windowId: child.windowId,
        maxBytes: 32768,
      });
      if (
        !output.isError &&
        output.text.includes("FFPANE_MCP_MEMORY_SEARCH=hit") &&
        output.text.includes("FFPANE_MCP_MEMORY_ADD=denied")
      ) {
        seen = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    process.stdout.write(`FFPANE_MCP_MEMORY_PARENT=${seen ? "ok" : "timeout"}\n`);
    keepAlive();
    return;
  }

  if (process.env.FFPANE_WB_SCRIPT === "close") {
    const role = await tool("ffpane_set_role", { windowId: me.windowId, role: "manager" });
    if (role.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${role.text}\n`);
      keepAlive();
      return;
    }
    const opened = await tool("ffpane_open_window", {
      cli: "claude",
      role: "worker",
      permission: "yolo",
      title: "前端关",
    });
    if (opened.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${opened.text}\n`);
      keepAlive();
      return;
    }
    const child = JSON.parse(opened.text);
    let seen = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const output = await tool("ffpane_read_output", { windowId: child.windowId });
      if (!output.isError && output.text.includes("FFPANE_CHILD_MARKER=1")) {
        seen = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    process.stdout.write(`FFPANE_MCP_READ=${seen ? "yes" : "no"}\n`);
    const closed = await tool("ffpane_close_window", { windowId: child.windowId });
    process.stdout.write(`FFPANE_MCP_CLOSE=${closed.isError ? "error" : "ok"}\n`);
    const panel = await tool("ffpane_open_panel", { panel: "tasks" });
    process.stdout.write(`FFPANE_MCP_PANEL=${panel.isError ? "error" : "ok"}\n`);
    keepAlive();
    return;
  }

  if (process.env.FFPANE_WB_SCRIPT === "restart") {
    if (me.role === "manager") {
      let opened = await tool("ffpane_open_window", {
        cli: "claude",
        role: "worker",
        permission: "edit",
        title: "前端B",
      });
      for (let attempt = 0; attempt < 20 && opened.isError; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 400));
        opened = await tool("ffpane_open_window", {
          cli: "claude",
          role: "worker",
          permission: "edit",
          title: "前端B",
        });
      }
      process.stdout.write(`FFPANE_MCP_REOPEN=${opened.isError ? "error" : "ok"}\n`);
      keepAlive();
      return;
    }
    const role = await tool("ffpane_set_role", { windowId: me.windowId, role: "manager" });
    if (role.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${role.text}\n`);
      keepAlive();
      return;
    }
    const opened = await tool("ffpane_open_window", {
      cli: "claude",
      role: "worker",
      permission: "yolo",
      title: "前端A",
    });
    if (opened.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${opened.text}\n`);
      keepAlive();
      return;
    }
    const child = JSON.parse(opened.text);
    await tool("ffpane_send_message", { windowId: child.windowId, text: "开始吧" });
    process.stdout.write(`FFPANE_MCP_CHILD=${child.windowId}\n`);
    process.stdout.write("FFPANE_MCP_READY=1\n");
    keepAlive();
    return;
  }

  if (process.env.FFPANE_WB_SCRIPT === "panel") {
    const role = await tool("ffpane_set_role", { windowId: me.windowId, role: "manager" });
    if (role.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${role.text}\n`);
      keepAlive();
      return;
    }
    const brief = await tool("ffpane_write_brief", {
      name: "board.md",
      content: "# 接口清单\n\n做前端",
    });
    if (brief.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${brief.text}\n`);
      keepAlive();
      return;
    }
    const briefBody = JSON.parse(brief.text);
    const opened = await tool("ffpane_open_window", {
      cli: "claude",
      role: "worker",
      permission: "edit",
      title: "前端板",
      briefPath: briefBody.relativePath,
    });
    if (opened.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${opened.text}\n`);
      keepAlive();
      return;
    }
    const child = JSON.parse(opened.text);
    await tool("ffpane_send_message", {
      windowId: child.windowId,
      text: "开始吧",
      briefPath: briefBody.relativePath,
    });
    let seen = false;
    for (let attempt = 0; attempt < 40; attempt += 1) {
      const inbox = await tool("ffpane_read_inbox", { mode: "unread", limit: 20 });
      if (!inbox.isError && inbox.text.includes("缺接口")) {
        seen = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    process.stdout.write(`FFPANE_MCP_CHILD_BLOCKED=${seen ? "yes" : "no"}\n`);
    const tasks = await tool("ffpane_open_panel", { panel: "tasks" });
    process.stdout.write(`FFPANE_MCP_PANEL_TASKS=${tasks.isError ? "error" : "ok"}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20000));
    const plan = await tool("ffpane_open_panel", { panel: "plan" });
    process.stdout.write(`FFPANE_MCP_PANEL_PLAN=${plan.isError ? "error" : "ok"}\n`);
    await new Promise((resolve) => setTimeout(resolve, 20000));
    const runs = await tool("ffpane_open_panel", { panel: "runs" });
    process.stdout.write(`FFPANE_MCP_PANEL_RUNS=${runs.isError ? "error" : "ok"}\n`);
    keepAlive();
    return;
  }

  if (process.env.FFPANE_WB_SCRIPT === "panel-away") {
    const role = await tool("ffpane_set_role", { windowId: me.windowId, role: "manager" });
    if (role.isError) {
      process.stdout.write(`FFPANE_MCP_ERROR=${role.text}\n`);
      keepAlive();
      return;
    }
    process.stdout.write("FFPANE_MCP_HOLD=1\n");
    const trigger = process.env.FFPANE_WB_TRIGGER ?? "";
    let go = false;
    for (let attempt = 0; attempt < 80 && !go; attempt += 1) {
      try {
        go = readFileSync(trigger, "utf8").trim() === "go";
      } catch {
        go = false;
      }
      if (!go) {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
    if (!go) {
      process.stdout.write("FFPANE_MCP_ERROR=trigger timeout\n");
      keepAlive();
      return;
    }
    const tasks = await tool("ffpane_open_panel", { panel: "tasks" });
    process.stdout.write(`FFPANE_MCP_PANEL_TASKS=${tasks.isError ? "error" : "ok"}\n`);
    keepAlive();
    return;
  }

  const role = await tool("ffpane_set_role", { windowId: me.windowId, role: "manager" });
  if (role.isError) {
    process.stdout.write(`FFPANE_MCP_ERROR=${role.text}\n`);
    keepAlive();
    return;
  }
  const brief = await tool("ffpane_write_brief", { name: "task.md", content: "做前端" });
  if (brief.isError) {
    process.stdout.write(`FFPANE_MCP_ERROR=${brief.text}\n`);
    keepAlive();
    return;
  }
  const briefBody = JSON.parse(brief.text);
  const opened = await tool("ffpane_open_window", {
    cli: "claude",
    role: "worker",
    permission: "edit",
    title: "前端A",
    briefPath: briefBody.relativePath,
    message: "请完成任务",
  });
  if (opened.isError) {
    process.stdout.write(`FFPANE_MCP_ERROR=${opened.text}\n`);
    keepAlive();
    return;
  }
  const child = JSON.parse(opened.text);
  await tool("ffpane_send_message", { windowId: child.windowId, text: "开始吧" });

  let stdin = "";
  process.stdin.on("data", (chunk) => {
    stdin += chunk.toString("utf8");
  });
  process.stdin.resume();
  for (let i = 0; i < 40 && !stdin.includes("[新消息]"); i += 1) {
    fireStop(spec);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  if (!stdin.includes("[新消息]")) {
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
  const inbox = await tool("ffpane_read_inbox", { mode: "unread", limit: 20 });
  process.stdout.write(`FFPANE_MCP_CHILD=${child.windowId}\n`);
  process.stdout.write(`FFPANE_MCP_REMINDER=${stdin.includes("[新消息]") ? "yes" : "no"}\n`);
  process.stdout.write(`FFPANE_MCP_INBOX=${inbox.text}\n`);
  process.stdout.write("FFPANE_MCP_DONE=1\n");
  keepAlive();
}

main().catch((error) => {
  process.stdout.write(
    `FFPANE_MCP_ERROR=${error instanceof Error ? error.message : String(error)}\n`,
  );
  keepAlive();
});
