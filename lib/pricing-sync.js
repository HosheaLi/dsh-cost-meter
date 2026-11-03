/**
 * 官方价目同步：解析 DeepSeek 文档站的 `.md` 版本，产出可以并进价目表的数字。
 *
 * 官方**没有计价 API**，所以「价格变了怎么发现」只能靠两条独立信号：
 *   1. 这份 `pricing.md`（文档站给爬虫/复制用的 markdown，比抓 DOM 稳）；
 *   2. 余额差分与本地推算的比值（见 client 的「上游对账」）—— 它不需要知道新价格，
 *      只要数值对不上就说明表陈旧或有活动。
 *
 * 解析器的判据是**结构化关键词**（缓存命中 / 缓存未命中 / 输出 + 空闲 / 高峰 + `N元`），
 * 不认具体排版：表格列宽、空白、脚注都在变，关键词和单位相对稳定。
 * 解析失败一律抛错并保留旧表 —— 宁可不同步，也不能把价目改坏。
 *
 * @module dsh-cost-meter/pricing-sync
 */

/** 官方价目页的 markdown 版本（`Open Markdown` 链接指向的那份）。 */
export const PRICING_MARKDOWN_URL = 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md';

/** 一张表行拆成的单元格。 */
function cellsOf(line) {
  return line
    .replace(/^\s*\|/, '')
    .replace(/\|\s*$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

/** 从表头里取出模型名（去掉 `(1)`、`<sup>` 之类的脚注残留）。 */
function modelFromCell(cell) {
  const match = /^(deepseek-[a-z0-9.-]+)/i.exec(cell.replace(/<sup>.*?<\/sup>/g, '').trim());
  return match === null ? undefined : match[1].toLowerCase();
}

/** `0.02元` → 2（分）。 */
function yuanToFen(cell) {
  const match = /^([\d.]+)\s*元$/.exec(cell.trim());
  if (match === null) return undefined;
  return Math.round(Number(match[1]) * 100);
}

/** 表行属于哪一类计价行。 */
function classifyKind(text) {
  if (text.includes('缓存未命中')) return 'miss';
  if (text.includes('缓存命中')) return 'hit';
  if (text.includes('输出')) return 'output';
  return undefined;
}

/**
 * 解析官方价目 markdown。
 *
 * @param text - `pricing.md` 原文。
 * @returns `{ models, peakMultiplier, searchRequestFen, currency }`，
 *   `models[name] = { hit, miss, output }` 是**空闲时段**的「分/百万 tokens」。
 * @throws 找不到模型表、价格行或高峰倍率不自洽时抛错。
 */
export function parsePricingMarkdown(text) {
  const rows = String(text)
    .split('\n')
    .filter((line) => line.trim().startsWith('|'))
    .map(cellsOf);

  // 1) 表头：第一行里出现 deepseek-* 的就是模型列。
  const headerIndex = rows.findIndex((cells) => cells.some((cell) => modelFromCell(cell) !== undefined));
  if (headerIndex < 0) throw new Error('价目页里找不到模型表头');
  const header = rows[headerIndex];
  const modelColumns = [];
  header.forEach((cell, index) => {
    const model = modelFromCell(cell);
    if (model !== undefined) modelColumns.push({ model, index });
  });
  if (modelColumns.length === 0) throw new Error('价目页里找不到模型列');

  const offPeak = {};
  const peak = {};
  for (const model of modelColumns) {
    offPeak[model.model] = {};
    peak[model.model] = {};
  }

  // 2) 计价行：按关键词归类，价格取该行的模型列。
  for (const cells of rows.slice(headerIndex + 1)) {
    const text = cells.join(' ');
    const kind = classifyKind(text);
    if (kind === undefined) continue;
    const isOffPeak = text.includes('空闲');
    const isPeak = text.includes('高峰');
    if (!isOffPeak && !isPeak) continue;
    const target = isPeak ? peak : offPeak;
    for (const column of modelColumns) {
      const fen = yuanToFen(cells[column.index] ?? '');
      if (fen === undefined) throw new Error(`模型 ${column.model} 的 ${kind} 价格无法解析：${JSON.stringify(cells[column.index])}`);
      target[column.model][kind] = fen;
    }
  }

  // 3) 完整性 + 峰谷倍率自洽校验。
  let multiplier;
  for (const { model } of modelColumns) {
    const off = offPeak[model];
    const on = peak[model];
    for (const kind of ['hit', 'miss', 'output']) {
      if (typeof off[kind] !== 'number') throw new Error(`模型 ${model} 缺少空闲时段的 ${kind} 价`);
      if (typeof on[kind] !== 'number') throw new Error(`模型 ${model} 缺少高峰时段的 ${kind} 价`);
    }
    const ratios = ['hit', 'miss', 'output'].map((kind) => on[kind] / off[kind]);
    const rounded = Math.round(ratios[0]);
    if (ratios.some((ratio) => Math.abs(ratio - rounded) > 1e-9)) {
      throw new Error(`模型 ${model} 的高峰/空闲倍率不一致：${ratios.map((ratio) => ratio.toFixed(3)).join(' / ')}`);
    }
    if (multiplier !== undefined && multiplier !== rounded) throw new Error('各模型的高峰倍率不一致');
    multiplier = rounded;
  }

  // 4) Search / Fetch：`每 1,000 次成功请求 | 5元`。
  let searchRequestFen;
  for (const cells of rows) {
    const text = cells.join(' ');
    if (!/每\s*1,?000\s*次成功请求/.test(text)) continue;
    for (const cell of cells) {
      const fen = yuanToFen(cell);
      if (fen !== undefined) {
        searchRequestFen = fen / 1000;
        break;
      }
    }
    if (searchRequestFen !== undefined) break;
  }

  return {
    currency: 'CNY',
    models: offPeak,
    peakModels: peak,
    peakMultiplier: multiplier,
    ...(searchRequestFen === undefined ? {} : { searchRequestFen }),
  };
}

/**
 * 比较解析结果与当前价目段，列出差异（给 UI 的 diff 与「要不要写入」用）。
 * @param segment - 当前生效的价目段。
 * @param parsed - {@link parsePricingMarkdown} 的结果。
 * @returns `{ changed, changes[] }`；`changes` 每项 `{ path, before, after }`。
 */
export function diffAgainstSegment(segment, parsed) {
  const changes = [];
  const before = segment.models ?? {};
  const after = parsed.models ?? {};
  for (const model of new Set([...Object.keys(before), ...Object.keys(after)])) {
    for (const kind of ['hit', 'miss', 'output']) {
      const from = before[model]?.[kind];
      const to = after[model]?.[kind];
      if (from !== to) changes.push({ path: `${model}.${kind}`, before: from, after: to });
    }
  }
  if (segment.peakMultiplier !== parsed.peakMultiplier) {
    changes.push({ path: 'peakMultiplier', before: segment.peakMultiplier, after: parsed.peakMultiplier });
  }
  if (parsed.searchRequestFen !== undefined && segment.searchRequestFen !== parsed.searchRequestFen) {
    changes.push({ path: 'searchRequestFen', before: segment.searchRequestFen, after: parsed.searchRequestFen });
  }
  return { changed: changes.length > 0, changes };
}

/**
 * 把解析结果变成一个可追加的价目段。
 * @param parsed - {@link parsePricingMarkdown} 的结果。
 * @param options - `{ from, note, source, verifiedAt, holidays }`。
 * @returns 价目段（形状与 `PRICING.segments[]` 一致）。
 */
export function segmentFromParsed(parsed, options) {
  return {
    from: options.from,
    note: options.note,
    source: options.source,
    verifiedAt: options.verifiedAt,
    models: parsed.models,
    peakMultiplier: parsed.peakMultiplier,
    ...(parsed.searchRequestFen === undefined ? {} : { searchRequestFen: parsed.searchRequestFen }),
    holidays: options.holidays ?? [],
  };
}
