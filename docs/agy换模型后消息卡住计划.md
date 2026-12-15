# agy 换模型后消息卡住计划

> 2026-12-15 现场（安装版 2.2.3，项目「AI生成特效」）。Tony 同日拍板 1、2、3 都做，已改完，见文末「做了什么」。

## 现场经过（管理者 Claude 1 的转写 `5884bb91…jsonl`，时间为北京时间）

| 时间 | 发生了什么 |
|---|---|
| 12:51:38–43 | 管理者开三个 agy 执行窗口 W3-A/B/C，没指定模型，agy 用了默认的 Claude Opus 5.5（第三方额度） |
| 12:51:56、12:52:29 | 平台报「429 限流，约 82 小时后恢复，开发暂停」 |
| 12:53:53 | Tony 拍板：三个窗口改用 Gemini |
| 12:54:11 | 管理者对三个窗口调 `ffpane_set_model_effort model=gemini-4-neon-high`：A、C 回「已生效，带新参数续接原对话」；B 回「仅记录」，管理者接着 `ffpane_restart_window`，开了新对话 |
| 12:54:20–23 | 管理者给三个窗口 `ffpane_send_message` 叫它们开工，**三条都回 `queued-manual`：「对方状态未知，提醒等用户在该窗口点立即发送」** |
| 12:54:31 | 读 B 的屏幕：Gemini 4 Neon (High)，停在空的 `>` 输入框上——明明是空闲的 |
| 12:54:58 | Tony 把三个窗口关了，让管理者重开 |
| 12:55:03 起 | 管理者用 `open_window model=gemini-4-neon-high message=…` 重开，这回正常开工 |

## 原因

1. **平台重启或续接过的窗口，状态是「未知」**。新终端还没跑过一轮，收不到回合结束信号；按投递规矩，状态未知不自动投，等用户点「立即发送」（`idle-deliver.ts:10`、`:459-472`）。
2. **Claude、Codex 靠看屏幕补这个空缺，agy 不行**。屏幕识别只支持 Claude 和 Codex（`prompt-ready.ts:19` `PromptRuntime = "claude-code" | "codex"`）。agy 窗口哪怕已经停在空的 `>` 输入框上，也一直是「未知」，消息就一直等你点。
3. **agy 的 `SessionStart` 也没能把它判成空闲**。规矩里有一条：状态未知时收到 `SessionStart` 算空闲（`idle-deliver.ts:858-865`），现场三个窗口都没走到这条。**真机核对（agy 1.5.31，2026-12-15）**：新开不说话、`--conversation` 续接不说话，四个平铺钩子（SessionStart、PreInvocation、PostInvocation、Stop）一个都不触发，要等第一句话。
4. 新开窗口带 `message` 不受影响：那句话放在启动参数里，CLI 一启动就自己发出去，不用排队等空闲。所以 12:55 重开就好了。

所以只要是**平台替 agy 窗口重启或续接**（换模型、改权限、`restart_window`、软件重启后续接），之后发的消息都会卡在「等用户点立即发送」。额度用完换模型是最常碰到的一种。

## 改法（2026-12-15 Tony 定：1、2、3 都做）

| 编号 | 改法 | 管什么 | 位置 |
|---|---|---|---|
| 1 | **看屏幕认出 agy 的空闲输入框**：上下两条横线夹着 `> ` 行；在忙的标记要真机采样（agy 干活时屏幕上写什么）。认出后和 Claude、Codex 一样，状态未知时判空闲 | 根治：重启、续接、Esc 打断后都能自动投 | `prompt-ready.ts`（加 `agy` 一种）、`handlers.ts` 里按窗口种类选识别 |
| 2 | **`restart_window`、`set_model_effort` 可以带 `message`**：平台重启时把这句话放进启动参数，和 `open_window` 一样一启动就发出去 | 管理者「换模型 + 叫它开工」一步到位，不靠判空闲；对所有 CLI 都有用 | `mcp-tools.ts`、`handlers.ts`、`launch-cli.ts`（续接时 agy 能不能同时带一句话要真机核对） |
| 3 | 管理者说明加一句：换模型或重启以后要叫它开工，用上面的 `message`；`send_message` 回 `queued-manual` 时要告诉用户去点「立即发送」 | 兜底 | `manager.md`（已到 2048 字节上限，要挤别处） |

建议 1、2 都做：2 解决这次的流程；1 管 agy 其他会卡在「未知」的情况。

真机要核对的（agy 1.5.31，不花额度：只启动不说话）：

- 新开不带话时，`SessionStart` 什么时候触发；`--conversation` 续接时触发不触发。
- 空闲、干活、等确认、启动横幅（「Auto is now the default agent mode … esc to dismiss」）四种屏幕各采一份。
- 续接时能不能同时带一句话。

## 做了什么（2026-12-15）

1. **看屏幕认 agy**（`prompt-ready.ts` 加 `agy`，`handlers.ts` 的 `promptRuntimeOf` 把 gemini 窗口对上）：
   - 只认最下面那对横线夹着的「> 」行，下沿横线下面最多一行状态；历史里的「> 那句话」、权限确认的「> 1. Yes」、信任目录、弹出的命令菜单都不算。干活时状态行的「esc to cancel」本来就在忙的标记里。
   - 输入框里有没有字（不往用户的草稿后面接）同样能看；屏幕上的模型名（「Gemini 4 Neon · high」）和启动参数对不上号，不从屏幕读。
   - 平台重启完（`restart_window`、换模型、改权限）看到停在输入框上就当场判空闲，不等监视器下一拍。
2. **`ffpane_restart_window`、`ffpane_set_model_effort` 可以带 `message`**（`mcp-tools.ts`、`workbench-tools.ts`）：
   - 重启好后按 `ffpane_send_message` 发（记进对话、进收件箱），结果并进返回值（`messageSent` / `messageError`）。
   - 重启前先查 message 合不合格（不为空、不超 8KB、对方是自己的后代），不合格就不重启。
   - `set_model_effort` 只在当场生效时发；排队、仅记录、等确认时不发，返回 `messageNotSent` 写明怎么办（免得消息先于重启送到，重启后的新对话里没有）。
   - 和计划里写的不一样：没有放进启动参数。续接时 agy 能不能同时带 `-i` 要说一句话才能核对，花额度；有了第 1 条，重启后照常投递就能自动送到，各种 CLI 一样走。
3. **兜底**：`manager.md` 写上「`ffpane_set_model_effort` 改（可带 `message`）」（2046 字节，挤了两处措辞）；`send_message` 回 `queued-manual` 时的说明改成「平台认出空闲会自动送；一会儿还排着就直接告诉用户去点立即发送，别干等」。

验证：

- 单测：新增 `agy-restart-deliver.test.ts`（真机屏幕样例 + 真机原始字节经平台渲染，`tests/fixtures/agy-screen/*.raw`，`.gitattributes` 关掉行尾转换），`workbench-mcp.test.ts` 补 message 三条。全套 253 个文件 3545 条通过；类型检查、i18n 通过；biome 只剩本机没跟踪的 `.claude/`、`.mcp.json`。
- 真机：真 agy 1.5.31 + 平台的渲染、看屏幕、投递队列（最后写入只记下、不打进 agy）：新开 3.1 秒、续接 2.7 秒后排着的消息自动投出；改之前一直是「等用户点立即发送」。
- 没做：安装版整条链路（管理者真调 `set_model_effort` 带 message 给 agy 窗口）要出新安装包后在现场看。

## 附带发现（同一段现场，另立一条）

- 12:55:23、12:55:40 管理者给 Codex 监管者发消息，回「对方正在线监管，已直接交给它」，但监管者 12:55:34 就停了，没进入在线等事件。管理者 13:00 说「那条消息也没真正送进它的终端」，之后 `nudge` 又被「输入框里有人打过字」挡住。要另外查：监管者不在等事件时，「直接交给它」是不是不该算送到。
