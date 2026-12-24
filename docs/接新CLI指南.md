# 接新 CLI 指南

> 2026-12-25。清死代码时写的（2.10.17）。Tony 定：接新 CLI 的底座留着，以后要加别的 CLI 能接着开发。

## 1. 两条路

| | 开成终端窗口（现在各家都走这条） | 后台一问一答（现在没人用） |
|---|---|---|
| 样子 | 用户看得到 CLI 自己的界面，能直接打字 | 没有界面，程序拿结果 |
| 代码 | `apps/desktop/src/main/workbench/launch-cli.ts` 等 | `packages/adapters/src/` 的通用底座 |
| 什么时候用 | **接新 CLI 默认走这条** | 以后做不看终端的对话窗口（方案 B）、或要程序直接拿结果时 |

## 2. 开成终端窗口：要登记的地方

照 `cursor` 或 `gemini`（agy）那一家抄，从上到下：

1. **种类**：`packages/shared/src/domain/workbench.ts` 的窗口种类和它对应的运行时；`project-config.ts` 加一路配置；`provider-templates.ts` 写哪些来源能用。
2. **权限**：`packages/core/src/workbench-permission/mapping.ts`，五个权限档各自翻成这家的启动参数。
3. **模型来源**：`packages/core/src/provider-injection/resolve.ts`，密钥和地址怎么交给它（只走环境变量，不写进参数）。
4. **启动**：`launch-cli.ts` 加一支；参数拼装放 `cli-args.ts`；找程序和特殊启动方式单独一个文件（参考 `agy-cli.ts`、`cursor-cli.ts`）。
5. **ffpane 工具**：`mcp-transport.ts` 登记走 HTTP 还是小进程，再写这家的配置格式。
6. **回合信号**：有钩子就接（参考 `cursor-hook-config.ts`、`agy-hook-config.ts`）；没有就靠看屏幕。
7. **看屏幕**：`prompt-ready.ts` 认它的空闲输入框和忙的样子；`user-send.ts` 认输入框里的字，不认得就先只发单行。
8. **登录和模型列表**：`packages/adapters/src/auth-probe/rules.ts`、`local-models/rules.ts`。
9. **界面**：新建窗口对话框、图标 `CliKindIcon.tsx`、来源设置、`locales`。

TypeScript 会指出大部分漏掉的地方：先改第 1 步，再跑类型检查，照着报错补。

**一定要真机核对**的几件事，历史上都出过问题：
- 回车会不会被吞（一长串字当成粘贴）、多行怎么送。
- 权限确认框、选择菜单在屏幕上长什么样。
- **终端回答背景色以后，它画的输入框会不会变**（Codex 会）。探针要像真终端一样回答颜色。
- 启动时会不会等人点「信任目录」。

现成的探针在 `test-results/composer-probe/`（假模型服务加真 CLI，不耗额度；这个目录不进 Git）。

## 3. 后台一问一答：留着的底座

`packages/adapters/src/` 里这些现在没有功能在用，**是故意留的，清死代码时不要删**：

| 目录 | 干什么 |
|---|---|
| `adapter.ts` | 每家 CLI 要实现的统一接口，和登记表 |
| `process/` | 起进程、清环境变量、整树结束 |
| `events/` | 把 CLI 输出的一行行 JSON 变成统一的事件 |
| `acp/` | ACP 协议连接（Zed 那套标准，很多 CLI 都支持） |
| `generic-exec/` | 不写代码、只填命令就能接的通用做法，也是最小的示例 |
| `fixtures/` | 8 家 CLI 的真实输出录像，底座的测试要用，也是写新解析时的参考 |

各家的调研记录在 `docs/adapters/`。

## 4. 删掉的旧实现在哪找

2.10.17 删了 aider、opencode、iflow、qwen，以及 Claude、Codex、Gemini、Grok 的旧「一问一答」版。要参考时从 Git 里看，不用整个恢复：

```
git show 86408b8:packages/adapters/src/opencode/adapter.ts
git ls-tree -r --name-only 86408b8 packages/adapters/src
```
