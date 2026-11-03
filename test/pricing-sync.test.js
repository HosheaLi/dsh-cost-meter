/**
 * 价目同步解析器测试。
 *
 * 判据用的是**真实抓下来的官方 markdown**（`test/fixtures/pricing.zh.md`），
 * 而不是手搓的样例 —— 只有对着真文件断言，解析器才算被验证过。
 * 最后一条断言把解析结果与内置价目表对齐：两者不等，说明内置表该更新了。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { parsePricingMarkdown, diffAgainstSegment, segmentFromParsed } from '../lib/pricing-sync.js';
import { PRICING } from '../lib/pricing.js';

const fixture = readFileSync(new URL('./fixtures/pricing.zh.md', import.meta.url), 'utf8');

test('从官方 markdown 解析出两个模型的三桶空闲价', () => {
  const parsed = parsePricingMarkdown(fixture);
  assert.deepEqual(parsed.models['deepseek-flash'], { hit: 2, miss: 100, output: 400 });
  assert.deepEqual(parsed.models['deepseek-v4-pro'], { hit: 15, miss: 450, output: 1350 });
});

test('高峰价是空闲价的整数倍，倍率为 2', () => {
  const parsed = parsePricingMarkdown(fixture);
  assert.equal(parsed.peakMultiplier, 2);
  assert.deepEqual(parsed.peakModels['deepseek-flash'], { hit: 4, miss: 200, output: 800 });
  assert.deepEqual(parsed.peakModels['deepseek-v4-pro'], { hit: 30, miss: 900, output: 2700 });
});

test('Search / Fetch 按 5 元 / 1000 次解析成 0.5 分每次', () => {
  const parsed = parsePricingMarkdown(fixture);
  assert.equal(parsed.searchRequestFen, 0.5);
});

test('解析结果与内置价目表一致（内置表陈旧时这条会红）', () => {
  const parsed = parsePricingMarkdown(fixture);
  const current = PRICING.segments.at(-1);
  assert.deepEqual(parsed.models, current.models);
  assert.equal(parsed.peakMultiplier, current.peakMultiplier);
  assert.equal(parsed.searchRequestFen, current.searchRequestFen);
});

test('差异比较：内容相同时没有变更', () => {
  const parsed = parsePricingMarkdown(fixture);
  const diff = diffAgainstSegment(PRICING.segments.at(-1), parsed);
  assert.equal(diff.changed, false);
  assert.deepEqual(diff.changes, []);
});

test('差异比较：价格改动会被列出，并按字段给出前后值', () => {
  const parsed = parsePricingMarkdown(fixture);
  const segment = { ...PRICING.segments.at(-1), models: { ...PRICING.segments.at(-1).models, 'deepseek-flash': { hit: 2, miss: 120, output: 400 } } };
  const diff = diffAgainstSegment(segment, parsed);
  assert.equal(diff.changed, true);
  assert.deepEqual(diff.changes, [{ path: 'deepseek-flash.miss', before: 120, after: 100 }]);
});

test('解析残缺的页面直接抛错，绝不返回半张表', () => {
  assert.throws(() => parsePricingMarkdown('# 空文件'), /找不到模型表头/);
  assert.throws(() => parsePricingMarkdown('| a | b |\n| - | - |\n| 无 | 无 |'), /找不到模型表头/);
});

test('segmentFromParsed 产出可直接并进价目表的段', () => {
  const parsed = parsePricingMarkdown(fixture);
  const segment = segmentFromParsed(parsed, {
    from: '2026-11-05',
    note: '同步',
    source: 'https://example.test/pricing.md',
    verifiedAt: '2026-11-05',
    holidays: ['2026-01-01'],
  });
  assert.equal(segment.from, '2026-11-05');
  assert.deepEqual(segment.models, parsed.models);
  assert.equal(segment.peakMultiplier, 2);
  assert.equal(segment.searchRequestFen, 0.5);
  assert.deepEqual(segment.holidays, ['2026-01-01']);
});
