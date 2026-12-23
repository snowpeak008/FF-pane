/**
 * 工作台 MCP 工具声明（T10.7a / T10.7b / T10.10）。
 * 描述与参数与 Phase 10 §3.2.1 及角色说明书一致。
 * sidecar 只列出并转发这些工具，不做授权判断。
 */

import { WORKBENCH_ROLES, type WorkbenchRole } from "@ff-pane/shared";
import type { McpToolDefinition } from "./protocol";

export const WORKBENCH_MCP_SERVER_NAME = "ffpane-workbench";

export const WORKBENCH_MCP_TOOL_NAMES = [
  "ffpane_whoami",
  "ffpane_list_windows",
  "ffpane_set_role",
  "ffpane_write_brief",
  "ffpane_write_status",
  "ffpane_open_window",
  "ffpane_send_message",
  "ffpane_report",
  "ffpane_read_inbox",
  "ffpane_read_output",
  "ffpane_close_window",
  "ffpane_open_panel",
  "ffpane_open_canvas",
  "ffpane_delete_canvas_file",
  "ffpane_export_canvas_image",
  "ffpane_canvas_review",
  "ffpane_request_research",
  "ffpane_memory_search",
  "ffpane_memory_add",
  "ffpane_memory_propose",
  "ffpane_set_model_effort",
  "ffpane_set_permission",
  "ffpane_broadcast",
  "ffpane_lock",
  "ffpane_nudge",
  "ffpane_request_decision",
  "ffpane_wait_events",
  "ffpane_restart_window",
  "ffpane_tasks",
  "ffpane_knowledge",
  "ffpane_submit_review",
  "ffpane_resolve_review",
  "ffpane_remote_view",
  "ffpane_remote",
  "ffpane_run_outside",
] as const;

export type WorkbenchMcpToolName = (typeof WORKBENCH_MCP_TOOL_NAMES)[number];

const ROLE_ENUM = WORKBENCH_ROLES;
const PERMISSION_ENUM = ["read-only", "edit", "edit-exec", "yolo"] as const;
const REPORT_STATUS_ENUM = ["done", "blocked", "failed", "progress"] as const;
const PANEL_ENUM = ["plan", "tasks", "runs"] as const;
const MEMORY_CATEGORY_ENUM = ["decision", "rule", "lesson"] as const;

/**
 * 只读档也要能用的协作工具：只读写 .ffpane/ 里的协作文件（briefs、threads）或只读状态，
 * 不改项目代码，也不指挥别的窗口。Claude 只读档是 plan 模式，只放行 readOnlyHint 的工具
 * （实测 2.1.302：没有这个注解时 --allowedTools 也放不开）。
 * 开窗、发消息、关窗、改权限、生图这类会影响别的窗口或项目文件的工具不加。
 */
export const WORKBENCH_READ_ONLY_TOOL_NAMES: readonly WorkbenchMcpToolName[] = [
  "ffpane_whoami",
  "ffpane_list_windows",
  "ffpane_write_brief",
  "ffpane_write_status",
  "ffpane_report",
  "ffpane_read_inbox",
  "ffpane_read_output",
  "ffpane_open_panel",
  "ffpane_open_canvas",
  "ffpane_canvas_review",
  "ffpane_request_research",
  // 监管者是只读档，也要能开调研小窗（T11.1）；谁能开、开什么由平台代码判断。
  "ffpane_open_window",
  "ffpane_memory_search",
  // 远程工作区：只看文件、列目录、看会话记录，不改对方的东西。
  "ffpane_remote_view",
  "ffpane_lock",
  "ffpane_nudge",
  "ffpane_wait_events",
  // 任务账本：只读档能 list；改账本只有现任管理者，由平台代码判断。
  "ffpane_tasks",
  // 知识库：都能查；写只有任务里允许了的窗口，由平台代码判断。
  "ffpane_knowledge",
  // 计划评审：检查窗口只读档也能交评审；处理台账只有管理者，由平台代码判断。
  "ffpane_submit_review",
];

const TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: "ffpane_submit_review",
    description:
      "T11.4 计划评审：评审窗口把问题逐条交上来，平台记进 .ffpane/reviews/ 的台账。每条写 level（blocking 阻断 / important 重要 / detail 细节）、layer（goal 目标 / boundary 边界 / implementation 实现）、location（计划哪一节）、suggestion；阻断级必须附 evidence（读过的一行或实际跑出的输出），没有证据不收。每轮最多 5 条阻断加重要，实现层自动降为细节、不进讨论。第二轮只核对第一轮改好没有，不提新的非阻断问题。同一计划同一窗口最多两轮；已否决的编号不许重提。只有检查窗口和管理者能交。",
    inputSchema: {
      type: "object",
      properties: {
        planPath: { type: "string", description: "计划路径，必须在 .ffpane/briefs/ 内。" },
        findings: {
          type: "array",
          items: {
            type: "object",
            properties: {
              level: { type: "string", enum: ["blocking", "important", "detail"] },
              layer: { type: "string", enum: ["goal", "boundary", "implementation"] },
              location: { type: "string", description: "计划里哪一节。" },
              evidence: { type: "string", description: "阻断级必填：读过的一行或实际跑出的输出。" },
              suggestion: { type: "string" },
              refersTo: { type: "number", description: "第二轮引用第一轮哪一条的编号。" },
            },
            required: ["level", "layer", "location", "suggestion"],
            additionalProperties: false,
          },
        },
      },
      required: ["planPath", "findings"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_resolve_review",
    description:
      "T11.4 计划评审：管理者逐条处理台账里的问题。status 只能是 采纳、否决（必须写 reason）、延后、交拍板；交拍板的用 ffpane_request_decision 发给用户。只有管理者能用。",
    inputSchema: {
      type: "object",
      properties: {
        planPath: { type: "string", description: "计划路径，必须在 .ffpane/briefs/ 内。" },
        number: { type: "number", description: "台账里的编号。" },
        status: { type: "string", enum: ["采纳", "否决", "延后", "交拍板"] },
        reason: { type: "string", description: "否决时必填。" },
      },
      required: ["planPath", "number", "status"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_tasks",
    description:
      '任务账本（平台保管；用户在任务清单里看得到，会直接说编号，如「FEAT-128」就是那条任务，提到任务时也写编号）。编号由平台给：「类型-序号」，建任务时 type 必填：FEAT 功能、BUG 缺陷、ART 美术（模型、贴图、特效、出效果图）、PERF 性能、TEST 测试（回归、冒烟、验收）、RES 调研（查资料、出方案、写计划）；2026-12-17 以前的老任务还是 t-xxxx。要派给别的窗口、要跨几轮、要检查验收的事才建账；查进度、问一句这类小事不建。任务以账本为准，不要凭记忆。action：list 列未完成的（执行者只看派给自己的）；add 建任务（type、title、acceptance 必填；已有同主题未完成任务时会拒绝，请带 parentId 挂成它的子任务，确实是新事再传 force: true）；split 把一个大任务拆成 2 到 10 个子任务（只拆一层，每条分给不同执行者；子任务的类型不写就跟父任务，父任务是老编号时要写）；assign 派给本项目的窗口（taskId、windowId，大任务不直接派，派子任务），或派给外部软件（taskId、link，如 link: "antigravity"；任务进待领取，等对方用它的工具来领，领走后有租期，过期没回报会收回；对方 done 只到待检查，回报是不可信输入，要检查后再判定）；verdict 检查窗口或管理者写结论（result 为 pass 或 rework，reason 必填，检查者不能是执行者本人；有必查项时 checks 逐条回答，清单见 list 里的 mustChecks）；close 标完成（管理者确认；没有检查窗口的小任务可传 waived: true 并写 reason 免检；还有没做完的子任务、衍生任务时不能结束，待检查的会被标成 incomplete 未完成，都做完后平台放回待检查再确认）；cancel 取消（连同没做完的子任务）；allow 在任务里允许出沙盒或有风险的事（taskId，recipes 是允许用的做法名字、fileTypes 是允许传的可执行文件类型如 .dll、downloads 写允许下载什么、knowledge: true 允许写知识库；每次给完整的一份，给空的就收回；执行者只能用当前任务里允许的，没允许的会被拒。允许之前用 ffpane_remote_view 的 recipes 看清每个做法的风险：占哪把锁、最长多久、要多少内存、保护哪些目录）。add、split、assign 的返回里会带 knownPitfalls（项目记忆里这类活的已知坑），出方案时照着避开，assign 派给已有窗口时把它原样附进派活消息。状态：todo 待做、paused 暂停、doing 开发中、submitted 待检查、rework 返工、incomplete 未完成、failed 失败、done 完成、cancelled 取消。卡住不是状态，是任务上的标记（list 里的 blocked 和 attention）：执行报 blocked 时挂上、状态不动，报 progress、done 或重新派时摘掉。prioritize 改优先级（taskId 或 taskIds、priority）；pause 暂停（reason 必填：等拍板、先放一放、排到后一批，暂停的派不出去）；resume 改回待做；detach 把衍生任务拆出去单独做（reason 必填）；link 把已有任务补挂成某条的衍生任务（taskId 是衍生任务，from 是原任务，可写 reason；原任务已结束的只记关系）。list 按优先级排，暂停的默认只报个数，开发中却没人在做或 48 小时没动的带 attention。改账本只有现任管理者能做。',
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "list",
            "add",
            "split",
            "assign",
            "verdict",
            "close",
            "cancel",
            "allow",
            "prioritize",
            "pause",
            "resume",
            "detach",
            "link",
          ],
          description: "要做什么。",
        },
        taskId: {
          type: "string",
          description:
            "任务编号，如 FEAT-128（assign、verdict、close、cancel、prioritize、pause、resume、detach 用）。",
        },
        taskIds: {
          type: "array",
          items: { type: "string" },
          description: "可选。一次改几条的优先级（prioritize，最多 20 条）。",
        },
        priority: {
          type: "string",
          enum: ["urgent", "high", "medium", "low"],
          description:
            "优先级：urgent 立即、high 高、medium 中（缺省）、low 低（add、split、prioritize）。子任务、衍生任务不写就跟上一级。",
        },
        from: {
          type: "string",
          description:
            "衍生任务从哪条来（add；link 补挂已有任务时也用它）。检查、复检、执行中发现的后续活必须写：原任务还有没做完的衍生任务就不能结束。",
        },
        includePaused: {
          type: "boolean",
          description: "list 时也列出暂停的（缺省只报个数）。",
        },
        type: {
          type: "string",
          enum: ["FEAT", "BUG", "ART", "PERF", "TEST", "RES"],
          description: "任务类型（add 必填；split 时给子任务统一指定）。",
        },
        parentId: { type: "string", description: "父任务 id（add 挂子任务、split 用）。" },
        title: { type: "string", description: "任务标题（add）。" },
        detail: { type: "string", description: "任务内容（add）。" },
        acceptance: { type: "string", description: "验收标准，一两句（add）。" },
        after: {
          type: "string",
          description: "可选。前一条任务的 id，它没做完就不能派这一条（add）。",
        },
        source: { type: "string", description: "可选。来源，例如「用户临时提」（add）。" },
        force: { type: "boolean", description: "可选。确认和已有任务不重合时传 true（add）。" },
        subtasks: {
          type: "array",
          description: "子任务，2 到 10 条（split）。after 填「第几条之后」，从 1 数。",
          items: {
            type: "object",
            properties: {
              type: { type: "string", enum: ["FEAT", "BUG", "ART", "PERF", "TEST", "RES"] },
              title: { type: "string" },
              detail: { type: "string" },
              acceptance: { type: "string" },
              priority: { type: "string", enum: ["urgent", "high", "medium", "low"] },
              after: { type: "number" },
            },
            required: ["title", "acceptance"],
          },
        },
        windowId: { type: "string", description: "要派的窗口 id（assign）。" },
        link: {
          type: "string",
          enum: ["antigravity"],
          description: "派给外部软件（assign，不填 windowId 时）。",
        },
        brief: { type: "string", description: "可选。派活说明的路径（assign）。" },
        result: { type: "string", enum: ["pass", "rework"], description: "结论（verdict）。" },
        reason: {
          type: "string",
          description:
            "理由（verdict、cancel、免检的 close 必填；pause 写暂停原因、detach 写为什么分开做，也必填；prioritize 可选）。",
        },
        violated: {
          type: "array",
          items: { type: "string" },
          description:
            "可选（verdict）。这次的活违反了哪几条项目记忆（mem-…），不在必查清单里的也写。平台记违反次数；当时没递给这类任务的，自动把这类任务补进它的时机。",
        },
        checks: {
          type: "array",
          description:
            "验收时的必查项回答（verdict）。这类任务有必查项时必须逐条写：list 里待检查任务的 mustChecks 就是清单。有一条没过就只能判 rework；没过的会记进记忆的违反次数。",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "记忆编号（mem-…）。" },
              pass: { type: "boolean", description: "这一条做到了没有。" },
              note: { type: "string", description: "可选，一句话说明。" },
            },
            required: ["id", "pass"],
            additionalProperties: false,
          },
        },
        waived: { type: "boolean", description: "免检（close），必须同时写 reason。" },
        recipes: {
          type: "array",
          items: { type: "string" },
          description: "allow：允许用的做法（B 的主人登记的名字）。",
        },
        fileTypes: {
          type: "array",
          items: { type: "string" },
          description: "allow：允许传的可执行文件类型（扩展名，如 .dll）。",
        },
        downloads: { type: "string", description: "allow：允许下载什么（说明）。" },
        knowledge: {
          type: "boolean",
          description: "allow：允许这条任务的执行者写知识库（整理知识库的任务用）。",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_knowledge",
    description:
      "知识库：项目里值得留下的经验（设计、需求、技术选型、开发踩坑、流程、美术、音频、测试、工具），带结论、原因、出处和取代关系；也有用户自己导入的资料。出方案、做检查、动手前可能有现成经验时先 search。action：search 查（query 必填，可带 category；结果的 confidence 是 strong 才算查到，weak、none 就是知识库里没有可靠答案，去翻原文或代码，别编）；read 按 entryId 读全文；list 列本项目和通用的整理条目（可带 category），整理前用它看已有哪些。已被取代的条目排在后面，标了 superseded，别再照它做。add、update、retire 只在当前任务允许了写知识库时能用，怎么写看「知识库整理」手册。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["search", "read", "list", "add", "update", "retire"],
          description: "要做什么。",
        },
        query: { type: "string", description: "要查什么（search）。" },
        limit: { type: "number", description: "可选，最多几条，默认 6，最多 10（search）。" },
        category: {
          type: "string",
          enum: ["设计", "需求", "技术选型", "开发踩坑", "流程", "美术", "音频", "测试", "工具"],
          description: "类别（search、list 可选；add、update 必填）。",
        },
        entryId: { type: "string", description: "条目 id，如 ke-…（read、update、retire）。" },
        title: { type: "string", description: "一句话说清是什么（add、update）。" },
        scope: {
          type: "string",
          enum: ["project", "general"],
          description: "project 只对本项目有用，general 别的项目也能用（add、update）。",
        },
        conclusion: { type: "string", description: "结论：现在该怎么做（add、update 必填）。" },
        background: { type: "string", description: "背景与经过。" },
        why: { type: "string", description: "为什么：比较过什么、效果、用户怎么评价。" },
        applies: { type: "string", description: "适用范围，什么情况下不适用。" },
        sources: {
          type: "string",
          description: "出处：任务编号、文档或 brief 路径、日期（add、update 必填）。",
        },
        supersedes: {
          type: "array",
          items: { type: "string" },
          description: "这条取代了哪几条（entryId）。旧的会自动标成已被取代。",
        },
        related: { type: "array", items: { type: "string" }, description: "相关条目（entryId）。" },
        supersededBy: { type: "string", description: "被哪条取代（retire 可选）。" },
        reason: { type: "string", description: "为什么不再这样做（retire 必填）。" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_restart_window",
    description:
      "重启你名下的窗口（比如软件重启后它停着没起来、改模型没能生效、窗口卡住）。只有管理者能用；能重启你开的窗口和它们再开的窗口，权限不高于你就行（你是全放开，全放开的执行也能重启）；别的管理者窗口、权限比你高的窗口要用户自己续接。在等用户批准时不重启。能续接就续接原对话并带上窗口上记的模型和思考强度，停着的窗口按记下的对话编号续接；认不出对话编号时不重启，要你确认不要原对话再传 fresh: true。fresh 为 true 就开一段新对话（原对话不续）。返回实际的模型和思考强度。",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string", description: "要重启的窗口 id。" },
        fresh: {
          type: "boolean",
          description: "true = 不续接，开新对话。缺省 false：能续接就续接。",
        },
        message: {
          type: "string",
          description:
            "重启好后发给它的消息（和 ffpane_send_message 一样记进对话、进它的收件箱）。要它接着干活就写在这里，不用重启完再单独发。",
        },
      },
      required: ["windowId"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_wait_events",
    description:
      "在线监管：挂着等跟你有关的事件，有事件立刻返回，没有就到点返回。事件包括平台状态提醒（限流、卡住、空闲没汇报、等批准、退出）、锁轮到你、投递失败，以及新消息（正文附在 messages 里，已标记已读）。处理完就再调用一次接着等，这样你会一直在线，回合不结束。返回 stop 为 true 表示用户叫停了，处理完手头的事就结束本轮，不要再调用。给监管者用：管理者名下有在线的监管者时，管理者调用会立刻返回 stop，由监管者盯着。",
    inputSchema: {
      type: "object",
      properties: {
        timeoutSec: {
          type: "number",
          description: "最多等多少秒，缺省 240，范围 10 到 540。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_nudge",
    description:
      "叫醒被打断或卡住的窗口，让它从停下的地方接着做。网络或服务端的临时故障平台会自己让它接着做，不用叫；因限流这一类暂停的窗口在等用户的指令，监管者不能叫醒。只能叫醒自己的后代，或挂在你名下的窗口（监管者用）。只打一句平台固定的「继续」，不带你的任何文字，所以不能用来下命令。对方正忙就排队，空闲后送达；状态未知（比如刚重启）也会直接按回车。当场打进去的会核对有没有真的提交，没提交补一次回车，还不行就返回 not-submitted。",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string", description: "要叫醒的窗口 id。" },
      },
      required: ["windowId"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_request_decision",
    description:
      "请用户拍板，相当于把计划交给用户审：先用 ffpane_write_brief 把要处理的事写成计划（背景、要决定什么、每个选项意味着什么、你的建议），再调用本工具，question 写这一件要决定的事，options 给 2 到 4 个选项，briefPath 填计划路径。界面会直接显示计划和选项，用户点选或写下决定，结果作为一条消息发回给你。只有管理者，或用户自己开的顶层窗口能用。可以自己查清的事不要问。",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "要拍板的事，一句话，最多 500 字。" },
        options: {
          type: "array",
          items: { type: "string" },
          minItems: 2,
          maxItems: 4,
          description: "2 到 4 个互不相同的选项，每个最多 120 字。写清每个选项意味着什么。",
        },
        briefPath: {
          type: "string",
          description: "必填。计划在 .ffpane/briefs/ 里的路径，界面会直接显示。",
        },
      },
      required: ["question", "options", "briefPath"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_whoami",
    description:
      "返回本窗口的 id、标题、角色、权限、上级（id 与标题）、项目名与项目根目录。任何窗口都可调用。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ffpane_list_windows",
    description:
      "列出本窗口可见的窗口：自己、自己的后代、以及上级链。不含兄弟和无关窗口。每项含角色、权限、是否在运行、最近一次汇报状态，以及现在用的模型和思考强度（modelSource 说明是读自屏幕、启动参数还是 CLI 用户配置；pendingModelEffort 是已记下还没生效的设置）。",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "ffpane_set_role",
    description:
      "设定某个窗口的角色（manager 管理者 / planner 规划 / worker 执行 / reviewer 检查 / supervisor 监管者 / none 普通）。把自己设为管理者仅限用户开启的顶层窗口；也可以设定自己后代的角色。其余情况会被拒绝。",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string", description: "目标窗口 id。把自己设为管理者时填自己的 id。" },
        role: { type: "string", enum: [...ROLE_ENUM], description: "新角色。" },
      },
      required: ["windowId", "role"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_write_brief",
    description:
      "在本窗口所属项目的 .ffpane/briefs/ 下写一份任务说明 Markdown，返回项目内相对路径和绝对路径。任何角色、任何权限（含只读）都可以调用，因为写入被限定在 briefs 目录。不要传绝对路径或 .. 。mode 缺省 new：重名自动加序号。同一件事反复更新时用 overwrite 覆盖同名文件，或 append 追加到末尾，免得出现 -2、-3 多个版本。正文上限 256KB；更长的内容请拆分。",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "文件名，例如 plan.md。只能是 briefs 目录内的文件名。",
        },
        content: { type: "string", description: "Markdown 正文。" },
        mode: {
          type: "string",
          enum: ["new", "overwrite", "append"],
          description: "new 重名加序号（缺省）；overwrite 覆盖同名；append 追加到同名末尾。",
        },
      },
      required: ["name", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_write_status",
    description:
      "覆盖写入本窗口所属项目 .ffpane/briefs/ 下的一份近况。同名直接盖掉，不追加，也不另起序号。任何角色、任何权限都可以调用。不要传绝对路径或 .. 。近况最多 2000 字（换新对话前写的交接页 4000 字），只写目标、定了的事、在等谁、下一步；过程和清单用 ffpane_write_brief。",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "文件名，例如 status.md。只能是 briefs 目录内的文件名。",
        },
        content: {
          type: "string",
          description: "近况正文。监管者只写四行，每次覆盖；四行不合格时不写入，返回错误和模板。",
        },
      },
      required: ["name", "content"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_open_window",
    description:
      "开一个子窗口并派活。管理者可调用，且该管理者身份必须是本进程里通过 ffpane_set_role 或界面确认过的（仅从布局里读到的管理者不够）。监管者只能开调研小窗：role researcher、permission read-only，同时最多 2 个。权限不得超过你自己的有效权限，超出会被封顶并在结果里说明。子窗口工作目录是项目根。briefPath 必须位于该项目 .ffpane/briefs/ 内。",
    inputSchema: {
      type: "object",
      properties: {
        cli: {
          type: "string",
          enum: ["claude", "codex", "grok", "deepseek", "cursor", "agy"],
          description:
            "子窗口使用的 CLI。deepseek 启动本机 Claude，模型是 DeepSeek。cursor 启动本机 Cursor CLI（用户的 Cursor 账号）。agy 启动本机 Antigravity CLI（用户的 Google 账号登录，跑 Gemini 等模型；旧的 Gemini CLI 已停用，不要再写成 gemini）。agy 窗口只能用 FF-pane 自己的 ffpane_* 工具（用户在设置里添加过 agy 插件才有）；配在 agy 里的其他 MCP 服务器（比如 Tripo）它的 AI 用不了，要用别的 MCP 的活派给 claude、codex 或 deepseek。",
        },
        profileId: {
          type: "string",
          description: "已忽略。子窗口按调用者所在项目的配置选路；这一路没配会失败。",
        },
        role: { type: "string", enum: [...ROLE_ENUM], description: "子窗口角色。" },
        permission: {
          type: "string",
          enum: [...PERMISSION_ENUM],
          description: "子窗口权限，不得超过调用者。",
        },
        title: { type: "string", description: "子窗口标题。" },
        briefPath: {
          type: "string",
          description: "任务说明的项目内相对路径或绝对路径，必须在 .ffpane/briefs/ 内。",
        },
        message: { type: "string", description: "附加给子窗口的第一句话。整段初始指令上限 32KB。" },
        supervisorWindowId: {
          type: "string",
          description:
            "可选。挂上观察这个窗口的监管者（你开的、角色为监管者）。监管者能读它的终端、收它汇报的抄送，不能下命令。挂了以后，它 done 和 progress 的汇报不叫醒你，blocked 和 failed 照常叫醒。",
        },
        researchFor: {
          type: "string",
          description:
            "可选，只配 role researcher。这个调研是替哪个窗口查的（调研请求里写着）。调研小窗报 done 时，结论也交给这个窗口。",
        },
        model: {
          type: "string",
          description:
            "可选。子窗口的模型，用启动参数传给 CLI（Claude 的 --model、Codex 的 -m），也记在窗口上，以后重启照用。不填就是 CLI 读用户自己的配置。",
        },
        reasoningEffort: {
          type: "string",
          description:
            "可选。子窗口的思考强度：none、minimal、low、medium、high、xhigh、max。用启动参数传（Claude 的 --effort、Codex 的 -c model_reasoning_effort），不改用户的全局配置。",
        },
        taskId: {
          type: "string",
          description:
            "可选。派的是任务账本里哪一条（taskId）。带上就把那条标成执行中、记下负责窗口和 briefPath。",
        },
      },
      required: ["cli", "role", "permission", "title"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_send_message",
    description:
      "给自己的后代窗口发消息或指令。不能发给自己、上级或兄弟。正文上限 8KB，更长请改用 ffpane_write_brief，消息里只放路径。",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string", description: "后代窗口 id。" },
        text: { type: "string", description: "消息正文。" },
        briefPath: { type: "string", description: "可选，项目 .ffpane/briefs/ 内的说明路径。" },
        detailPath: {
          type: "string",
          description:
            "可选。监管者交给管理者时，详细记录的路径，必须在 .ffpane/briefs/ 内。不要把正文放进来。",
        },
        taskId: {
          type: "string",
          description:
            "可选，只有现任管理者能用。派给已有窗口的是账本里哪一条：带上就标成开发中、记下负责窗口，这类活的已知坑附在消息后面。",
        },
      },
      required: ["windowId"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_report",
    description:
      "向上级链汇报。windowId 缺省时汇报给直接上级。status 只能是 done、blocked、failed、progress。summary 上限 8KB，更长请改用 ffpane_write_brief。files 是项目内相对路径，不能越出项目根。监管者汇报给管理者时，summary 只能是近况四行，briefPath 是近况路径；四行不合格会返回错误，说明哪一行不对并附模板，不写入收件箱，也不叫醒管理者。detailPath 只能是详细记录的路径。报 done 时必须带 checks（每条一个命令和结果），确实没有可跑的检查时改用 noChecksReason 说明原因。",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string", description: "上级窗口 id。缺省为直接上级。" },
        status: { type: "string", enum: [...REPORT_STATUS_ENUM], description: "汇报状态。" },
        summary: { type: "string", description: "摘要。" },
        files: {
          type: "array",
          items: { type: "string" },
          description: "相关文件的项目内相对路径。",
        },
        briefPath: { type: "string", description: "可选，项目 .ffpane/briefs/ 内的说明路径。" },
        detailPath: {
          type: "string",
          description:
            "可选。监管者交给管理者时，详细记录的路径，必须在 .ffpane/briefs/ 内。不要把正文放进来。",
        },
        closeAfter: {
          type: "boolean",
          description:
            "可选。只用于 done：汇报送出后几秒，由上级关闭本窗口。说明里要求做完自关时才用。管理者不能用。",
        },
        taskId: {
          type: "string",
          description:
            "这次汇报对应任务账本里哪一条。带上就按状态自动记账：progress 记执行情况，blocked 挂卡住标记（状态不动），done 标待检查，failed 标失败。名下有任务时，done、blocked、failed 必须带，不带会被退回。",
        },
        checks: {
          type: "array",
          description:
            "T11.4。报 done 时必填：每条一个命令和结果。管理者和监管者看汇报时一眼就能看到跑了什么、结果如何。",
          items: {
            type: "object",
            properties: {
              command: { type: "string", description: "跑的命令，或检查项一句话。" },
              result: {
                type: "string",
                enum: ["pass", "fail", "not_run"],
                description: "pass 通过、fail 不通过、not_run 没跑。",
              },
              note: { type: "string", description: "可选，一行说明。" },
            },
            required: ["command", "result"],
            additionalProperties: false,
          },
        },
        noChecksReason: {
          type: "string",
          description: "T11.4。确实没有可跑的检查时，用一句话说明为什么没有，替代 checks。",
        },
      },
      required: ["status", "summary"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_read_inbox",
    description:
      "读取本窗口自己的收件箱。不能读别人的。mode=unread 只返回未读，mode=all 返回最近若干条。读取即标记已读。",
    inputSchema: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: ["unread", "all"],
          description: "unread 或 all，缺省 unread。",
        },
        limit: { type: "number", description: "最多返回条数，缺省 20，最大 50。" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_read_output",
    description:
      "读取后代窗口最近的终端输出。仅后代。缺省 mode=screen：按终端重放后返回屏幕上最后若干行文字，加载动画只留最后一帧，缺省 60 行，最多 300 行。mode=raw 返回原始回放尾部（已去掉 ANSI 和控制序列），默认 8KB，可用 maxBytes 调整，上限 32KB。窗口未运行时返回状态说明，而不是终端正文。",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string", description: "后代窗口 id。" },
        mode: {
          type: "string",
          enum: ["screen", "raw"],
          description: "screen 渲染后的屏幕文字（缺省）；raw 原始回放尾部。",
        },
        lines: { type: "number", description: "screen 模式返回的行数，缺省 60，最大 300。" },
        maxBytes: {
          type: "number",
          description: "raw 模式读取尾部的字节数，缺省 8192，最大 32768。",
        },
      },
      required: ["windowId"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_run_outside",
    description:
      "以用户本人的账户在沙盒外跑一个用户登记过的程序（项目卡片「沙盒外能跑的程序」）。只给可改可跑、全放开档。只在沙盒里做不成时用（比如要用用户账户下装的音源）。不经 shell：command 写登记的那一项原样，参数放 args；cwd 必须在项目或项目外可写目录里，缺省项目根。最多等 waitSeconds（缺省也是上限 600 秒）；还没跑完返回 status running 和 jobId，之后只带 jobId 调用接着等。返回退出码和输出的最后一段。",
    inputSchema: {
      type: "object",
      properties: {
        command: { type: "string", description: "登记的程序，原样写。" },
        args: {
          type: "array",
          items: { type: "string" },
          description: "参数，一项一个，不用加引号。",
        },
        cwd: { type: "string", description: "工作目录（绝对路径，或相对项目根）。缺省项目根。" },
        jobId: { type: "string", description: "接着等一个还在跑的任务。带了它就不用 command。" },
        waitSeconds: { type: "number", description: "这次最多等多少秒，缺省 600，最大 600。" },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_close_window",
    description:
      "关闭后代窗口。仅后代。会结束该窗口的终端、吊销它的身份令牌，并把它从布局里移除。它的子窗口保留，并标记为父级已关闭，权限仍按开启时的上限封顶。不能用来关闭自己、上级或兄弟。",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string", description: "要关闭的后代窗口 id。" },
      },
      required: ["windowId"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_open_panel",
    description:
      "在工作台打开隐藏抽屉的计划、任务看板或运行记录页签。任何窗口都可以调用。参数为 plan、tasks 或 runs。不在工作台时会先切到本窗口的项目。并提示是由哪个窗口打开的。调用过于频繁会被拒绝。",
    inputSchema: {
      type: "object",
      properties: {
        panel: {
          type: "string",
          enum: [...PANEL_ENUM],
          description: "plan、tasks 或 runs。",
        },
      },
      required: ["panel"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_open_canvas",
    description:
      "把指定图片放进本项目的画板（已在画板上的不会重复放），并取回这张图的修改要求。不会在用户界面上弹出画板，用户自己打开时会看到新图。图片路径必须在 .ffpane/canvas/ 内。要看图、改图前先调用。返回 rowId（这张图在画板上的那一行）。用技能改完图后，把新图（先存到 .ffpane/canvas/）连同原图的 rowId、asNewVersion: true 再调一次，新图就挂到原图那一行当新版本，不另开一行。用户对不满意的生图打过标签后，返回值里的 revision 就是修改要求：marks 里是编号、位置、颜色和用户写的字，markedImage 是带这些绘制的预览图。同名文件在 .ffpane/canvas/revisions/。改图时要读这些文字，也要看 markedImage；按 image 指向的原图来画，不要把气泡和字画进新图。任何窗口都可调用。过于频繁会被拒绝。",
    inputSchema: {
      type: "object",
      properties: {
        imagePath: {
          type: "string",
          description: "项目内相对路径，例如 .ffpane/canvas/sketch.png。",
        },
        rowId: {
          type: "string",
          description: "可选。指定行 id，配合 asNewVersion 横向追加版本。",
        },
        asNewVersion: {
          type: "boolean",
          description: "为 true 时在 rowId 对应行追加新版本。",
        },
      },
      required: ["imagePath"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_request_research",
    description:
      "要查代码、核对资料时用（没有子 agent）。执行、检查、规划可用。请求发给你在线的监管者，没有就发给管理者；他们会开一个只读的调研小窗，结论写成 brief、附证据，交回给你，同时抄送他们。发完不用干等，接着做别的或结束本轮，结论来了会叫醒你。一次只问一个问题。",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string", description: "要查清的一个问题。" },
        scope: { type: "string", description: "可选。要看的范围：目录、文件或命令。" },
        answer: { type: "string", description: "可选。想要的答案形式，比如「列出调用处」。" },
      },
      required: ["question"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_canvas_review",
    description:
      "检查画板上一张待检查的图，记下通过或不通过和理由。只有检查、监管者、管理者能用；放这张图进画板的窗口不能检查自己的图；只能检查还没人查过的图。通过的不再算用户的待检查；不通过的理由会显示在画板上，仍等用户看。先打开图看清楚（读图片文件），再按要求判断，理由写看到了什么。",
    inputSchema: {
      type: "object",
      properties: {
        imagePath: {
          type: "string",
          description: "画板上的图，路径必须在 .ffpane/canvas/ 内。",
        },
        pass: { type: "boolean", description: "true 通过，false 不通过。" },
        reason: {
          type: "string",
          description: "看到了什么、为什么这样判（用户会在画板上看到）。",
        },
      },
      required: ["imagePath", "pass", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_delete_canvas_file",
    description:
      "申请删掉画板上的一张图。画板是项目图库：用户标过「不要」的图会移到画板回收站；没标的不会删，只在图上挂一条申请，等用户确认。图不会从磁盘直接删掉。要把图放进项目目录请用 ffpane_export_canvas_image，不要「复制再删」。",
    inputSchema: {
      type: "object",
      properties: {
        imagePath: {
          type: "string",
          description: "要删的图片，路径必须在 .ffpane/canvas/ 内。",
        },
        reason: {
          type: "string",
          description: "为什么要删（用户会在画板上看到）。",
        },
      },
      required: ["imagePath", "reason"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_export_canvas_image",
    description:
      "把画板上的一张图复制到项目里的指定位置（比如美术目录），原图留在画板，画板上会记下导出到哪里。targetPath 是项目里的相对路径，不能出项目、不能放进 .ffpane，扩展名要和原图一致。目标已有文件时要传 overwrite: true 才覆盖。",
    inputSchema: {
      type: "object",
      properties: {
        imagePath: {
          type: "string",
          description: "画板上的图，路径必须在 .ffpane/canvas/ 内。",
        },
        targetPath: {
          type: "string",
          description: "项目里的相对路径，例如 art/concept/00_aerial.png。",
        },
        overwrite: {
          type: "boolean",
          description: "目标已有文件时是否覆盖。缺省 false。",
        },
      },
      required: ["imagePath", "targetPath"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_memory_search",
    description:
      "检索本窗口所属项目的记忆（已生效的和待审核候选）。任何窗口都可以调用。只会查你自己的项目，参数里的项目路径会被忽略。一次最多 20 条，标题加正文合计不超过 16KB。可能依赖以前的决定、规则或教训时先查。多个关键词用空格隔开，按词分别匹配，命中词多的排前面。",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "要查的关键词，多个用空格隔开（如：音效 外放 测试）。不能为空，最多 200 字。",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_memory_propose",
    description:
      "给已有的项目记忆提议「什么时候用」（时机和强度），一次最多 80 条。不直接改记忆：用户在记忆页看到每条现在和提议的两句话，点采用才生效；同一条再提会覆盖上一次的提议。用来整理没设时机或时机不对的老记忆。每条写 id（mem-…）和 types、moments、level（写法同 ffpane_memory_add），可写 reason。有一条编号不存在或写法不对，整次退回并说明是哪条。权限同 ffpane_memory_add。",
    inputSchema: {
      type: "object",
      properties: {
        proposals: {
          type: "array",
          description: "提议，1 到 80 条。",
          items: {
            type: "object",
            properties: {
              id: { type: "string", description: "记忆编号（mem-…）。" },
              types: {
                type: "array",
                items: { type: "string", enum: ["FEAT", "BUG", "ART", "PERF", "TEST", "RES"] },
              },
              moments: { type: "array", items: { type: "string" } },
              level: { type: "string", enum: ["remind", "must"] },
              reason: { type: "string", description: "可选，一句话为什么这样定。" },
            },
            required: ["id"],
            additionalProperties: false,
          },
        },
      },
      required: ["proposals"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_memory_add",
    description:
      "新增一条本项目记忆候选（decision 决策 / rule 规则 / lesson 教训）。写入后出现在记忆页，带来源窗口，用户可以删除；用户通过后生效。适用时机（types、moments、level）可以不写，平台按来历拟（taskId 是哪类任务、讲的是做还是查、提到哪个沙盒外程序），用户在记忆页确认。用户说「把 XX 的做法固定下来」时：照这次实际的过程把步骤和要点写进 playbook（做法全文），正文写什么时候按它做、为什么，带上 taskId（这次是哪条任务），一次交上来；到了时机平台把做法全文一起递给干活的窗口。只有已授权的管理者，或用户自己打开且没有被冷启动清洗锁住的窗口可以调用。其它窗口请用 ffpane_report 请上级添加，不要反复尝试。标题最多 120 字，正文最多 2000 字。同一窗口至少间隔 10 秒。",
    inputSchema: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: [...MEMORY_CATEGORY_ENUM],
          description: "decision、rule 或 lesson。",
        },
        title: { type: "string", description: "一句话标题。" },
        body: { type: "string", description: "正文。换行会保留。" },
        taskId: {
          type: "string",
          description: "可选。这条经验是在哪条任务里学到的（如 TEST-8）；时机没写时按它的类型拟。",
        },
        playbook: {
          type: "object",
          description:
            "可选。挂一份做法文档：name 是名字，content 是全文（最多 32KB，步骤和要点）。存在 .ffpane/playbooks/，到时机连全文一起递出去。",
          properties: {
            name: { type: "string" },
            content: { type: "string" },
          },
          required: ["name", "content"],
          additionalProperties: false,
        },
        types: {
          type: "array",
          items: { type: "string", enum: ["FEAT", "BUG", "ART", "PERF", "TEST", "RES"] },
          description: "可选。适用哪类任务；不写 = 所有类型。",
        },
        moments: {
          type: "array",
          items: { type: "string" },
          description:
            "可选。什么时候自动递出去：plan 建任务出方案、assign 派活、verdict 验收、tool:<登记的沙盒外程序名>（如 tool:blender）。",
        },
        level: {
          type: "string",
          enum: ["remind", "must"],
          description:
            "可选。remind 提醒（缺省）；must 必查：验收时要逐条回答，moments 里要有 verdict。",
        },
      },
      required: ["category", "title", "body"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_set_model_effort",
    description:
      "改某个窗口的模型或思考强度。只填要改的那一项，另一项保持原样。改完记在那个窗口上，由平台自己让它生效，不用窗口在当前标签页：还没聊过天就直接冷重启；聊过、能续接就带新参数续接；Codex 续接不了就在窗口里用 /model 只改本会话（不写用户的 config.toml）。窗口正忙就排队，空闲后自动做，生效后给你发一条「[模型]」提醒；同一窗口新的请求会覆盖还没生效的旧请求。返回的 status 是 已生效 / 仅记录 / 排队中 / 等用户确认，已生效时带上实际的模型和思考强度。你名下、权限不高于你的窗口直接重启，不等用户；改你自己（管理者窗口）、或权限比你高的窗口，重启前要等用户确认。都做不到时只记下，下次启动生效；你名下的窗口可以再用 ffpane_restart_window 重启。不能用来改别的管理者。模型名只能是字母、数字和 . _ : @ / -，可以带 [1m] 这类后缀，最多 128 个字符。思考强度只能是 none、minimal、low、medium、high、xhigh、max。",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string", description: "目标窗口 id。改自己时填自己的 id。" },
        model: { type: "string", description: "新模型名。不填则不改模型。" },
        reasoningEffort: {
          type: "string",
          description: "新的思考强度。不填则不改强度。",
        },
        message: {
          type: "string",
          description:
            "当场生效后发给它的消息（和 ffpane_send_message 一样）。比如额度用完换模型后叫它接着干。排队、仅记录、等确认时不发，返回里会写明。",
        },
      },
      required: ["windowId"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_set_permission",
    description:
      "改后代窗口的权限，不用关掉重开。不得高于你自己的权限，不能改自己和上级。改完记在那个窗口上：空闲时自动续接重启，上下文保留；正忙就排队。改成全放开（yolo）时不自动重启，要等用户确认。会话还不能续接时，留给下次手动重启。",
    inputSchema: {
      type: "object",
      properties: {
        windowId: { type: "string", description: "后代窗口 id。" },
        permission: {
          type: "string",
          enum: [...PERMISSION_ENUM],
          description: "新权限。",
        },
      },
      required: ["windowId", "permission"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_broadcast",
    description:
      "一次给全部后代（缺省）或直接子窗口发同一条消息，例如全体暂停或改规则。每个窗口各写一条收件箱记录并提醒，返回每个窗口的投递状态。正文上限 8KB，长内容写 brief 后只传 briefPath。之后用 ffpane_list_windows 看谁已经空闲。",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "消息正文。" },
        briefPath: { type: "string", description: "可选，项目 .ffpane/briefs/ 内的说明路径。" },
        scope: {
          type: "string",
          enum: ["descendants", "children"],
          description: "descendants 全部后代（缺省）；children 只发直接子窗口。",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_lock",
    description:
      "本项目的命名锁，给一台机器只能开一个的资源排队（如 unity）。acquire 拿锁：空着就拿到，有人占着就排队，轮到你时收到「[锁]」提醒，排队时结束本轮等提醒、不要轮询。release 放锁或退出排队，下一个排队的窗口自动拿到。窗口退出或被关闭时它的锁自动放掉。list 列出谁持有、谁在排队。管理者不能 acquire：测试、构建、烘焙这类要独占资源的活派给执行。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["acquire", "release", "list"],
          description: "acquire、release 或 list。",
        },
        name: {
          type: "string",
          description: "锁名，1 到 64 个字母、数字、点、下划线或减号。list 时不填。",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_remote_view",
    description:
      "看本项目挂在别的电脑上的远程工作区（对方也装了 FF-pane、对方主人同意过）。只读：action=workspaces 列出远程工作区；read 读对方项目里的一个文件（path 相对对方项目根）；list 列目录；log 看对方会话的记录（after 只看这之后的）；status 按消息编号（msgId）查一条没等到确认的命令执行了没有——网不好时结果会说「可能执行了也可能没执行」并给编号，先查再决定，不要直接重跑；transfers 查传文件的进度（带 id 只看那一次）；recipes 看对方登记的「做法」（必须出沙盒的事，比如跑 Unity，只能用这些）；recipe_status 按 runId 查一次做法跑得怎样（最多等 waitSec 秒）。项目只有一个工作区时 workspace 可不填。你自带的读文件工具读不到对方电脑。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "workspaces",
            "read",
            "list",
            "log",
            "status",
            "transfers",
            "recipes",
            "recipe_status",
          ],
        },
        workspace: { type: "string", description: "远程工作区的名字（workspaces 列出的）。" },
        path: { type: "string", description: "相对对方项目根目录的路径。" },
        after: { type: "number", description: "log：只看这条之后的记录。" },
        msgId: { type: "string", description: "status：要查的消息编号。" },
        id: { type: "string", description: "transfers：只看这次传输（传输编号）。" },
        runId: { type: "string", description: "recipe_status：做法的运行编号。" },
        waitSec: { type: "number", description: "recipe_status：最多等几秒（0 到 120）。" },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
  {
    name: "ffpane_remote",
    description:
      "在本项目挂在别的电脑上的远程工作区里干活（命令经 FF-pane 的 SSH 发过去，输出原文传回来）。结果最前面如果写着你的命令被用户手动停了，先用 action=ack、interruption=中断编号 回一声知道了，不要重试。action=shell 在对方的常驻 PowerShell（或 cmd）会话里执行 command，当前目录和变量会保留，最多等 waitSec 秒（默认 30，最多 120），没跑完返回「还在跑」；poll 取还在跑的命令后来的输出；interrupt 停掉（会话重启、回到原目录）；write 写对方项目里的文件（path、content，二进制传 base64: true，2 MB 以内）；大文件、二进制、整个目录用 send（本机项目里的 path → 对方）或 fetch（对方项目里的 path → 本机），后台传、马上回编号，先进收件区，到了再用 place（id、dest）放进项目，要对方开了「传文件」才行；recipe 按对方登记的做法跑程序（recipe 写做法的名字，params 只能填登记过的参数，最多等 waitSec 秒，没跑完回运行编号），recipe_stop 按 runId 停；screenshot 截做法里对方定好的那个窗口（recipe 写做法的名字，比如看 Unity 编辑器的画面），回一张图。能做什么取你窗口的档和对方上限里低的那个。你自带的执行命令、改文件工具只作用于本机。",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "shell",
            "poll",
            "interrupt",
            "write",
            "ack",
            "send",
            "fetch",
            "place",
            "recipe",
            "recipe_stop",
            "screenshot",
          ],
        },
        workspace: { type: "string", description: "远程工作区的名字。项目只有一个时可不填。" },
        command: { type: "string", description: "shell：要执行的命令。" },
        waitSec: { type: "number", description: "shell / poll / recipe：最多等几秒（0 到 120）。" },
        path: {
          type: "string",
          description:
            "write、fetch：相对对方项目根目录的路径；send：相对本机项目根目录的文件或目录。",
        },
        id: { type: "string", description: "place：传输编号（send、fetch 回的）。" },
        recipe: { type: "string", description: "recipe、screenshot：做法的名字。" },
        params: {
          type: "object",
          description: "recipe：AI 能填的参数，名字对值，值是字符串。",
          additionalProperties: { type: "string" },
        },
        runId: { type: "string", description: "recipe_stop：做法的运行编号。" },
        dest: {
          type: "string",
          description: "place：放到项目里哪个目录（相对项目根，项目根写 .）。",
        },
        content: { type: "string", description: "write：文件内容。" },
        base64: { type: "boolean", description: "write：content 是 base64。" },
        interruption: {
          type: "string",
          description: "ack：被用户手动停了时结果里给的中断编号，回一声知道了。",
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
  },
];

export const WORKBENCH_MCP_TOOLS: readonly McpToolDefinition[] = TOOL_DEFINITIONS.map((tool) =>
  (WORKBENCH_READ_ONLY_TOOL_NAMES as readonly string[]).includes(tool.name)
    ? { ...tool, annotations: { readOnlyHint: true } }
    : tool,
);

/** 只在项目挂了远程工作区时才用得上的工具。 */
const REMOTE_ONLY_TOOL_NAMES: readonly WorkbenchMcpToolName[] = [
  "ffpane_remote",
  "ffpane_remote_view",
];

/** 这个窗口用得上哪些按情况才给的工具。和角色说明里加不加对应那一段同一个判断。 */
export interface WorkbenchToolVisibility {
  /** 项目挂了远程工作区。 */
  readonly remote: boolean;
  /** 可改可跑档，且项目卡片登记了沙盒外能跑的程序。 */
  readonly runOutside: boolean;
  /** 窗口角色。不给按普通窗口算，全部列出。 */
  readonly role?: WorkbenchRole;
}

/**
 * 按角色列工具（docs/开场上下文瘦身计划.md S2）。只管列不列，调用照旧由平台按角色判断。
 * 依据是平台的拦法：开窗只有管理者（监管者只能开调研小窗）；改权限、改模型、重启、广播、
 * 请用户拍板、处理评审台账只有管理者；叫醒、看输出、关窗只能对自己名下的窗口；
 * 调研请求只有执行、检查、规划；交评审只有检查和管理者。
 * 普通窗口（none）全列：用户可能把它设成管理者。
 */
const ROLE_TOOL_NAMES: Readonly<Record<Exclude<WorkbenchRole, "none">, ReadonlySet<string>>> =
  (() => {
    const base = [
      "ffpane_whoami",
      "ffpane_list_windows",
      "ffpane_write_brief",
      "ffpane_write_status",
      "ffpane_report",
      "ffpane_read_inbox",
      "ffpane_send_message",
      "ffpane_memory_search",
      "ffpane_tasks",
      "ffpane_knowledge",
      "ffpane_lock",
    ];
    // 按情况才给的那几个（远程、沙盒外程序）各角色都留着，由 remote、runOutside 决定。
    const situational = ["ffpane_remote", "ffpane_remote_view", "ffpane_run_outside"];
    const canvas = [
      "ffpane_open_canvas",
      "ffpane_delete_canvas_file",
      "ffpane_canvas_review",
      "ffpane_export_canvas_image",
    ];
    const watch = [
      "ffpane_open_window",
      "ffpane_close_window",
      "ffpane_nudge",
      "ffpane_read_output",
      "ffpane_wait_events",
    ];
    const member = [
      ...base,
      ...situational,
      ...canvas,
      "ffpane_memory_add",
      "ffpane_request_research",
    ];
    const set = (names: readonly string[]) => new Set(names);
    return {
      manager: set(WORKBENCH_MCP_TOOL_NAMES.filter((name) => name !== "ffpane_request_research")),
      planner: set(member),
      worker: set(member),
      reviewer: set([...member, "ffpane_submit_review"]),
      supervisor: set([...base, ...situational, ...watch]),
      researcher: set([...base, ...situational]),
    };
  })();

/**
 * 非管理者看到的任务账本说明（S2）：只讲 list 和 verdict，建、拆、派、允许这些只有现任管理者能做，
 * 完整说明（约三千字）只给管理者和普通窗口。
 */
const MEMBER_TASKS_TOOL: McpToolDefinition = {
  name: "ffpane_tasks",
  description:
    "任务账本（平台保管，以它为准，不要凭记忆）。编号形如 FEAT-128、BUG-9，老任务是 t-xxxx；提到任务时写编号。action：list 列未完成的（执行者只看派给自己的）；verdict 检查窗口写结论（taskId、result 为 pass 或 rework、reason 必填，不能检查自己做的；有必查项时 checks 逐条回答，清单见 list 里的 mustChecks）。做完用 ffpane_report 汇报并带上 taskId。建任务、拆分、派活、允许出沙盒只有现任管理者能做，要用就写进近况或汇报里交给管理者。",
  inputSchema: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["list", "verdict"], description: "要做什么。" },
      taskId: { type: "string", description: "任务编号（verdict 用）。" },
      result: { type: "string", enum: ["pass", "rework"], description: "结论（verdict）。" },
      reason: { type: "string", description: "理由（verdict）。" },
      violated: {
        type: "array",
        items: { type: "string" },
        description:
          "可选（verdict）。这次的活违反了哪几条项目记忆（mem-…），不在必查清单里的也写。平台记违反次数；当时没递给这类任务的，自动把这类任务补进它的时机。",
      },
      checks: {
        type: "array",
        description:
          "验收时的必查项回答（verdict）。这类任务有必查项时必须逐条写：list 里待检查任务的 mustChecks 就是清单。有一条没过就只能判 rework；没过的会记进记忆的违反次数。",
        items: {
          type: "object",
          properties: {
            id: { type: "string", description: "记忆编号（mem-…）。" },
            pass: { type: "boolean", description: "这一条做到了没有。" },
            note: { type: "string", description: "可选，一句话说明。" },
          },
          required: ["id", "pass"],
          additionalProperties: false,
        },
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

/**
 * 按窗口挑工具（2026-12-12 省 token）：工具说明每次请求都要发给模型，
 * 用不上的不列，免得每个窗口每次都多带一千来个 token。调用照旧由工具自己按档和配置判断。
 */
export function workbenchToolsFor(
  visibility: WorkbenchToolVisibility,
): readonly McpToolDefinition[] {
  const role = visibility.role ?? "none";
  const allowed = role === "none" ? undefined : ROLE_TOOL_NAMES[role];
  return WORKBENCH_MCP_TOOLS.filter((tool) => {
    if (allowed !== undefined && !allowed.has(tool.name)) {
      return false;
    }
    if ((REMOTE_ONLY_TOOL_NAMES as readonly string[]).includes(tool.name)) {
      return visibility.remote;
    }
    if (tool.name === "ffpane_run_outside") {
      return visibility.runOutside;
    }
    return true;
  }).map((tool) =>
    tool.name === "ffpane_tasks" && role !== "none" && role !== "manager"
      ? MEMBER_TASKS_TOOL
      : tool,
  );
}
