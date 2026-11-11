#!/usr/bin/env node
/**
 * 离线费用重放：读一份 durable 会话日志（`.v4.jsonl.zstd` 或明文 `.jsonl`），
 * 按同样的折叠与定价规则算出这个会话花了多少钱。
 *
 * 它的用途有两个，都不是「顺便提供」：
 *  1. **验收**：它和插件用的是同一份 `lib/fold.js`，所以插件显示的金额必须与这里逐位一致；
 *     两者不一致就是插件接错了数据源。
 *  2. **兜底**：插件没装、装坏了、或想核对历史会话时，不必开 App 也能算。
 *
 * 用法：
 *   node bin/cost.mjs                      # 算当前目录所属的最近一个会话
 *   node bin/cost.mjs <session.v4.jsonl.zstd>
 *   node bin/cost.mjs --json <file>        # 输出机器可读结果
 *   node bin/cost.mjs --all                # 汇总本机全部会话
 */

import { createReadStream } from 'node:fs';
import { readFile, readdir, stat } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createZstdDecompress, zstdDecompressSync } from 'node:zlib';

import { createCostState, applyCostEvent, applySearchEvent, viewCostState } from '../lib/fold.js';
import { buildDescendants, summarizeChildren } from '../lib/tree.js';
import { PRICING, formatMoney, formatMoneyExact } from '../lib/pricing.js';

/** 按次计费的网页工具（DeepSeek 从北京时间 2026-11-01 00:00 起计费）。 */
const SEARCH_TOOLS = new Set(['web_search', 'web_fetch']);

/**
 * 读并解压一份会话日志。
 * @param path - 文件路径。
 * @returns 事件对象数组。
 */
export async function loadEvents(path) {
  const raw = await readFile(path);
  const text = path.endsWith('.zstd') ? zstdDecompressSync(raw).toString('utf8') : raw.toString('utf8');
  const events = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      events.push(JSON.parse(line));
    } catch {
      // 日志尾部可能被截断：跳过坏行，不让一份历史文件整体失败
    }
  }
  return events;
}

/**
 * 折叠一份事件的费用。
 * @param events - 会话事件。
 * @param table - 价目表。
 * @returns `{ state, view, header }`。
 */
export function foldEvents(events, table = PRICING) {
  let state = createCostState();
  let header;
  let searchCalls = 0;
  for (const event of events) {
    if (event.type === 'session') {
      header = event;
      continue;
    }
    if (event.type === 'tool/call' && SEARCH_TOOLS.has(event.data?.name)) searchCalls += 1;
    state = applyCostEvent(state, event, table);
  }
  if (searchCalls > 0) state = applySearchEvent(state, searchCalls, table);
  return { state, view: viewCostState(state), header };
}

/**
 * 只读出一份会话日志的首行（header）。
 *
 * 全量解压 100 多份日志只为拿 header 太浪费，这里流式解压到第一个换行就停。
 * @param path - 会话日志路径。
 * @returns 首行文本；读不到时返回空串。
 */
export async function readFirstLine(path) {
  if (!path.endsWith('.zstd')) {
    const text = await readFile(path, 'utf8');
    return text.slice(0, text.indexOf('\n') === -1 ? text.length : text.indexOf('\n'));
  }
  return new Promise((resolve) => {
    const source = createReadStream(path, { highWaterMark: 64 * 1024 });
    const unzip = createZstdDecompress();
    let buffer = '';
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      source.destroy();
      unzip.destroy();
      resolve(value);
    };
    unzip.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      const index = buffer.indexOf('\n');
      if (index !== -1) finish(buffer.slice(0, index));
      if (buffer.length > 4 * 1024 * 1024) finish('');
    });
    unzip.on('error', () => finish(''));
    unzip.on('end', () => finish(buffer));
    source.on('error', () => finish(''));
    source.pipe(unzip);
  });
}

/** 本机会话根目录（遵循 DSH_HOME 约定）。 */
function sessionsRoot() {
  const configured = process.env.DSH_HOME;
  const home = typeof configured === 'string' && configured !== '' ? configured : join(homedir(), '.dsh');
  return join(home, 'sessions');
}

/** 递归找出所有会话日志文件。 */
async function listSessionFiles(root) {
  const found = [];
  const walk = async (dir) => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.name === 'session.v4.jsonl.zstd') found.push(full);
    }
  };
  await walk(root);
  return found;
}

/** 默认目标：最近修改的那个会话。 */
async function latestSessionFile(root) {
  const files = await listSessionFiles(root);
  const withTime = await Promise.all(files.map(async (file) => ({ file, mtime: (await stat(file)).mtimeMs })));
  withTime.sort((a, b) => b.mtime - a.mtime);
  return withTime[0]?.file;
}

/**
 * 打印一份可读报告。
 * @param label - 会话标识。
 * @param view - 折叠视图。
 */
function report(label, view) {
  const lines = [];
  lines.push(`会话：${label}`);
  lines.push(`合计：${view.yuan}   （模型 ${view.modelYuan}${view.searchCalls > 0 ? ` + 网页工具 ${view.searchYuan} ×${view.searchCalls}` : ''}）`);
  lines.push(`  高峰段：${view.peakYuan}    空闲段：${view.offPeakYuan}`);
  lines.push(`  token：未命中 ${view.tokens.uncached} / 命中 ${view.tokens.cacheRead} / 输出 ${view.tokens.output}`);
  if (view.models.length > 0) {
    lines.push('  按模型：');
    for (const row of view.models) {
      lines.push(`    ${row.model.padEnd(18)} ${row.yuan.padStart(10)}  ${row.calls} 次${row.estimatedCalls > 0 ? `（其中 ${row.estimatedCalls} 次模型未知，按兜底价估算）` : ''}`);
    }
  }
  lines.push(`  已计价调用 ${view.pricedCalls} 次；未上报 usage ${view.unpricedCalls} 次（未计费）`);
  lines.push(`  价目：${PRICING.segments[0].note}  抓取于 ${PRICING.segments[0].verifiedAt}`);
  lines.push(`  提示：这是按官网价目推算的估算值；要核对请用平台用量页或 App 内的余额对账。`);
  console.log(lines.join('\n'));
}

/**
 * 打印一个会话及其全部后代会话的费用树。
 *
 * 这是界面弹层里那份树形汇总的**独立复算**：它只读日志，不碰投影缓存，
 * 所以两者数字一致才说明界面没接错数据源。
 * @param rootId - 根会话 id。
 */
export async function reportTree(rootId) {
  const files = await listSessionFiles(sessionsRoot());
  const entries = [];
  for (const file of files) {
    const line = await readFirstLine(file);
    if (line === '') continue;
    try {
      const header = JSON.parse(line);
      if (header?.type === 'session' && typeof header.id === 'string') entries.push({ file, header });
    } catch {
      /* 坏文件跳过 */
    }
  }
  const fileOf = new Map(entries.map((entry) => [entry.header.id, entry.file]));
  const rootEntry = entries.find((entry) => entry.header.id === rootId);
  if (rootEntry === undefined) throw new Error(`找不到会话 ${rootId}`);

  const rootCost = foldEvents(await loadEvents(rootEntry.file)).view;
  const descendants = buildDescendants(entries, rootId);
  const children = [];
  for (const descendant of descendants) {
    const events = await loadEvents(fileOf.get(descendant.id));
    // 播种会话带继承前缀：那部分已经在父会话里计过费，不能重复算
    const seed = events.find((event) => event.type === 'session/end-seed' && event.data?.inherited === true);
    const base = typeof seed?.seq === 'number' ? seed.seq : -1;
    const own = events.filter((event) => event.type === 'session' || (typeof event.seq === 'number' && event.seq > base));
    const { view } = foldEvents(own);
    children.push({ id: descendant.id, depth: descendant.depth, microFen: view.microFen, calls: view.pricedCalls });
    console.log(`  ${'  '.repeat(descendant.depth - 1)}${view.yuan.padStart(14)}  ${String(view.pricedCalls).padStart(4)} 次  ${descendant.id}`);
  }
  const summary = summarizeChildren(children);
  console.log(`\n  主会话  ${rootCost.yuan.padStart(14)}  ${String(rootCost.pricedCalls).padStart(4)} 次  ${rootId}`);
  console.log(`  子会话  ${formatMoney(summary.microFen).padStart(14)}  ${String(summary.calls).padStart(4)} 次  （${summary.count} 个）`);
  console.log(`  合计    ${formatMoney(summary.microFen + rootCost.microFen).padStart(14)}`);
  return { root: rootCost, children: summary };
}

async function main(argv) {
  const args = argv.slice(2);
  const asJson = args.includes('--json');
  const all = args.includes('--all');
  const treeIndex = args.indexOf('--tree');
  if (treeIndex !== -1) {
    const rootId = args[treeIndex + 1];
    if (rootId === undefined || rootId.startsWith('--')) throw new Error('--tree 需要会话 id');
    await reportTree(rootId);
    return;
  }

  const target = args.find((arg) => !arg.startsWith('--'));

  const root = sessionsRoot();
  if (all) {
    const files = await listSessionFiles(root);
    let total = 0;
    const rows = [];
    for (const file of files) {
      const { view, header } = foldEvents(await loadEvents(file));
      total += view.microFen;
      rows.push({ file, id: header?.id ?? file, ...view });
    }
    if (asJson) {
      console.log(JSON.stringify({ totalMicroFen: total, totalYuan: formatMoneyExact(total), sessions: rows }, null, 2));
      return;
    }
    rows.sort((a, b) => b.microFen - a.microFen);
    for (const row of rows.slice(0, 20)) console.log(`${formatMoney(row.microFen).padStart(12)}  ${row.id}`);
    console.log(`\n共 ${rows.length} 个会话，合计 ${formatMoney(total)}`);
    return;
  }

  const file = target ?? (await latestSessionFile(root));
  if (file === undefined) throw new Error('没有找到任何会话日志');
  const { view, header } = foldEvents(await loadEvents(file));
  if (asJson) console.log(JSON.stringify({ file, id: header?.id, ...view }, null, 2));
  else report(header?.id ?? file, view);
}

// 只在被直接执行时跑 CLI：被别的模块 import（分析脚本、测试）时不应触发一次重放。
const invokedDirectly = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main(process.argv).catch((error) => {
    console.error(`cost: ${error?.message ?? error}`);
    process.exit(1);
  });
}
