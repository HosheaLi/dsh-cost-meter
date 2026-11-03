/**
 * DeepSeek 计价的纯函数层（无依赖、可在 node 与宿主两侧跑）。
 *
 * 三条硬规则，全部来自官方价目页（2026-11-04 抓取，见 `PRICING.segments[0].source`）：
 *
 *  1. **峰谷分时**：北京时间周一至周五（不含中国法定节假日）09:00–12:00、14:00–18:00
 *     为高峰；其余时段（含周末与法定节假日全天）为空闲。空闲价 = 高峰价 ÷ 2。
 *  2. **三桶分别计价**：缓存命中输入、缓存未命中输入、输出各有一个价，价差可达 50 倍，
 *     所以绝不能用 totalTokens 乘单一单价。
 *  3. **按调用发生时刻计价**：价格会调整，因此价目表按 `from` 分段，用事件时间选段；
 *     新增一段不会改写历史事件的价格。
 *
 * 金额一律用**微分**（1 微分 = 1e-6 分 = 1e-8 元）整数累加：价目表里所有「分/百万 tokens」
 * 都是整数，tokens × 分/百万 = 微分，全程不出浮点误差。
 *
 * @module dsh-cost-meter/pricing
 */

/** 计费时区。官方口径是北京时间，且中国无夏令时。 */
export const TIME_ZONE = 'Asia/Shanghai';

/** 1 微分 = 1e-6 分。 */
export const MICRO_FEN_PER_FEN = 1_000_000;

/** 1 元 = 1e8 微分。 */
export const MICRO_FEN_PER_YUAN = 100_000_000;

const WEEKDAY_INDEX = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };

const partsFormatter = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  weekday: 'short',
  hourCycle: 'h23',
});

/**
 * 把一个时刻换算成北京时间的日历字段。
 * @param timeMs - epoch 毫秒。
 * @returns 北京时间字段；`weekday` 用 ISO 编号（周一 = 1）。
 */
export function shanghaiParts(timeMs) {
  const parts = {};
  for (const part of partsFormatter.formatToParts(new Date(timeMs))) {
    if (part.type !== 'literal') parts[part.type] = part.value;
  }
  const year = Number(parts.year);
  const month = Number(parts.month);
  const day = Number(parts.day);
  return {
    year,
    month,
    day,
    hour: Number(parts.hour),
    minute: Number(parts.minute),
    weekday: WEEKDAY_INDEX[parts.weekday] ?? 0,
    date: `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`,
  };
}

/** 把 `['2026-02-15', '2026-02-23']` 这样的闭区间展开成日期列表。 */
function expandRanges(ranges) {
  const dates = [];
  for (const [from, to] of ranges) {
    const start = Date.parse(`${from}T00:00:00Z`);
    const end = Date.parse(`${to}T00:00:00Z`);
    for (let cursor = start; cursor <= end; cursor += 86_400_000) {
      dates.push(new Date(cursor).toISOString().slice(0, 10));
    }
  }
  return dates;
}

/**
 * 2026 年中国法定节假日（国办发明电〔2025〕7 号）。只列放假区间；
 * 调休上班的周六周日不列 —— 官方口径的高峰只认「周一至周五」，周末本来就空闲。
 */
const HOLIDAY_2026 = expandRanges([
  ['2026-01-01', '2026-01-03'], // 元旦
  ['2026-02-15', '2026-02-23'], // 春节
  ['2026-04-04', '2026-04-06'], // 清明
  ['2026-05-01', '2026-05-05'], // 劳动节
  ['2026-06-19', '2026-06-21'], // 端午
  ['2026-09-25', '2026-09-27'], // 中秋
  ['2026-10-01', '2026-10-07'], // 国庆
]);

/**
 * 价目表。
 *
 * `models[].hit/miss/output` 是**空闲时段**的「分/百万 tokens」，高峰价由
 * `peakMultiplier` 推出。改成新价格时**追加一段**（写新的 `from`），不要改旧段：
 * 历史事件按它自己那一段计价，改价不该让三个月前的数字跳变。
 */
export const PRICING = {
  /** 显示币种。CNY 与 USD 是两套区域价目，不是汇率换算。 */
  currency: 'CNY',
  /** 未知模型回落到哪个模型计价（并在结果里标 estimated）。 */
  fallbackModel: 'deepseek-flash',
  /** 高峰相对空闲的倍率。 */
  peakMultiplier: 2,
  /** 高峰窗口（北京时间整点，左闭右开）。 */
  peakWindows: [
    [9, 12],
    [14, 18],
  ],
  segments: [
    {
      from: '1970-01-01',
      note: '现行 V4 价目（deepseek-flash / deepseek-v4-pro）',
      /** 高峰倍率放在段上：一次活动可能单独改某个时段的倍率，段必须能自洽描述自己。 */
      peakMultiplier: 2,
      source: 'https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md',
      verifiedAt: '2026-11-04',
      /**
       * 分/百万 tokens（空闲时段）。flash：命中 0.02 元、未命中 1 元、输出 4 元；
       * v4-pro：命中 0.15 元、未命中 4.5 元、输出 13.5 元。
       */
      models: {
        'deepseek-flash': { hit: 2, miss: 100, output: 400 },
        'deepseek-v4-pro': { hit: 15, miss: 450, output: 1350 },
      },
      /** Search / Fetch：5 元 / 1000 次 = 0.5 分/次。 */
      searchRequestFen: 0.5,
      holidays: HOLIDAY_2026,
    },
  ],
};

/**
 * 选出某时刻适用的价目段。
 * @param timeMs - epoch 毫秒。
 * @param table - 价目表，默认 {@link PRICING}。
 * @returns 最后一段 `from` 不晚于该日期的段。
 */
export function resolveSegment(timeMs, table = PRICING) {
  const { date } = shanghaiParts(timeMs);
  let chosen = table.segments[0];
  for (const segment of table.segments) {
    if (segment.from <= date) chosen = segment;
  }
  return chosen;
}

/**
 * 该时刻是否在高峰时段。
 * @param timeMs - epoch 毫秒。
 * @param segment - 适用价目段（提供节假日表）。
 * @param table - 价目表（提供窗口与倍率），默认 {@link PRICING}。
 * @returns 高峰为 true。
 */
export function isPeak(timeMs, segment = PRICING.segments.at(-1), table = PRICING) {
  const { hour, weekday, date } = shanghaiParts(timeMs);
  if (weekday === 6 || weekday === 7) return false;
  if (segment.holidays?.includes(date) === true) return false;
  return table.peakWindows.some(([start, end]) => hour >= start && hour < end);
}

/** 北京时间的 00:00 对应的 epoch ms（中国无夏令时，固定 +08:00）。 */
function shanghaiMidnight(year, month, day) {
  return Date.UTC(year, month - 1, day) - 8 * 3_600_000;
}

/**
 * 当前处于哪个时段，以及下一次切换在什么时候。
 *
 * 给 UI 的「现在高峰 / 空闲，还有 N 分钟切换」用。价格切换只可能发生在
 * 00:00（跨日、周末、节假日）与高峰窗口的起止整点，所以只需要在这些边界上采样。
 *
 * @param timeMs - 观察时刻，默认现在。
 * @param segment - 适用价目段（提供节假日表）。
 * @param table - 价目表。
 * @returns `{ peak, reason, nextSwitchAt, nextSwitchPeak }`；
 *   `reason` ∈ `peak-window` / `off-window` / `weekend` / `holiday`。
 */
export function periodNow(timeMs = Date.now(), segment = PRICING.segments.at(-1), table = PRICING) {
  const parts = shanghaiParts(timeMs);
  const isWeekend = parts.weekday === 6 || parts.weekday === 7;
  const onHoliday = !isWeekend && segment.holidays?.includes(parts.date) === true;
  const peak = isPeak(timeMs, segment, table);
  const reason = isWeekend ? 'weekend' : onHoliday ? 'holiday' : peak ? 'peak-window' : 'off-window';

  const boundaries = [];
  const todayMidnight = shanghaiMidnight(parts.year, parts.month, parts.day);
  for (let offset = 0; offset <= 9; offset += 1) {
    const dayStart = todayMidnight + offset * 86_400_000;
    boundaries.push(dayStart);
    for (const [start, end] of table.peakWindows) {
      boundaries.push(dayStart + start * 3_600_000);
      boundaries.push(dayStart + end * 3_600_000);
    }
  }
  boundaries.sort((a, b) => a - b);
  for (const boundary of boundaries) {
    if (boundary <= timeMs) continue;
    const nextPeak = isPeak(boundary, segment, table);
    if (nextPeak !== peak) return { peak, reason, nextSwitchAt: boundary, nextSwitchPeak: nextPeak };
  }
  return { peak, reason, nextSwitchAt: undefined, nextSwitchPeak: undefined };
}

/**
 * 给一次模型调用计价。
 *
 * @param input - 一次调用的时间、模型与三个 token 桶（可选桶按 0 计）。
 * @param table - 价目表，默认 {@link PRICING}。
 * @returns `{ microFen, peak, segment, model, estimated }`；
 *   `model` 是实际用于计价的模型（未知模型回落到兜底模型），`estimated` 表示发生了回落。
 */
export function attemptCost(input, table = PRICING) {
  const { time, model, uncachedInputTokens = 0, cacheReadTokens = 0, cacheWriteTokens = 0, outputTokens = 0 } = input;
  const segment = resolveSegment(time, table);
  const known = Object.hasOwn(segment.models, model);
  const modelKey = known ? model : table.fallbackModel;
  const price = segment.models[modelKey];
  if (price === undefined) {
    // 兜底模型也不在表里：这是价目表被改坏，宁可报 0 也不编一个价格。
    return { microFen: 0, peak: isPeak(time, segment, table), segment, model: modelKey, estimated: true };
  }
  const peak = isPeak(time, segment, table);
  const factor = peak ? (segment.peakMultiplier ?? table.peakMultiplier) : 1;
  const missMicroFen = (uncachedInputTokens + cacheWriteTokens) * price.miss * factor;
  const hitMicroFen = cacheReadTokens * price.hit * factor;
  const outputMicroFen = outputTokens * price.output * factor;
  return { microFen: missMicroFen + hitMicroFen + outputMicroFen, peak, segment, model: modelKey, estimated: !known };
}

/**
 * 一次 Search / Fetch 请求的费用（DeepSeek 从北京时间 2026-11-01 00:00 起计费）。
 * @param count - 成功请求次数。
 * @param segment - 适用价目段。
 * @returns 微分。
 */
export function searchCost(count, segment = PRICING.segments.at(-1)) {
  const fenPerRequest = segment.searchRequestFen ?? 0;
  return Math.round(count * fenPerRequest * MICRO_FEN_PER_FEN);
}

/** 币种 → 符号。 */
const CURRENCY_SYMBOL = { CNY: '¥', USD: '$' };

/** 整数部分加千分位。 */
function groupThousands(integerText) {
  return integerText.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

/**
 * 官方页面口径的金额：`¥ 1,712.78CNY`。
 *
 * 逐条对齐 DeepSeek 平台 Web 的余额显示规则（`formatBalance`）：
 *  - 符号后一个空格，数字后紧接币种代码；
 *  - 千分位分组；
 *  - 固定两位小数，**向下截断**（平台用 `Big.roundDown`，不是四舍五入）；
 *  - 零显示 `¥ 0.00CNY`，不足一分显示 `<¥ 0.01CNY`，负数保留负号。
 *
 * @param microFen - 微分（1 微分 = 1e-8 元）。
 * @param currency - 币种代码，默认 CNY。
 * @returns 展示字符串。
 */
export function formatMoney(microFen, currency = 'CNY') {
  const symbol = CURRENCY_SYMBOL[currency] ?? '';
  const code = currency ?? '';
  if (!Number.isFinite(microFen) || microFen === 0) return `${symbol} 0.00${code}`;
  const negative = microFen < 0;
  const abs = Math.abs(microFen);
  if (abs < MICRO_FEN_PER_FEN) return `${negative ? '-' : ''}<${symbol} 0.01${code}`;
  const cents = Math.trunc(abs / MICRO_FEN_PER_FEN);
  const integer = Math.trunc(cents / 100);
  const fraction = cents % 100;
  return `${negative ? '-' : ''}${symbol} ${groupThousands(String(integer))}.${String(fraction).padStart(2, '0')}${code}`;
}

/**
 * 全精度金额（最多 8 位小数，去掉尾部 0），用于悬停提示与离线输出。
 * @param microFen - 微分。
 * @param currency - 币种代码，默认 CNY。
 * @returns 精确字符串。
 */
export function formatMoneyExact(microFen, currency = 'CNY') {
  const symbol = CURRENCY_SYMBOL[currency] ?? '';
  const code = currency ?? '';
  if (!Number.isFinite(microFen) || microFen === 0) return `${symbol} 0.00${code}`;
  const negative = microFen < 0;
  const abs = Math.abs(microFen);
  const integer = Math.trunc(abs / MICRO_FEN_PER_YUAN);
  const fraction = String(abs % MICRO_FEN_PER_YUAN).padStart(8, '0').replace(/0+$/, '');
  const text = fraction === '' ? `${groupThousands(String(integer))}.00` : `${groupThousands(String(integer))}.${fraction}`;
  return `${negative ? '-' : ''}${symbol} ${text}${code}`;
}

/**
 * 价目表的可读摘要（给 UI 的「价目来源」行用）。
 * @param segment - 价目段。
 * @returns `{ note, source, verifiedAt, models }`。
 */
export function describeSegment(segment) {
  return {
    note: segment.note,
    source: segment.source,
    verifiedAt: segment.verifiedAt,
    models: Object.keys(segment.models),
  };
}
