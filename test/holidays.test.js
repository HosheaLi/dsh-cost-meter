/**
 * 节假日订阅源与「当前时段」判定的测试。
 *
 * 夹具 `test/fixtures/holiday-2026.json` 是从订阅源真实抓下来的一份，且与内置价目表的
 * 2026 放假日期完全一致 —— 这条断言同时守住两件事：解析器没坏、内置表没漂。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { holidayUrl, parseHolidayYear, mergeHolidays, isHoliday } from '../lib/holidays.js';
import { PRICING, periodNow, isPeak } from '../lib/pricing.js';

const fixtureText = readFileSync(new URL('./fixtures/holiday-2026.json', import.meta.url), 'utf8');
const segment = PRICING.segments.at(-1);

/** 北京时间 → epoch ms。 */
function bj(year, month, day, hour = 10, minute = 0) {
  return Date.UTC(year, month - 1, day, hour - 8, minute);
}

test('订阅源地址按年寻址', () => {
  assert.equal(holidayUrl(2026), 'https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/2026.json');
});

test('解析订阅源：只取放假日，带官方发文链接', () => {
  const parsed = parseHolidayYear(fixtureText, 2026);
  assert.equal(parsed.year, 2026);
  assert.equal(parsed.days.length, 33);
  assert.equal(parsed.papers.some((url) => url.includes('gov.cn')), true);
  assert.equal(parsed.days.includes('2026-02-17'), true);
  assert.equal(parsed.days.includes('2026-10-01'), true);
});

test('解析结果与内置价目表的 2026 放假日期完全一致', () => {
  const parsed = parseHolidayYear(fixtureText, 2026);
  assert.deepEqual(parsed.days, [...segment.holidays].sort());
});

test('调休上班日不进放假表', () => {
  const parsed = parseHolidayYear(fixtureText, 2026);
  // 2026-02-28 是春节调休上班的周六
  assert.equal(parsed.days.includes('2026-02-28'), false);
});

test('结构异常/年份不符一律抛错，不返回半张表', () => {
  assert.throws(() => parseHolidayYear('not json', 2026), /不是 JSON/);
  assert.throws(() => parseHolidayYear('{"year":2025,"days":[]}', 2026), /年份不符/);
  assert.throws(() => parseHolidayYear('{"year":2026}', 2026), /缺少 days/);
  assert.equal(parseHolidayYear('{"year":2026,"days":[{"date":"2026-01-01","isOffDay":true}]}', 2026).days.length, 1);
  assert.throws(() => parseHolidayYear('{"year":2026,"days":[{"date":"2026/01/01","isOffDay":true}]}', 2026), /格式异常/);
  assert.throws(() => parseHolidayYear('{"year":2026,"days":[{"date":"2026-01-01","isOffDay":false}]}', 2026), /没有任何放假日/);
});

test('多年合并去重并升序', () => {
  const merged = mergeHolidays([
    { year: 2025, days: ['2025-01-01', '2025-10-01'] },
    { year: 2026, days: ['2026-01-01', '2025-10-01'] },
  ]);
  assert.deepEqual(merged, ['2025-01-01', '2025-10-01', '2026-01-01']);
  assert.equal(isHoliday(merged, '2025-10-01'), true);
  assert.equal(isHoliday(merged, '2026-05-01'), false);
});

test('periodNow：工作日高峰窗口内为高峰，并给出 12:00 的切换点', () => {
  // 2026-11-04 周三 10:30
  const period = periodNow(bj(2026, 11, 4, 10, 30), segment);
  assert.equal(period.peak, true);
  assert.equal(period.reason, 'peak-window');
  assert.equal(period.nextSwitchPeak, false);
  // 12:00 北京时间
  assert.equal(period.nextSwitchAt, bj(2026, 11, 4, 12, 0));
});

test('periodNow：午休空档给出 14:00 的切换点', () => {
  const period = periodNow(bj(2026, 11, 4, 12, 30), segment);
  assert.equal(period.peak, false);
  assert.equal(period.reason, 'off-window');
  assert.equal(period.nextSwitchAt, bj(2026, 11, 4, 14, 0));
});

test('periodNow：春节期间的 reason 是 holiday，且下一个高峰点要跨过整段假期', () => {
  const period = periodNow(bj(2026, 2, 17, 10, 0), segment);
  assert.equal(period.peak, false);
  assert.equal(period.reason, 'holiday');
  // 假期到 2/23 结束，2/24 周二 09:00 才回到高峰
  assert.equal(period.nextSwitchAt, bj(2026, 2, 24, 9, 0));
  assert.equal(period.nextSwitchPeak, true);
});

test('periodNow：周六的 reason 是 weekend，切回高峰在周一 09:00', () => {
  const period = periodNow(bj(2026, 11, 7, 15, 0), segment); // 周六
  assert.equal(period.peak, false);
  assert.equal(period.reason, 'weekend');
  assert.equal(period.nextSwitchAt, bj(2026, 11, 9, 9, 0));
  assert.equal(period.nextSwitchPeak, true);
});

test('periodNow 的切换点自洽：切换前一刻与切换点的时段必然相反', () => {
  for (const hours of [[8, 30], [10, 0], [12, 30], [15, 0], [19, 0], [23, 30]]) {
    const at = bj(2026, 11, 4, hours[0], hours[1]);
    const period = periodNow(at, segment);
    if (period.nextSwitchAt === undefined) continue;
    assert.notEqual(isPeak(period.nextSwitchAt, segment), period.peak, `切换点 ${new Date(period.nextSwitchAt).toISOString()}`);
    assert.equal(isPeak(period.nextSwitchAt - 1, segment), period.peak);
  }
});
