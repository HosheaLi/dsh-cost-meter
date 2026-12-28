# dsh-cost-meter

[English](README.en.md) | 简体中文

在 DeepSeek Harness（DSH）对话底部的统计条上增加一枚 **¥ 费用**胶囊：按 DeepSeek 官方峰谷价目逐次计价，显示本会话与子会话合计、本回合花费、当前峰谷时段，并支持价目同步与账户余额对账。

当前版本：`0.2.0`。已按 DSH `0.4.0-rc.1` 核查；`package.json` 声明 `engines.dsh: ^0.4.0-rc.1`、`engines.node: >=22`。本版本仅支持 DSH 0.4 系列，不再支持 DSH 0.3 及更早版本。

## 功能

- 在 `conversation.composer.dock` 的 `cost` 单元显示本对话费用（本会话 + 全部子会话）。
- 显示本回合费用、峰谷拆分、token 三桶、按模型明细与已计价/未计价调用数。
- 显示当前处于高峰还是空闲，以及下次切换时间（含周末与法定节假日判断）。
- 支持“检查价目更新”与“读余额”对账；余额基线保存在浏览器 `localStorage`。
- 提供离线 CLI，用同一份折叠与定价代码复算历史会话。
- 不注册工具、不注入提示词、不向会话日志追加事件。

## 安装

本仓库本身就是一个 DSH bundle 包（`package.json` 声明 `dsh.bundle.patch` 与 `dsh.client`），包名与 bundle 名均为 `@hosheali/dsh-cost-meter`。将仓库目录以本地 link 方式加入 profile 的 bundle 列表，或在 profile 的 `cordis.patch.yml` 中插入 `cordis.patch.yml` 里的 `cost-meter` 行；重新组合 profile 后生效。

npm 发布名为 `@hosheali/dsh-cost-meter`；npm 上无作用域的 `dsh-cost-meter` 属于其他项目，不是本插件。

Host 半边依赖 `ctx.sessionProjections`（已声明 `inject`），并通过 `ctx.webServer` 注册 `/api/cost-meter/rpc`；Client 半边依赖 `slots` 与 `locale`。RPC 路由沿用宿主 webServer 的默认鉴权策略。

## 费用怎么算

所有金额用整数“微分”累加（`1 微分 = 1e-8 元`），避免浮点误差。展示口径与 DeepSeek 平台余额一致：`¥ 1,712.78CNY`、千分位、固定两位、向下截断、不足一分显示 `<¥ 0.01CNY`，悬停显示最多 8 位小数。

当前价目段（CNY，`verifiedAt: 2026-11-04`）：

| 模型 | 命中输入（分/百万） | 未命中输入（分/百万） | 输出（分/百万） |
| --- | ---: | ---: | ---: |
| `deepseek-flash` | 2 | 100 | 400 |
| `deepseek-v4-pro` | 15 | 450 | 1350 |

高峰倍率为 `2`；高峰窗口为北京时间工作日 `09:00–12:00`、`14:00–18:00`，周末与内置法定节假日为空闲。未知模型回落到 `deepseek-flash` 并标记估算。`web_search` / `web_fetch` 按 `0.5 分/次`（5 元/1000 次）计费。

折叠规则：取 `assistant/message` 上的 `data.usage`，同 `turn/step` 的后续样本替换前一个，`llm/retry-started` 结束替换作用域，`turn/start` 将本回合费用归零；没有 `usage` 的调用只计 `unpricedCalls`，不计费。具体字段语义见 [FACTS.md](FACTS.md)。

## 子会话与读取降级

一个“对话”可能由多条会话日志组成，子会话通过 header 的 `parentSession` 关联。插件按最近 32 个根做 3 秒内存缓存，并依次尝试：

1. 活会话：`sessionProjections.getProjections(session, ['sessionCost'])`；
2. 已结束会话：`sessionProjections.getProjectionsFromCache(header, ['sessionCost'])`（零 I/O 读取投影缓存）；
3. 无缓存的老会话：`sessionPersistence.open(id, 'read')` 冷读并折叠日志，跳过继承前缀 `inheritedEventCount`，避免重复计费。

子会话树在挂载、投影变化（400ms 节流）或回合结束时刷新；只有存在运行中的子会话时才每 5 秒轮询。

## 价目同步与节假日

- 价目来源：`https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md`。只在用户点击“检查价目更新”时拉取；确认后追加新段并写入 `$DSH_HOME/cost-meter/pricing.json`，历史事件仍按发生时段的价目计算。
- 节假日订阅：`https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/<年>.json`，只取 `isOffDay: true`；启动时刷新一次，之后每 24 小时一次，结果写入 `$DSH_HOME/cost-meter/holidays.json`。失败时保留已有数据，内置 2026 年放假表作为兜底。

## 本地文件与诊断

- `$DSH_HOME` 未设置时取 `~/.dsh`；
- 插件目录为 `$DSH_HOME/cost-meter/`，包含 `pricing.json`、`holidays.json`、`diag.log`；
- 浏览器对账基线键：`dsh-cost-meter:balance-baseline`；
- 诊断日志记录投影注册结果与 `costTree` 数据来源，便于桌面端排查。

## 离线 CLI

```bash
node bin/cost.mjs                                  # 本机最近一个会话
node bin/cost.mjs <session.v4.jsonl.zstd>          # 指定会话日志
node bin/cost.mjs --json <file>                    # 机器可读输出
node bin/cost.mjs --all                            # 汇总本机会话
node bin/cost.mjs --tree <会话 id>                 # 根会话及其子会话树
```

CLI 与界面共用 `lib/fold.js` 与 `lib/pricing.js`。

## 已知边界

- 会话日志口径：只统计产生 `assistant/message` 的模型调用与 `web_search` / `web_fetch` 工具调用；自动审核、会话标题生成、上下文压缩等辅助调用没有对应会话事件，不计入。
- 插件只读取 `assistant/message` 的 `data.usage`；当前宿主的 `tokenUsage` 投影还会消费 `assistant/attempt` 与流内 `usage`，因此重试失败或中断场景下两者 token 总数可能不同。
- 余额是账户级口径，同一账号其他设备、会话与客户端的消费都会影响差额；比值只作对账参考，不是账单断言。
- 当前内置价目为 2026-11-04 核对结果；价格调整后需使用同步功能追加新段。

## 验证

```bash
node --test "test/**/*.test.js"
node --check lib/index.js
node --check lib/client.js
node --check bin/cost.mjs
```

当前仓库共 7 个测试文件、82 项测试全部通过；完整验证记录与代码依据见 [FACTS.md](FACTS.md)。

## 许可证

MIT
