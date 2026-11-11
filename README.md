# dsh-cost-meter

在 DSH 对话底部的统计条上，紧挨着「上下文占用 / token 统计」两枚胶囊，加第三枚 **¥ 费用**胶囊：
按 DeepSeek 官方**峰谷分时价目**、对**每一次模型调用**分别计价，显示**本回合 / 本会话**花费、
**当前处于高峰还是空闲**（含下次切换时刻），并可与账户余额对账。

## 它解决什么问题

DeepSeek 的账单有三个坑，随便踩一个算出来就是错的：

1. **峰谷分时**：北京时间周一至周五（不含中国法定节假日）09:00–12:00、14:00–18:00 是高峰，
   价钱翻倍；其余时段（含周末与法定节假日全天）是空闲。所以**不能**拿会话总量乘当前费率 ——
   必须按每次调用发生的那一刻取价。
2. **缓存命中/未命中价差 50 倍**：命中输入 0.02 元/百万、未命中 1 元/百万。
   用 `totalTokens × 单价` 会把两个桶混在一起，误差可以到几十倍。
3. **模型响应里没有费用字段**（只有 `usage` 的 token 桶），所以精确金额只能本地推算，
   上游唯一权威的「钱」信号是**账户余额**。

## 它怎么算

| 层 | 位置 | 作用 |
|---|---|---|
| 定价 | `lib/pricing.js` | 价目表分段（`from` 生效日）+ 峰谷判定 + 整数「微分」累加（1 微分 = 1e-8 元，全程无浮点） |
| 折叠 | `lib/fold.js` | 把 durable 会话事件折成费用；语义**镜像**宿主自带的 `tokenUsage` 投影，所以两者的 token 总账天然一致 |
| 投影 | `lib/index.js` | 向 `ctx.sessionProjections` 注册 `sessionCost`，客户端 push 读取，不轮询 |
| 节假日 | `lib/holidays.js` | 从 [holiday-cn](https://github.com/NateScarlet/holiday-cn) 订阅按年放假 JSON，启动后每日刷新 |
| 界面 | `lib/client.js` | `conversation.composer.dock` 的 `cost` 单元（order 2）+ 明细弹层 + 余额对账 |
| 离线 | `bin/cost.mjs` | 不开 App 也能算：`node bin/cost.mjs <session.v4.jsonl.zstd>` |

**这个插件不占模型上下文**：不注册任何 tool、不注入提示词、不往会话日志写事件。
（做成 tool 或 MCP 的话，schema 会进每一轮提示词 —— 这里刻意没有。）

## 一个「对话」其实是多份会话日志

Agent Teams / subagent 每派一个子任务就新建一个独立会话，header 用 `parentSession` 指回来
（本机实测 132 个会话里 81 个是子会话）。所以「这个对话花了多少」= 本会话 + 全部后代。

胶囊显示**合计**，悬停给出 `主会话 ¥X ｜ 子会话 ¥Y`，点开是完整明细（主会话的峰谷/token/模型，
以及每个子会话可展开的同样明细）。

子会话的费用**不重算**，三级降级读取：

| 顺序 | 来源 | 成本 |
|---|---|---|
| 1 | 活的会话 → 实时投影 `sessionProjections.snapshot` | 内存内，0 I/O |
| 2 | 已结束的会话 → 投影检查点 `sessionProjectionCache.cachedSnapshot` | 零 I/O（会话关闭时已写全） |
| 3 | 没有缓存行的老会话 → 冷折叠它自己的日志 | 解压一次（罕见） |

刷新时机：挂载、父会话投影变化（400ms 节流）、父会话 `running` 由 true→false 各一次；
只有「有子会话在跑」时才 5 秒轮询。切到别的对话后**零请求**，本对话的数字冻结在离开时的值，
切回来时从检查点增量补齐（只重放缺失事件）。

独立复算：`node bin/cost.mjs --tree <会话id>` —— 只读日志、不碰投影缓存，两者数字必须一致。
实测 `session-4906b4b0` 的 6 个子会话为 **¥10.20 / 664 次调用**，与另一份独立统计逐位一致。

## 金额口径与官方页面一致

所有金额都按 DeepSeek 平台 Web 的余额显示规则渲染 —— `¥ 1,712.78CNY`：
符号后一个空格、千分位分组、固定两位小数、**向下截断**（平台用 `Big.roundDown`，不是四舍五入）、
零显示 `¥ 0.00CNY`、不足一分显示 `<¥ 0.01CNY`、币种代码紧贴数字。
鼠标悬停在总额上会显示全精度（最多 8 位小数）。

## 节假日为什么是订阅来的

「不含中国法定节假日」这一条必须有当年放假表才能落地，而放假安排每年由国办发文、逐年变化。
硬编码一份必然过期，所以这里接社区维护的订阅源 `NateScarlet/holiday-cn`：

- 地址 `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/<年>.json`，
  `papers` 字段直接给出国办发文链接，可追溯到官方原文；
- 只取 `isOffDay: true` 的日期；调休上班的周六/周日按官方口径仍是周末，本来就空闲，不单独建模；
- 启动后拉一次，之后**每 24 小时**刷新一次，结果落 `$DSH_HOME/cost-meter/holidays.json`；
- **失败是无害的**：内置 2026 表继续生效，弹层里会写明当前用的是内置表还是订阅数据及更新时刻。

夹具测试把订阅源的真实 2026 数据与内置表逐日比对（33 天完全一致），表漂了会直接红。

## 余额对账（价格调整与活动的唯一手段）

模型响应里没有费用，所以「价格变了 / 有活动」这件事只能靠两条独立信号发现：

1. **余额差分**：弹层里点「读余额」，比较 `Δ余额` 与 `Δ本地推算`，给出比值。
   比值 ≈ 1 说明价目对得上；明显偏离（比如 0.5× 或 2×）说明价目表陈旧、有折扣，或有未计入的费用。
   余额是**账户级**的（网页版、其它会话、其它客户端都会算进差值），所以它是核对入口、不是断言。
2. **显式同步价目**：官方没有计价 API，但有给复制用的
   [`pricing.md`](https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md)。
   弹层里「检查价目更新」会拉取它、解析、给出 diff，确认后**追加一个新段**并落盘到
   `$DSH_HOME/cost-meter/pricing.json`。只影响之后的调用 —— 已发生的调用仍按当时的价格计，
   历史金额不会跳变。

> 不做后台静默抓取：页面改版时静默失败比手动点一下危险得多。解析器用真实抓下来的
> `test/fixtures/pricing.zh.md` 做夹具测试，解析失败一律抛错并保留旧表。

## 同类项目与借鉴

做之前先扫了一遍已开源的同类实现，明确抄了什么、没抄什么：

| 项目 | 借鉴 | 没抄及原因 |
|---|---|---|
| [ccusage](https://github.com/ccusage/ccusage) | 离线 CLI 与界面共用同一份折叠逻辑，所以 CLI 能证伪界面（`bin/cost.mjs`） | 它的 5 小时计费块是 Anthropic 订阅制的概念，DeepSeek 按 token 计费不适用 |
| [dsh-cost-gauge](https://github.com/wjingshan/dsh-cost-gauge) | **本回合花费**（`turn/start` 归零重算、同一 `priceAt` 路径）；**高峰/空闲实时指示**；Electron 拖动热区里的 `fixed` 元素必须声明 `-webkit-app-region:no-drag` | 浮动表盘/贴边吸附是另一套交互，放这里会喧宾夺主 |
| [dsh-usage-monitor](https://github.com/Dekurri/dsh-usage-monitor) | **「三种口径不要相加」** —— 会话日志漏掉自动审核/标题/压缩/联网搜索等辅助调用，平台账单必然更高；余额差法在区间内有充值时不可信 | 它自建按天复式账本 + 11 个板块面板，规模远超「一枚胶囊」，这里只保留两采样点对账 |
| [dsh-deepseek-cost-live](https://github.com/xtd1145/dsh-deepseek-cost-live) | 余额失败时保留上次成功数据并标记 stale；历史重扫 | 它用 API Key 直连 `/user/balance`，而 DSH 账户体系下走 `ctx.deepseekAccount` 更稳且不碰凭据 |

## 实现上踩过的两个坑

写在这里是因为它们都不是「代码写错」，而是平台契约的陷阱，换个插件同样会踩：

1. **`ctx.interval` / `ctx.timeout` 是 timer 服务混入的方法**，访问它必须先声明
   `inject: ['timer']`，否则直接抛 `cannot get property "timer" without inject`。
   如果这行排在 `apply` 的早期，后面的初始化全部不执行 —— 表现为插件「装上了但什么都不工作」。
   修法：**必需的东西先注册**（投影、RPC），可选增强包在 `try/catch` 里；定时器改用宿主自带的
   `setInterval` + `ctx.effect` 清理，不为一个 24 小时任务引入服务硬依赖。
2. **抬 `stateVersion` 会连坐**：`dsh-session-projection` 的 `restore()` 对「检查点缺行或
   版本不符」是 `throw`（只在 `baseSeq = 0` 时才允许 refold），所以抬版本等于让每个已有会话的
   冷读报错、投影整条消失。修法：能靠 `stateSchema.parse` 补默认值的增量字段就不抬版本
   （本插件就是这么做的）；真要抬，必须同时清空
   `$DSH_HOME/storages/session_projcache/sessions/`（纯派生缓存，删了会 refold）。
3. 诊断入口：`$DSH_HOME/cost-meter/diag.log` 记录每次投影注册的结果与路径，
   RPC 的 `debug` 方法回读同样的状态 —— 桌面端读不到宿主 stdout，这类问题必须留可读证据。

## 已知边界

- **三种口径不要相加**：本插件是**会话日志口径**，只统计产生 `assistant/message` 的模型调用。
  自动审核、会话标题生成、上下文压缩、联网搜索等辅助调用真实计费但不产生会话事件；
  开放平台账单还是**账户级**的（同账号其它设备/Key 也算）。所以「本会话 ¥X」≠「这段时间账单多了 ¥X」。
- **只计 provider 上报的 usage**：被中断或没有 usage 的调用只计数不计费（弹层会写明次数）。
  这是刻意的 —— 不猜没被上报的 token。
- **节假日**：内置 2026 表（国办发明电〔2025〕7 号）作为离线兜底；联网时以订阅源为准。
  订阅源停更时不会崩，只是表会停在最后一次成功的那份。
- **CNY 与 USD 是两套区域价目，不是汇率换算**。当前价目表是人民币，币种随余额钱包的
  `currency` 判定。
- **网页工具按调用次数估算**：`web_search` / `web_fetch` 每次算 1 次请求（5 元/千次起，
  北京时间 2026-11-01 00:00 起计费）。

## 验证

```bash
node --test test/                      # 50 个断言：价目、峰谷边界、节假日、折叠语义、解析器、金额一致性
node bin/cost.mjs --all                # 汇总本机全部会话
node bin/cost.mjs <某个.session.v4.jsonl.zstd>
```

交叉验证过的一条硬证据：对某个历史会话，宿主的 `sessionCost` 投影缓存（检查点 seq 679）
与离线脚本对同一 seq 截断的折叠结果**逐位相同**（86,669,280 微分）。
