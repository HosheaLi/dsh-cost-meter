/**
 * 定价引擎的表驱动测试（RED 先行）。
 *
 * 判据全部来自 DeepSeek 官方价目页（2026-11-04 抓取）：
 *   https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md
 * 元/百万 tokens，空闲价为高峰价一半；高峰为北京时间周一至周五（不含法定节假日）
 * 09:00–12:00、14:00–18:00。
 *
 * 全部断言用「微分」（1e-6 分 = 1e-8 元）整数比较，不碰浮点。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { PRICING, isPeak, shanghaiParts, resolveSegment, attemptCost, formatMoney, formatMoneyExact } from '../lib/pricing.js';

/** 北京时间 → epoch ms（UTC+8，无夏令时，可安全手算）。 */
function bj(year, month, day, hour = 10, minute = 0, second = 0) {
  return Date.UTC(year, month - 1, day, hour - 8, minute, second);
}

const segment = PRICING.segments.at(-1);

test('空闲时段：flash 1M 未命中输入 = 1.00 元', () => {
  // 2026-11-04 是周三，02:00 北京时间 → 空闲
  const cost = attemptCost({ time: bj(2026, 11, 4, 2), model: 'deepseek-flash', uncachedInputTokens: 1_000_000 });
  assert.equal(cost.peak, false);
  assert.equal(formatMoney(cost.microFen), '¥ 1.00CNY');
});

test('高峰时段：flash 1M 未命中输入 = 2.00 元', () => {
  const cost = attemptCost({ time: bj(2026, 11, 4, 10), model: 'deepseek-flash', uncachedInputTokens: 1_000_000 });
  assert.equal(cost.peak, true);
  assert.equal(formatMoney(cost.microFen), '¥ 2.00CNY');
});

test('空闲：flash 1M 缓存命中 = 0.02 元；高峰 = 0.04 元', () => {
  assert.equal(formatMoney(attemptCost({ time: bj(2026, 11, 4, 2), model: 'deepseek-flash', cacheReadTokens: 1_000_000 }).microFen), '¥ 0.02CNY');
  assert.equal(formatMoney(attemptCost({ time: bj(2026, 11, 4, 10), model: 'deepseek-flash', cacheReadTokens: 1_000_000 }).microFen), '¥ 0.04CNY');
});

test('输出：flash 高峰 1M = 8.00 元；v4-pro 高峰 1M = 27.00 元', () => {
  assert.equal(formatMoney(attemptCost({ time: bj(2026, 11, 4, 10), model: 'deepseek-flash', outputTokens: 1_000_000 }).microFen), '¥ 8.00CNY');
  assert.equal(formatMoney(attemptCost({ time: bj(2026, 11, 4, 10), model: 'deepseek-v4-pro', outputTokens: 1_000_000 }).microFen), '¥ 27.00CNY');
});

test('三桶相加：flash 高峰 1M+1M+1M = 2 + 0.04 + 8 = 10.04 元', () => {
  const cost = attemptCost({
    time: bj(2026, 11, 4, 10),
    model: 'deepseek-flash',
    uncachedInputTokens: 1_000_000,
    cacheReadTokens: 1_000_000,
    outputTokens: 1_000_000,
  });
  assert.equal(formatMoney(cost.microFen), '¥ 10.04CNY');
});

test('高峰窗口边界：11:59:59 高峰，12:00:00 空闲，13:59:59 空闲，14:00:00 高峰，17:59:59 高峰，18:00:00 空闲', () => {
  const at = (h, m, s) => isPeak(bj(2026, 11, 4, h, m, s), segment);
  assert.equal(at(11, 59, 59), true);
  assert.equal(at(12, 0, 0), false);
  assert.equal(at(13, 59, 59), false);
  assert.equal(at(14, 0, 0), true);
  assert.equal(at(17, 59, 59), true);
  assert.equal(at(18, 0, 0), false);
  // 窗口外
  assert.equal(at(8, 59, 59), false);
  assert.equal(at(9, 0, 0), true);
  assert.equal(at(0, 30, 0), false);
});

test('周末全天空闲：2026-11-07 是周六，10:00 空闲', () => {
  assert.equal(isPeak(bj(2026, 11, 7, 10), segment), false);
});

test('中国法定节假日全天空闲，且节后恢复：春节 02-17 周二空闲，02-24 周二高峰', () => {
  assert.equal(isPeak(bj(2026, 2, 17, 10), segment), false, '春节初二应空闲');
  assert.equal(isPeak(bj(2026, 2, 16, 10), segment), false, '除夕应空闲');
  assert.equal(isPeak(bj(2026, 2, 23, 10), segment), false, '假期最后一天（周一）应空闲');
  assert.equal(isPeak(bj(2026, 2, 24, 10), segment), true, '节后第一个工作日应高峰');
});

test('元旦与国庆的周中日期也空闲：2026-01-02（周五）、2026-10-01（周四）', () => {
  assert.equal(isPeak(bj(2026, 1, 2, 10), segment), false);
  assert.equal(isPeak(bj(2026, 10, 1, 10), segment), false);
  // 2026-01-05 周一已上班 → 高峰
  assert.equal(isPeak(bj(2026, 1, 5, 10), segment), true);
});

test('调休上班的周六仍按周末算空闲（官方口径：高峰仅限周一至周五）', () => {
  // 2026-02-14 周六为春节调休上班日
  assert.equal(isPeak(bj(2026, 2, 14, 10), segment), false);
  // 2026-02-28 周六
  assert.equal(isPeak(bj(2026, 2, 28, 10), segment), false);
});

test('时区换算不依赖宿主机时区：同一 epoch 在任何机器上都判同一档', () => {
  // 2026-11-04 10:00 北京时间 == 02:00 UTC
  const ms = Date.UTC(2026, 10, 4, 2, 0, 0);
  assert.deepEqual(shanghaiParts(ms), { year: 2026, month: 11, day: 4, hour: 10, minute: 0, weekday: 3, date: '2026-11-04' });
  assert.equal(isPeak(ms, segment), true);
});

test('未知模型回落到兜底模型并标记 estimated', () => {
  const cost = attemptCost({ time: bj(2026, 11, 4, 10), model: 'some-new-model', outputTokens: 1_000_000 });
  assert.equal(cost.model, 'deepseek-flash');
  assert.equal(cost.estimated, true);
  assert.equal(formatMoney(cost.microFen), '¥ 8.00CNY');
});

test('小额累加不丢精度：0.02 元拆成 1000 次 1 token 命中，合计仍精确', () => {
  let microFen = 0;
  for (let i = 0; i < 1000; i += 1) {
    microFen += attemptCost({ time: bj(2026, 11, 4, 2), model: 'deepseek-flash', cacheReadTokens: 1 }).microFen;
  }
  // 1000 token × 0.02 元/1M = 0.00002 元
  assert.equal(microFen, 2_000);
  assert.equal(formatMoneyExact(microFen), '¥ 0.00002CNY');
});

test('金额按官方页面口径渲染：¥ 1,712.78CNY', () => {
  assert.equal(formatMoney(0), '¥ 0.00CNY');
  assert.equal(formatMoney(999_999), '<¥ 0.01CNY', '不足一分显示上限标记而不是 0.00');
  assert.equal(formatMoney(1_000_000), '¥ 0.01CNY');
  assert.equal(formatMoney(200_000_000), '¥ 2.00CNY');
  assert.equal(formatMoney(123_450_000_000), '¥ 1,234.50CNY');
  assert.equal(formatMoney(171_278_000_000), '¥ 1,712.78CNY');
  assert.equal(formatMoney(-1_500_000_000), '-¥ 15.00CNY');
  // 与平台一致：向下截断，不四舍五入
  assert.equal(formatMoney(199_900_000), '¥ 1.99CNY');
});

test('美元钱包用 $ 与 USD', () => {
  assert.equal(formatMoney(200_000_000, 'USD'), '$ 2.00USD');
});

test('全精度金额用于悬停提示与离线输出', () => {
  assert.equal(formatMoneyExact(2_000), '¥ 0.00002CNY');
  assert.equal(formatMoneyExact(723_456_789), '¥ 7.23456789CNY');
  assert.equal(formatMoneyExact(171_278_000_000), '¥ 1,712.78CNY');
});

test('分段：老事件按当时段计价，新段不影响老事件', () => {
  const table = {
    ...PRICING,
    segments: [
      { ...segment, from: '1970-01-01', models: { ...segment.models, 'deepseek-flash': { hit: 2, miss: 100, output: 400 } } },
      { ...segment, from: '2026-06-01', models: { ...segment.models, 'deepseek-flash': { hit: 4, miss: 200, output: 800 } } },
    ],
  };
  const oldCost = attemptCost({ time: bj(2026, 3, 4, 2), model: 'deepseek-flash', uncachedInputTokens: 1_000_000 }, table);
  const newCost = attemptCost({ time: bj(2026, 7, 4, 2), model: 'deepseek-flash', uncachedInputTokens: 1_000_000 }, table);
  assert.equal(formatMoney(oldCost.microFen), '¥ 1.00CNY');
  assert.equal(formatMoney(newCost.microFen), '¥ 2.00CNY');
  assert.equal(resolveSegment(bj(2026, 3, 4), table).from, '1970-01-01');
  assert.equal(resolveSegment(bj(2026, 7, 4), table).from, '2026-06-01');
});

test('价目表自带 2026 年官方放假日期，且校验依据可追溯', () => {
  assert.equal(segment.holidays.length > 0, true);
  assert.equal(segment.holidays.includes('2026-02-17'), true);
  assert.equal(segment.holidays.includes('2026-10-01'), true);
  assert.equal(segment.source.includes('api-docs.deepseek.com'), true);
  assert.equal(PRICING.segments.length >= 1, true);
});
