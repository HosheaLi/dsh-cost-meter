# 代码事实基线

本文只记录当前仓库代码与已验证运行结果能够支持的事实，作为 README 与实现说明的唯一基线。
基线核对环境：DSH `0.4.0-rc.1`（desktop profile）、Node `24.22.3`；仓库版本 `0.2.0`。

## 1. 包与运行入口

- 包名 `@hosheali/dsh-cost-meter`，版本 `0.2.0`，`engines.dsh` 为 `^0.4.0-rc.1`，`engines.node` 为 `>=22`，`publishConfig.access` 为 `public`（`package.json`）。本版本仅支持 DSH 0.4 系列，不再接受 DSH 0.3。npm 上无作用域的 `dsh-cost-meter` 属于其他项目。
- Host 入口 `lib/index.js` 导出 `name = 'cost-meter'`、`inject = ['sessionProjections']`、`apply(ctx)`；`apply` 为异步函数。
- 投影单元 `costProjection`：key 为 `sessionCost`，`stateVersion` 为 `2`；包含 `init`、`apply`、`stateSchema` 与 `wire` 视图（`lib/index.js#L217`）。
- Client 入口 `lib/client.js` 通过 `window.__ModuleLoader__.load({ id: '@hosheali/dsh-cost-meter', factory })` 注册；入口 `apply` 的 `inject` 为 `['slots', 'locale']`。
- `package.json` 声明 `dsh.bundle.patch: ./cordis.patch.yml`，以及 `dsh.client`（`platform: web`、`immediately: true`、`inject` 两个客户端包）。
- `cordis.patch.yml` 只插入一行：`id: cost-meter`、`name: '@hosheali/dsh-cost-meter'`。

## 2. Host 侧数据与 RPC

- 会话费用投影只向 `ctx.sessionProjections` 注册，不注册工具、不写提示词、不向会话日志追加事件。
- `apply` 先 `await ctx.sessionProjections.register(costProjection)`，再注册 RPC 路由与可选初始化（`lib/index.js#L619`）。
- RPC 路径为 `/api/cost-meter/rpc`，只接受 `POST` 与 `application/json`，请求体上限 `8 KiB`（`lib/index.js#L32`、`#L35`）。
- RPC 响应统一为 `{ ok: true, value }` 或 `{ ok: false, error }`；可用方法为 `balance`、`status`、`syncPricing`、`syncHolidays`、`costTree`、`clientProbe`、`debug`（`lib/index.js#L302`、`#L501`）。
- RPC 路由注册在 `ctx.webServer.register({ kind: 'exact', path, handler })` 上；鉴权使用宿主 webServer 对该路由的默认策略（当前为 required），插件不再自行检查 `connection.requestRejection`（`lib/index.js#L513`）。
- `balance` 通过 `ctx.deepseekAccount.getState()` 与 `getBalance(client)` 读取钱包与赠金；未登录返回 `signedIn: false`，平台拒绝返回错误（`lib/index.js#L311`）。
- `status` 返回币种、峰谷窗口、倍率、价目段的模型清单、当前时段及节假日订阅元数据（`lib/index.js#L336`）。
- `syncPricing` 拉取官方 `pricing.md`（15 秒超时），解析并 diff；仅 `apply: true` 时追加新段并写入价目文件（`lib/index.js#L383`）。
- `syncHolidays` 拉取当年与次年放假 JSON（15 秒超时），写入节假日文件；启动时运行一次，之后每 24 小时运行一次（`lib/index.js#L126`、`#L501`、`#L652`）。
- `costTree` 通过 `ctx.sessionPersistence.list()` 建立后代树，最深 8 层，按最近 32 个根做 3 秒内存缓存（`lib/tree.js`、`lib/index.js#L418`）。
- 读取一个子会话费用按以下顺序降级：活会话 `sessionProjections.getProjections(session, ['sessionCost'])` → 已结束会话 `sessionProjections.getProjectionsFromCache(header, ['sessionCost'])` → `sessionPersistence.open(id, 'read')` 冷折叠日志（`lib/index.js#L255`）。
- 冷读会跳过 `seq < handle.inheritedEventCount` 的继承前缀，避免重复计费（`lib/index.js#L285`）。

## 3. 折叠与计价事实

- 折叠只消费 `assistant/message` 上的 `data.usage`：`inputTokens` 作为未命中输入、`cacheReadTokens` 作为命中输入、`outputTokens` 作为输出，`cacheWriteTokens` 计入未命中价但不单独展示（`lib/fold.js#L147`、`lib/pricing.js#L215`）。
- 没有 `usage` 的 `assistant/message` 只增加 `unpricedCalls`，不计费（`lib/fold.js#L169`）。
- 同一 `turn/step` 的后续样本替换前一个样本；`llm/retry-started` 清除该替换作用域（`lib/fold.js#L156`）。
- `turn/start` 将本回合金额归零；无关事件返回同一状态引用（`lib/fold.js#L152`）。
- `tool/call` 的工具名为 `web_search` 或 `web_fetch` 时，按次计费，当前段为 `0.5 分/次`即 5 元/1000 次（`lib/index.js#L38`、`lib/pricing.js#L239`）。
- 当前价目段：`from: 1970-01-01`，`source: https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md`，`verifiedAt: 2026-11-04`。
- 当前空闲价（分/百万 tokens）：`deepseek-flash` 命中 `2`、未命中 `100`、输出 `400`；`deepseek-v4-pro` 命中 `15`、未命中 `450`、输出 `1350`；高峰倍率为 `2`（`lib/pricing.js#L100`）。
- 高峰窗口为北京时间工作日 `09:00–12:00`、`14:00–18:00`；周末与内置法定节假日全天空闲（`lib/pricing.js#L47`、`#L157`）。
- 金额以整数微分累加，`1 微分 = 1e-8 元`；展示按官方页面口径向下截断两位，支持 `CNY`/`USD`、千分位、`<¥ 0.01CNY`、全精度最多 8 位小数（`lib/pricing.js#L265`）。
- 内置 2026 年放假日期共 33 天；节假日订阅源为 `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/<年>.json`，只取 `isOffDay: true`（`lib/holidays.js`、`lib/pricing.js#L66`）。

## 4. Client 行为

- 落点为 `conversation.composer.dock` 的 `cost` 单元，`order: 2`，与宿主 `activity`(0)、`usage`(1) 并列。
- 入口注册中英文 locale；未知语言回落英文；预置字典在 `lib/client.js`。
- 胶囊读取 `props.useProjection('sessionCost')`；子会话树通过 `costTree` RPC 获取；总额 = 本会话 + 子会话合计。
- 子会话树在挂载、投影变化（400ms 节流）、回合结束（`running` 变为 false）时刷新；仅当 `runningCount > 0` 时每 5 秒轮询（`lib/client.js#L517`）。
- 悬停提示延迟 200ms，浮层优先 portal 到 `document.body`；弹层宽度按视口夹取。
- 对账基线保存在 `localStorage` 的 `dsh-cost-meter:balance-baseline`；余额读出后按 `totalMicroFen` 与本地估算增量比较，比值 `0.85–1.15` 视为一致（`lib/client.js#L57`、`#L877`）。

## 5. 本地持久化与诊断

- `$DSH_HOME` 未设置时使用 `~/.dsh`；插件目录为 `$DSH_HOME/cost-meter/`。
- `pricing.json` 保存同步价目段；`holidays.json` 保存节假日订阅结果；`diag.log` 记录投影注册与 `costTree` 读取来源（`lib/index.js#L44`、`#L78`、`#L100`）。
- 投影缓存检查点位于宿主自己的 `$DSH_HOME/storages/session_projcache/sessions/`，插件只读不删。
- 离线脚本 `bin/cost.mjs` 支持默认最近会话、`<session.v4.jsonl.zstd>`、`--json`、`--all`、`--tree <会话 id>`；会话根为 `$DSH_HOME/sessions`（`bin/cost.mjs`）。

## 6. 验证记录

- 2026-12-28：按 DSH `0.4.0-rc.1` 核对 `v0.3.0-rc.2` 至 `v0.4.0-alpha.3` 的升级指南；插件使用的 `sessionProjections.register`、`webServer.register`、`deepseekAccount`、`sessionPersistence.open`、`conversation.composer.dock` 与 `props.useProjection` 在目标版本中仍存在。
- 2026-12-28：`node --test "test/**/*.test.js"` → `tests 82`、`pass 82`、`fail 0`（7 个测试文件）；新增 balance 上报版本、包名、bundle patch 名与客户端模块 id 一致性测试。
- 2026-12-28：`node --check lib/index.js`、`node --check lib/client.js`、`node --check bin/cost.mjs` 通过；`node -e "import('./lib/index.js')"` 输出 `import-ok`。
- 2026-12-28 运行时：DSH `0.4.0-rc.1`（desktop profile）重新组合 `dsh-cost-meter` 后，`~/.dsh/cost-meter/diag.log` 于 `2026-12-28T01:31:25.993Z` 记录 `register-ok via=inject key=sessionCost v=2` 与 `apply-ok`，随后记录 `clientProbe` 与 `costTree`。
- 2026-12-15：`node --test "test/**/*.test.js"` → `tests 80`、`pass 80`、`fail 0`（7 个测试文件）。
- 2026-12-15：`node --check lib/index.js`、`node --check lib/client.js`、`node --check bin/cost.mjs` 通过；`node -e "import('./lib/index.js')"` 可加载。
- 2026-12-14 运行时：DSH `0.3.0-rc.2` 下重新组合 `include:cost-meter` 后，`~/.dsh/cost-meter/diag.log` 出现 `register-ok via=inject key=sessionCost v=2` 与 `apply-ok`。
- 2026-12-15：仓库内无 `*.log`、`*.tmp`、`*.bak` 等临时文件；临时核查脚本均未落盘保留。

## 7. 已知边界

- 这是会话日志口径：只统计产生 `assistant/message` 的模型调用与 `web_search`/`web_fetch` 工具调用；自动审核、会话标题、上下文压缩等辅助调用没有对应会话事件，不计入。
- 插件只读取 `assistant/message` 的 `data.usage`；当前宿主 `tokenUsage` 投影还会消费 `assistant/attempt` 与流内 `usage`。因此重试失败或中断场景下，两者的 token 总数可能不同，插件金额只按自身消费的样本计算。
- 余额是账户级口径，差额包含同一账号其他设备、会话与客户端的消费，只能用于对账参考。
- 节假日订阅失败或停更时保留最后一次成功数据；内置 2026 表作为离线兜底。
