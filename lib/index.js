/**
 * dsh-cost-meter —— host 半边。
 *
 * 两件事，都不碰模型上下文（不注册工具、不注入提示词、不往会话日志写事件）：
 *
 *  1. **费用投影**：向 `ctx.sessionProjections` 注册 `sessionCost` 单元，把 durable
 *     会话事件折成「本会话花了多少」。折叠语义与宿主自带的 `tokenUsage` 完全一致
 *     （见 `lib/fold.js`），所以费用和「用量」胶囊的 token 总账天然对得上。
 *     投影是 push 的：客户端 `useProjection('sessionCost')` 直接读，不需要轮询。
 *
 *  2. **对账 RPC**：`POST /api/cost-meter/rpc`，给客户端提供两件只有 host 才能做的事：
 *     读账户余额（`ctx.deepseekAccount`）、读当前价目元信息。余额是上游唯一权威的
 *     「钱」信号 —— 模型响应里没有任何费用字段，所以本地推算只能靠余额差分核对。
 *
 * 为什么用 HTTP 路由而不是 typert `@Remote`：与 `dsh-session-delete` 同一套理由 ——
 * profile 安装的第三方包不依赖宿主的生成式 Remote 契约，路由是稳定的既有 seam。
 *
 * @module dsh-cost-meter
 */

import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import { createCostState, applyCostEvent, applySearchEvent, viewCostState } from './fold.js';
import { PRICING, formatMoney, periodNow, shanghaiParts } from './pricing.js';
import { buildDescendants, summarizeChildren } from './tree.js';
import { holidayUrl, mergeHolidays, parseHolidayYear } from './holidays.js';
import { PRICING_MARKDOWN_URL, diffAgainstSegment, parsePricingMarkdown, segmentFromParsed } from './pricing-sync.js';

/** 客户端与 host 共用的 RPC 路径。 */
export const RPC_PATH = '/api/cost-meter/rpc';

/** 请求体上限：只传一个语言标记，8 KiB 足够。 */
const MAX_BODY_BYTES = 8 * 1024;

/** 按次计费的网页工具（DeepSeek 从北京时间 2026-11-01 00:00 起按 5 元/千次计费）。 */
export const SEARCH_TOOLS = new Set(['web_search', 'web_fetch']);

/** 官方价目（CNY 版）的 markdown 版本。 */
const PRICING_URL = PRICING_MARKDOWN_URL;

/** 同步下来的价目段存放位置（与 DSH 的 home 约定一致）。 */
function pricingStorePath() {
  const configured = process.env.DSH_HOME;
  const home = typeof configured === 'string' && configured !== '' ? configured : join(homedir(), '.dsh');
  return join(home, 'cost-meter', 'pricing.json');
}

/**
 * 把已持久化的价目段并回内存表。
 *
 * 只并入 `from` 还没出现过的段：重复加载是幂等的，也不会打乱已有顺序。
 * @returns 并入的段数。
 */
export async function loadStoredSegments(table = PRICING) {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(pricingStorePath(), 'utf8'));
  } catch {
    return 0;
  }
  const extra = Array.isArray(parsed?.segments) ? parsed.segments : [];
  let added = 0;
  for (const segment of extra) {
    if (typeof segment?.from !== 'string' || table.segments.some((item) => item.from === segment.from)) continue;
    table.segments.push(segment);
    added += 1;
  }
  table.segments.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  return added;
}

/** 投影注册状态（给 RPC `debug` 与诊断日志用）。 */
let projectionState = { registered: false, via: 'none', at: 0, error: null };

/**
 * 追加一条诊断记录到 `$DSH_HOME/cost-meter/diag.log`。
 *
 * 宿主日志在桌面端不好读，而「投影没注册上」这种问题必须留下可读证据，
 * 否则只能靠猜。行数不重要，一次启动几行。
 */
function diag(message) {
  try {
    const configured = process.env.DSH_HOME;
    const home = typeof configured === 'string' && configured !== '' ? configured : join(homedir(), '.dsh');
    const path = join(home, 'cost-meter', 'diag.log');
    mkdir(dirname(path), { recursive: true })
      .then(() => writeFile(path, `${new Date().toISOString()} ${message}\n`, { flag: 'a' }))
      .catch(() => {});
  } catch {
    /* 诊断本身绝不抛错 */
  }
}

/** 订阅到的节假日来源信息（给 UI 显示新鲜度）。 */
let holidayState = { source: null, fetchedAt: 0, years: [] };

/** 节假日订阅的持久化位置。 */
function holidayStorePath() {
  const configured = process.env.DSH_HOME;
  const home = typeof configured === 'string' && configured !== '' ? configured : join(homedir(), '.dsh');
  return join(home, 'cost-meter', 'holidays.json');
}

/**
 * 把一批放假日期并进当前价目段。
 *
 * 只改**当前段**：历史段保留它当时用的那张表，否则改一次订阅就会重写历史判定。
 * @param days - 放假日期数组。
 */
function applyHolidays(days) {
  if (!Array.isArray(days) || days.length === 0) return;
  const segment = PRICING.segments.at(-1);
  PRICING.segments[PRICING.segments.length - 1] = { ...segment, holidays: days };
}

/** 启动时把上次订阅到的节假日并回内存表。 */
export async function loadStoredHolidays() {
  let parsed;
  try {
    parsed = JSON.parse(await readFile(holidayStorePath(), 'utf8'));
  } catch {
    return false;
  }
  const years = Array.isArray(parsed?.years) ? parsed.years : [];
  const days = mergeHolidays(years.map((item) => ({ year: item.year, days: Array.isArray(item.days) ? item.days : [] })));
  if (days.length === 0) return false;
  applyHolidays(days);
  holidayState = { source: parsed.source ?? null, fetchedAt: parsed.fetchedAt ?? 0, years: years.map((item) => item.year) };
  return true;
}

/** 拉一年的放假数据；没有发布的年份（404）视为没有，不当作失败。 */
async function fetchHolidayYear(year) {
  const response = await fetch(holidayUrl(year), { signal: AbortSignal.timeout(15000) });
  if (response.status === 404) return undefined;
  if (!response.ok) throw new Error(`拉取 ${year} 年放假安排失败：HTTP ${response.status}`);
  return parseHolidayYear(await response.text(), year);
}

/**
 * 从订阅源刷新节假日（启动时跑一次，之后每天一次）。
 *
 * 失败是**无害**的：内置表继续生效，UI 上只会显示订阅数据是旧的或没有。
 * @param options - `{ logger }`。
 * @returns 是否刷新成功。
 */
export async function refreshHolidays({ logger } = {}) {
  const { year } = shanghaiParts(Date.now());
  const results = [];
  for (const target of [year, year + 1]) {
    try {
      const parsed = await fetchHolidayYear(target);
      if (parsed !== undefined) results.push(parsed);
    } catch (error) {
      if (target === year) throw error;
      // 下一年通常还没发布，失败无所谓
    }
  }
  if (results.length === 0) throw new Error('订阅源没有可用年份');
  const days = mergeHolidays(results);
  applyHolidays(days);
  holidayState = {
    source: holidayUrl(year),
    fetchedAt: Date.now(),
    years: results.map((item) => item.year),
    papers: results.flatMap((item) => item.papers ?? []),
  };
  const path = holidayStorePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ ...holidayState, years: results }, null, 2)}\n`, 'utf8');
  logger?.info?.(`cost-meter: 节假日已刷新（${results.map((item) => item.year).join('/')}，共 ${days.length} 天）`);
  return true;
}

/** 持久化附加价目段（只写「非内置」的那些）。 */
async function storeSegments(builtInFrom) {
  const segments = PRICING.segments.filter((segment) => segment.from !== builtInFrom);
  const path = pricingStorePath();
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify({ segments }, null, 2)}\n`, 'utf8');
  return path;
}

/**
 * 投影状态/视图的校验器。
 *
 * 投影注册表只调 `parse()`，不要求任何具体校验库；这里做成**归一化**而不是抛错：
 * 缓存里的旧形状（stateVersion 变更后）直接回落到初始状态，绝不让一份陈旧缓存
 * 把整条会话的费用打崩。
 */
const normalizeCostState = {
  parse(value) {
    if (value === null || typeof value !== 'object') return createCostState();
    if (!Number.isFinite(value.microFen) || typeof value.tokens !== 'object' || value.tokens === null) {
      return createCostState();
    }
    // 后加的字段就地补默认值：这样旧检查点仍可用，不必为了一个可选字段升级
    // stateVersion —— 而升级 stateVersion 会让宿主的投影注册表在「从检查点恢复」
    // 时直接抛错（它只在 baseSeq=0 时才允许 refold），等于把整条会话读崩。
    if (typeof value.turn !== 'object' || value.turn === null || !Number.isFinite(value.turn.microFen)) {
      return { ...value, turn: { id: 0, microFen: 0 } };
    }
    return value;
  },
};

/** wire 视图是纯 JSON，直接放行（`viewCostState` 保证形状）。 */
const passthroughView = { parse: (value) => value };

/**
 * 费用投影单元。
 *
 * `stateVersion` 必须在状态字段或折叠语义变化时 +1：宿主的投影缓存按它判断兼容性。
 */
export const costProjection = {
  key: 'sessionCost',
  // 2：状态新增了「本回合费用」。注意这个数字的代价 —— 抬 stateVersion 会让**所有**
  // 已落盘的检查点行失效，而 dsh-session-projection 的 restore() 对「行不见/版本不符」
  // 是 `throw`（只在 baseSeq=0 时才允许 refold），于是每个会话的冷读都会报错、投影整条消失。
  // 所以：**能靠 stateSchema 补默认值的增量字段，就不要抬 stateVersion**（本文件的
  // stateSchema 已经这么做了）；真要抬，必须同时清空
  // `$DSH_HOME/storages/session_projcache/sessions/`（纯派生缓存，删了会 refold）。
  stateVersion: 2,
  stateSchema: normalizeCostState,
  init: () => createCostState(),
  apply: (state, event) => {
    if (event?.type === 'tool/call' && SEARCH_TOOLS.has(event.data?.name)) {
      return applySearchEvent(state, 1);
    }
    return applyCostEvent(state, event);
  },
  wire: { viewSchema: passthroughView, view: viewCostState },
};

/** 回环 Host 判定（与 dsh-client-connection 同款：只认 localhost / [::1] / 四段 127.x）。 */
function isLoopbackHostname(hostname) {
  if (hostname === 'localhost' || hostname === '[::1]') return true;
  const parts = hostname.split('.');
  return parts.length === 4 && parts[0] === '127' && parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
}

/** 无 Connection 时的最小栅栏：Host 必须是回环，且已附带 Origin 时须同源。 */
function localOnly(headers) {
  const host = headers.host;
  if (typeof host !== 'string') return false;
  let authority;
  try {
    authority = new URL(`http://${host}`);
  } catch {
    return false;
  }
  if (!isLoopbackHostname(authority.hostname)) return false;
  const origin = headers.origin;
  if (typeof origin !== 'string') return true;
  try {
    return new URL(origin).host === authority.host;
  } catch {
    return false;
  }
}

/** 子会话树的缓存时长：pill 每次投影变化都会问一次，缓存挡住抖动。 */
const TREE_TTL_MS = 3000;
/** 子会话树的内存缓存（按根会话 id），最多留 32 个根。 */
const treeCache = new Map();

/**
 * 读一个会话已算好的费用。
 *
 * 三级降级，绝大多数情况停在第一级或第二级：
 *  1. **活的会话** → 直接读实时投影（内存内，0 I/O）；
 *  2. **已结束的会话** → 读投影检查点行（`cachedSnapshot` 零 I/O，会话关闭时已写全）；
 *  3. 没有缓存行（老会话）→ 冷折叠它自己的日志（最贵，尽量不走到）。
 *
 * @param ctx - host 上下文。
 * @param id - 会话 id。
 * @param header - 该会话的 header（`cachedSnapshot` 的身份见证）。
 * @returns `{ view, running, source }`。
 */
async function readSessionCost(ctx, id, header) {
  const isRunning = ctx.get('agents')?.get?.(id) !== undefined;

  const live = ctx.get('sessions')?.get?.(id);
  const projections = ctx.get('sessionProjections');
  if (live !== undefined && typeof projections?.snapshot === 'function') {
    try {
      const value = projections.snapshot(live)?.values?.sessionCost;
      if (value !== undefined) return { view: value, running: isRunning, source: 'live' };
    } catch {
      /* 落到检查点 */
    }
  }

  const cache = ctx.get('sessionProjectionCache');
  if (header !== undefined && typeof cache?.cachedSnapshot === 'function') {
    try {
      const value = cache.cachedSnapshot(header, ['sessionCost'])?.values?.sessionCost;
      if (value !== undefined) return { view: value, running: isRunning, source: 'cache' };
    } catch {
      /* 落到冷折叠 */
    }
  }

  const persistence = ctx.get('sessionPersistence');
  if (persistence === undefined || typeof persistence.open !== 'function') {
    return { view: undefined, running: isRunning, source: 'unavailable' };
  }
  const handle = await persistence.open(id, 'read');
  try {
    const read = await handle.read();
    const inherited = Number(handle.inheritedEventCount ?? 0);
    let state = createCostState();
    for (const event of read?.events ?? []) {
      if (typeof event?.seq === 'number' && event.seq < inherited) continue;
      state = event?.type === 'tool/call' && SEARCH_TOOLS.has(event.data?.name) ? applySearchEvent(state, 1) : applyCostEvent(state, event);
    }
    return { view: viewCostState(state), running: isRunning, source: 'cold' };
  } finally {
    await handle.close?.();
  }
}

/**
 * 构造 RPC 方法表。
 * @param ctx - host 插件上下文。
 * @returns `{ [method]: (args) => Promise<unknown> }`。
 */
export function createMethods(ctx) {
  /** 账户服务是可选依赖：没装/未登录时返回可解释的状态，而不是抛 500。 */
  const account = () => ctx.get('deepseekAccount');

  /**
   * 读账户余额（上游唯一权威的「钱」信号）。
   * @param args - `{ locale? }`。
   * @returns 钱包数组、赠金钱包、平台用量页链接。
   */
  async function balance(args = {}) {
    const service = account();
    if (service === undefined) throw new Error('账户服务不可用（未组合 deepseek-account）');
    const state = await service.getState();
    const client = {
      version: '0.1.0',
      locale: typeof args.locale === 'string' && args.locale !== '' ? args.locale : 'zh-CN',
      timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60,
    };
    const details = await service.getBalance(client);
    const links = state?.links ?? {};
    if (details === null) {
      return { signedIn: false, wallets: [], bonusWallets: [], usageUrl: links.usageUrl ?? null, at: Date.now() };
    }
    if (details.status !== 'ready') throw new Error('余额查询被平台拒绝');
    return {
      signedIn: true,
      wallets: details.value,
      bonusWallets: details.bonusWallets,
      usageUrl: links.usageUrl ?? null,
      at: Date.now(),
    };
  }

  /** 当前价目元信息：客户端用它显示「按哪份价目算的、什么时候核对的」。 */
  function status() {
    const segment = PRICING.segments.at(-1);
    const period = periodNow(Date.now(), segment);
    return {
      currency: PRICING.currency,
      peakWindows: PRICING.peakWindows,
      peakMultiplier: PRICING.peakMultiplier,
      segments: PRICING.segments.map((item) => ({
        from: item.from,
        note: item.note,
        source: item.source,
        verifiedAt: item.verifiedAt,
        models: Object.keys(item.models),
      })),
      current: {
        from: segment.from,
        note: segment.note,
        source: segment.source,
        verifiedAt: segment.verifiedAt,
        models: Object.keys(segment.models),
        holidays: segment.holidays.length,
        peakMultiplier: segment.peakMultiplier ?? PRICING.peakMultiplier,
      },
      period: {
        peak: period.peak,
        reason: period.reason,
        nextSwitchAt: period.nextSwitchAt ?? null,
        nextSwitchPeak: period.nextSwitchPeak ?? null,
      },
      holidays: {
        count: segment.holidays?.length ?? 0,
        source: holidayState.source,
        fetchedAt: holidayState.fetchedAt,
        years: holidayState.years,
      },
    };
  }

  /**
   * 检查（并可应用）官方价目表的变更。
   *
   * 这是「价格调整/活动」的显式入口：官方没有计价 API，只有这份给复制用的 markdown。
   * 不申请后台自动抓取 —— 页面改版时静默失败比手动点一下危险得多。
   *
   * @param args - `{ apply?: boolean }`；`apply` 为 true 时把新段并进表并落盘。
   * @returns `{ changed, changes, applied, fetchedAt, current }`。
   */
  async function syncPricing(args = {}) {
    const response = await fetch(PRICING_URL, { signal: AbortSignal.timeout(15000), headers: { accept: 'text/markdown' } });
    if (!response.ok) throw new Error(`拉取官方价目失败：HTTP ${response.status}`);
    const text = await response.text();
    const parsed = parsePricingMarkdown(text);
    const current = PRICING.segments.at(-1);
    const diff = diffAgainstSegment(current, parsed);
    const fetchedAt = Date.now();
    if (!diff.changed || args.apply !== true) {
      return { changed: diff.changed, changes: diff.changes, applied: false, fetchedAt, current: status().current };
    }
    const { date } = shanghaiParts(fetchedAt);
    const segment = segmentFromParsed(parsed, {
      from: date,
      note: `${current.note}（${date} 同步）`,
      source: PRICING_URL,
      verifiedAt: date,
      // 节假日表沿用上一段：官方价目页不含放假安排，跨年时需要单独补
      holidays: current.holidays ?? [],
    });
    PRICING.segments.push(segment);
    await storeSegments(PRICING.segments[0].from);
    return { changed: true, changes: diff.changes, applied: true, fetchedAt, current: status().current };
  }

  /**
   * 本会话 + 全部后代会话的费用树。
   *
   * 「一个对话花了多少」在磁盘上是多条日志：Agent Teams / subagent 每派一个子任务
   * 就新建一个会话（header.parentSession 指回来）。这里把整棵树汇总出来，
   * 子会话的费用优先直接读它自己的投影（活的或检查点），不重算。
   *
   * @param args - `{ sessionId }`。
   * @returns `{ sessionId, children[], childrenMicroFen, childrenYuan, childrenCount, childrenCalls, runningCount, fetchedAt }`。
   */
  async function costTree(args = {}) {
    const sessionId = typeof args.sessionId === 'string' ? args.sessionId : '';
    if (sessionId === '') throw new Error('缺少 sessionId');
    const cached = treeCache.get(sessionId);
    if (cached !== undefined && Date.now() - cached.at < TREE_TTL_MS) return cached.value;

    const persistence = ctx.get('sessionPersistence');
    if (persistence === undefined || typeof persistence.list !== 'function') throw new Error('会话持久化服务不可用');
    const snapshots = await persistence.list();
    const descendants = buildDescendants(snapshots, sessionId);

    const children = [];
    for (const descendant of descendants) {
      const { view, running, source } = await readSessionCost(ctx, descendant.id, descendant.header);
      children.push({
        id: descendant.id,
        parentId: descendant.parentId,
        depth: descendant.depth,
        createdAt: descendant.header.createdAt ?? 0,
        running,
        source,
        microFen: Number(view?.microFen ?? 0),
        yuan: view?.yuan ?? '—',
        calls: Number(view?.pricedCalls ?? 0),
        peakYuan: view?.peakYuan ?? '—',
        offPeakYuan: view?.offPeakYuan ?? '—',
        turnYuan: view?.turnYuan ?? '—',
        tokens: view?.tokens ?? { uncached: 0, cacheRead: 0, output: 0 },
        models: Array.isArray(view?.models) ? view.models : [],
      });
    }
    const summary = summarizeChildren(children);
    const value = {
      sessionId,
      children,
      childrenMicroFen: summary.microFen,
      childrenYuan: formatMoney(summary.microFen),
      childrenCount: summary.count,
      childrenCalls: summary.calls,
      runningCount: summary.running,
      fetchedAt: Date.now(),
    };
    if (treeCache.size > 32) treeCache.clear();
    treeCache.set(sessionId, { at: Date.now(), value });
    diag(
      `costTree session=${sessionId} children=${summary.count} sources=${JSON.stringify(
        children.reduce((acc, child) => ({ ...acc, [child.source]: (acc[child.source] ?? 0) + 1 }), {}),
      )} running=${summary.running}`,
    );
    return value;
  }

  /**
   * 客户端环境上报（portal 是否可用、视口尺寸）。
   *
   * 桌面端读不到浏览器控制台，浮层定位这类问题只能靠它落一条可读证据。
   * @param args - 客户端算出来的环境事实。
   * @returns 确认收到。
   */
  function clientProbe(args = {}) {
    const facts = {
      portal: args.portal === true,
      vw: Number(args.vw ?? 0),
      vh: Number(args.vh ?? 0),
      dpr: Number(args.dpr ?? 0),
    };
    diag(`clientProbe ${JSON.stringify(facts)}`);
    return { ok: true };
  }

  /** 诊断信息：投影是否注册、价目段、节假日来源。 */
  function debug() {
    const segment = PRICING.segments.at(-1);
    return {
      projection: projectionState,
      projectionKey: costProjection.key,
      stateVersion: costProjection.stateVersion,
      segments: PRICING.segments.length,
      holidays: { count: segment.holidays?.length ?? 0, years: holidayState.years, fetchedAt: holidayState.fetchedAt },
    };
  }

  /** 手动刷新节假日订阅。 */
  async function syncHolidays() {
    await refreshHolidays({ logger: ctx.logger });
    return status().holidays;
  }

  return { balance, status, syncPricing, syncHolidays, costTree, clientProbe, debug };
}

/**
 * 注册 RPC 路由。`webServer` 的就绪时机可能晚于插件 apply，所以失败时监听
 * `internal/service` 重试一次（与 dsh-session-delete 同款）。
 */
export function registerRpcSurface({ ctx, methods, logger }) {
  let dispose;
  let attached = false;

  const json = (status, body) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });

  function fence(headers) {
    const connection = ctx.get('connection');
    if (connection !== undefined && typeof connection.requestRejection === 'function') {
      return connection.requestRejection({ headers });
    }
    return localOnly(headers) ? undefined : 403;
  }

  async function handleFetch(request) {
    if (request.method !== 'POST') return json(405, { ok: false, error: 'method not allowed' });
    const contentType = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
    if (contentType !== 'application/json') return json(415, { ok: false, error: 'content-type 必须是 application/json' });
    try {
      const text = await request.text();
      const body = text === '' ? {} : JSON.parse(text);
      const method = body?.method;
      const handler = typeof method === 'string' && Object.hasOwn(methods, method) ? methods[method] : undefined;
      if (handler === undefined) return json(400, { ok: false, error: `未知方法 ${JSON.stringify(method)}` });
      return json(200, { ok: true, value: await handler(body.args ?? {}) });
    } catch (error) {
      return json(200, { ok: false, error: String(error?.message ?? error) });
    }
  }

  function register() {
    if (attached) return;
    const webServer = ctx.get('webServer') ?? ctx.get('httpServer');
    if (webServer === undefined || typeof webServer.register !== 'function') return;
    dispose = webServer.register({
      kind: 'exact',
      path: RPC_PATH,
      handler: async (req, res) => {
        try {
          const rejection = fence(req.headers);
          if (rejection !== undefined) {
            res.writeHead(rejection);
            res.end(rejection === 401 ? 'unauthorized' : 'forbidden');
            return;
          }
          if ((req.method ?? '').toUpperCase() !== 'POST') {
            res.writeHead(405);
            res.end();
            return;
          }
          const chunks = [];
          let size = 0;
          for await (const chunk of req) {
            size += chunk.length;
            if (size > MAX_BODY_BYTES) {
              res.writeHead(413);
              res.end();
              return;
            }
            chunks.push(chunk);
          }
          const url = new URL(req.url ?? RPC_PATH, 'http://dsh.internal');
          const headers = Object.fromEntries(Object.entries(req.headers).filter(([, value]) => typeof value === 'string'));
          const request = new Request(url, { method: 'POST', headers, body: Buffer.concat(chunks) });
          const response = await handleFetch(request);
          res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
          res.end(await response.text());
        } catch (error) {
          logger?.warn?.(`cost-meter: RPC 处理失败：${String(error?.message ?? error)}`);
          try {
            res.writeHead(500);
            res.end('internal error');
          } catch {
            /* 响应已经开始，改不了状态码 */
          }
        }
      },
    });
    attached = true;
  }

  function safeRegister() {
    try {
      register();
    } catch (error) {
      logger?.warn?.(`cost-meter: 注册 RPC 路由失败：${String(error?.message ?? error)}`);
    }
  }

  safeRegister();
  if (!attached) {
    ctx.on('internal/service', (serviceName) => {
      if (serviceName === 'webServer' || serviceName === 'httpServer') safeRegister();
    });
  }

  return () => {
    try {
      dispose?.();
    } catch (error) {
      logger?.warn?.(`cost-meter: 撤销 RPC 路由失败：${String(error?.message ?? error)}`);
    }
    dispose = undefined;
    attached = false;
  };
}

export const name = 'cost-meter';

/**
 * 插件入口（同步：async apply 的 Promise 不被 Cordis 当启动工作）。
 * @param ctx - 插件上下文。
 */
export function apply(ctx) {
  const logger = ctx.logger;

  // 顺序有讲究：**先注册必需的东西**（投影、RPC），再做可选的外部数据刷新。
  // 之前的顺序把节假日定时器放在前面，而 `ctx.interval` 是 timer 服务混入的方法，
  // 没声明 `inject: ['timer']` 时访问它直接抛 `cannot get property "timer" without inject`
  // —— apply 当场中断，后面的投影注册一次都没跑到，客户端从此看不到胶囊。
  // 教训：可选功能出问题，不能连累核心路径。

  /**
   * 注册费用投影。
   *
   * effect 建在**外层 ctx** 上（`ctx.inject` 回调给的依赖作用域是临时的，回调结束效果
   * 就被回收，投影会注册完立刻消失）；并且 `ctx.inject` 与 `internal/service` 两路都挂上，
   * 谁先就绪谁生效。
   */
  const tryRegisterProjection = (via) => {
    if (projectionState.registered) return true;
    const projections = ctx.get('sessionProjections');
    if (projections === undefined || typeof projections.register !== 'function') {
      diag(`register-skip via=${via} reason=sessionProjections-unavailable`);
      return false;
    }
    try {
      ctx.effect(() => projections.register(costProjection), 'cost-meter: sessionCost projection');
      projectionState = { registered: true, via, at: Date.now(), error: null };
      diag(`register-ok via=${via} key=${costProjection.key} v=${costProjection.stateVersion}`);
      return true;
    } catch (error) {
      projectionState = { registered: false, via, at: Date.now(), error: String(error?.message ?? error) };
      diag(`register-fail via=${via} error=${String(error?.message ?? error)}`);
      logger?.warn?.(`cost-meter: 注册费用投影失败：${String(error?.message ?? error)}`);
      return false;
    }
  };

  if (!tryRegisterProjection('apply')) {
    if (typeof ctx.inject === 'function') {
      try {
        ctx.inject(['sessionProjections'], () => tryRegisterProjection('inject'));
      } catch (error) {
        diag(`inject-call-failed error=${String(error?.message ?? error)}`);
      }
    }
    ctx.on('internal/service', (serviceName) => {
      if (serviceName === 'sessionProjections') tryRegisterProjection('internal/service');
    });
  }

  const disposeRoute = registerRpcSurface({ ctx, methods: createMethods(ctx), logger });
  ctx.effect(() => disposeRoute, 'cost-meter: rpc route');

  // ── 以下都是可选增强：任何一行失败都不影响上面的投影与 RPC ──────────────────
  try {
    loadStoredHolidays().then(
      (loaded) => {
        if (loaded) logger?.info?.('cost-meter: 已并入上次订阅的节假日');
      },
      (error) => logger?.warn?.(`cost-meter: 读取已存节假日失败：${String(error?.message ?? error)}`),
    );

    loadStoredSegments().then(
      (added) => {
        if (added > 0) logger?.info?.(`cost-meter: 已并入 ${added} 段同步价目`);
      },
      (error) => logger?.warn?.(`cost-meter: 读取已存价目失败：${String(error?.message ?? error)}`),
    );

    const runHolidayRefresh = () => {
      refreshHolidays({ logger }).catch((error) => logger?.warn?.(`cost-meter: 节假日刷新失败：${String(error?.message ?? error)}`));
    };
    runHolidayRefresh();
    // 用宿主自带的 setInterval 而不是 `ctx.interval`：后者是 timer 服务混入的方法，
    // 访问它需要显式 inject，为一个 24 小时定时器引入硬依赖不值得。
    ctx.effect(() => {
      const handle = setInterval(runHolidayRefresh, 24 * 60 * 60 * 1000);
      handle.unref?.();
      return () => clearInterval(handle);
    }, 'cost-meter: holiday refresh timer');
    diag('apply-ok');
  } catch (error) {
    diag(`optional-init-failed error=${String(error?.message ?? error)}`);
    logger?.warn?.(`cost-meter: 可选初始化失败：${String(error?.message ?? error)}`);
  }
}
