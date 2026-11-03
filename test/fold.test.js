/**
 * 费用折叠加法（token-usage 的镜像 + 计价）的测试。
 *
 * 折叠语义必须与宿主既有的 `tokenUsage` 投影一致，否则费用与「用量」胶囊对不上：
 * 同 turn/step 的后一个样本**替换**前一个，`llm/retry-started` 结束替换作用域。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createCostState, applyCostEvent, viewCostState, EMPTY_COST_STATE } from '../lib/fold.js';

/** 2026-11-04 周三 10:00 北京时间（高峰）。 */
const PEAK_TIME = Date.UTC(2026, 10, 4, 2, 0, 0);
/** 2026-11-04 周三 02:00 北京时间（空闲）。 */
const OFF_TIME = Date.UTC(2026, 10, 3, 18, 0, 0);

function usage({ miss = 0, hit = 0, write = 0, out = 0, total } = {}) {
  return {
    inputTokens: miss,
    outputTokens: out,
    cacheReadTokens: hit,
    cacheWriteTokens: write,
    totalTokens: total ?? miss + hit + write + out,
  };
}

function message({ turn = 1, step = 1, time = PEAK_TIME, model = 'deepseek-flash', usage: u } = {}) {
  return {
    type: 'assistant/message',
    seq: 1,
    time,
    data: { turn, step, ...(u === undefined ? {} : { usage: u }), message: { source: { provider: 'deepseek-account', model } } },
  };
}

test('空状态没有费用', () => {
  const view = viewCostState(EMPTY_COST_STATE);
  assert.equal(view.microFen, 0);
  assert.equal(view.yuan, '¥ 0.00CNY');
  assert.equal(view.pricedCalls, 0);
});

test('单次调用：高峰 flash 1M 未命中 = 2 元', () => {
  const state = applyCostEvent(createCostState(), message({ usage: usage({ miss: 1_000_000 }) }));
  const view = viewCostState(state);
  assert.equal(view.microFen, 200_000_000);
  assert.equal(view.yuan, '¥ 2.00CNY');
  assert.equal(view.peakMicroFen, 200_000_000);
  assert.equal(view.offPeakMicroFen, 0);
});

test('同 turn/step 的后一个样本替换前一个，不叠加', () => {
  let state = createCostState();
  state = applyCostEvent(state, message({ usage: usage({ miss: 1_000_000 }) }));
  state = applyCostEvent(state, message({ usage: usage({ miss: 500_000 }) }));
  const view = viewCostState(state);
  assert.equal(view.microFen, 100_000_000, '应只保留 0.5M 未命中在高峰的 1 元');
  assert.equal(view.pricedCalls, 1);
});

test('llm/retry-started 结束替换作用域，之后的同 step 样本是新增', () => {
  let state = createCostState();
  state = applyCostEvent(state, message({ usage: usage({ miss: 1_000_000 }) }));
  state = applyCostEvent(state, { type: 'llm/retry-started', seq: 2, time: PEAK_TIME, data: { turn: 1, step: 1 } });
  state = applyCostEvent(state, message({ usage: usage({ out: 1_000_000 }) }));
  const view = viewCostState(state);
  // 2 元（高峰 1M 未命中）+ 8 元（高峰 1M 输出）
  assert.equal(view.microFen, 1_000_000_000);
  assert.equal(view.pricedCalls, 2);
});

test('不同 step 的样本各自累计', () => {
  let state = createCostState();
  state = applyCostEvent(state, message({ step: 1, usage: usage({ out: 1_000_000 }) }));
  state = applyCostEvent(state, message({ step: 2, usage: usage({ out: 1_000_000 }) }));
  assert.equal(viewCostState(state).microFen, 1_600_000_000);
});

test('没有 usage 的 assistant/message 记为未计价，不改变金额', () => {
  let state = createCostState();
  state = applyCostEvent(state, message({ usage: usage({ miss: 1_000_000 }) }));
  const before = state.microFen;
  state = applyCostEvent(state, message({ step: 2 }));
  assert.equal(state.microFen, before);
  assert.equal(viewCostState(state).unpricedCalls, 1);
});

test('无关事件返回同一状态引用（避免无意义的重发布）', () => {
  const state = createCostState();
  const same = applyCostEvent(state, { type: 'tool/call', seq: 3, time: PEAK_TIME, data: {} });
  assert.equal(Object.is(same, state), true);
});

test('峰谷拆分：一次高峰 + 一次空闲分别归入各自桶', () => {
  let state = createCostState();
  state = applyCostEvent(state, message({ step: 1, time: PEAK_TIME, usage: usage({ miss: 1_000_000 }) }));
  state = applyCostEvent(state, message({ step: 2, time: OFF_TIME, usage: usage({ miss: 1_000_000 }) }));
  const view = viewCostState(state);
  assert.equal(view.peakMicroFen, 200_000_000);
  assert.equal(view.offPeakMicroFen, 100_000_000);
  assert.equal(view.microFen, 300_000_000);
});

test('按模型拆分，未知模型回落到兜底模型并计入 estimatedCalls', () => {
  let state = createCostState();
  state = applyCostEvent(state, message({ step: 1, model: 'deepseek-v4-pro', usage: usage({ out: 1_000_000 }) }));
  state = applyCostEvent(state, message({ step: 2, model: 'brand-new-model', usage: usage({ out: 1_000_000 }) }));
  const view = viewCostState(state);
  const byModel = Object.fromEntries(view.models.map((row) => [row.model, row]));
  assert.equal(byModel['deepseek-v4-pro'].microFen, 2_700_000_000);
  assert.equal(byModel['deepseek-flash'].microFen, 800_000_000);
  assert.equal(byModel['deepseek-flash'].estimatedCalls, 1);
  assert.equal(view.estimatedCalls, 1);
});

test('token 三桶总账与 usage 胶囊同口径', () => {
  let state = createCostState();
  state = applyCostEvent(state, message({ step: 1, usage: usage({ miss: 5829, hit: 39552, out: 202 }) }));
  state = applyCostEvent(state, message({ step: 2, usage: usage({ miss: 3367, hit: 45568, out: 309 }) }));
  const view = viewCostState(state);
  assert.deepEqual(view.tokens, { uncached: 9196, cacheRead: 85120, output: 511 });
});

test('视图是纯 JSON，可被投影 wire 序列化', () => {
  const state = applyCostEvent(createCostState(), message({ usage: usage({ miss: 100, hit: 200, out: 300 }) }));
  const view = viewCostState(state);
  assert.deepEqual(JSON.parse(JSON.stringify(view)), view);
});

test('本回合费用：turn/start 归零，之后的调用累加', () => {
  let state = createCostState();
  state = applyCostEvent(state, { type: 'turn/start', seq: 0, time: PEAK_TIME, data: { turn: 1 } });
  state = applyCostEvent(state, message({ turn: 1, step: 1, usage: usage({ out: 1_000_000 }) }));
  assert.equal(viewCostState(state).turnYuan, '¥ 8.00CNY');
  state = applyCostEvent(state, message({ turn: 1, step: 2, usage: usage({ out: 1_000_000 }) }));
  assert.equal(viewCostState(state).turnYuan, '¥ 16.00CNY');
  // 新回合归零，会话总额保留
  state = applyCostEvent(state, { type: 'turn/start', seq: 9, time: PEAK_TIME, data: { turn: 2 } });
  assert.equal(viewCostState(state).turnYuan, '¥ 0.00CNY');
  assert.equal(viewCostState(state).yuan, '¥ 16.00CNY');
  state = applyCostEvent(state, message({ turn: 2, step: 1, usage: usage({ miss: 1_000_000 }) }));
  assert.equal(viewCostState(state).turnYuan, '¥ 2.00CNY');
  assert.equal(viewCostState(state).yuan, '¥ 18.00CNY');
});

test('本回合费用与同 step 替换保持一致（替换而非累加）', () => {
  let state = createCostState();
  state = applyCostEvent(state, { type: 'turn/start', seq: 0, time: PEAK_TIME, data: { turn: 1 } });
  state = applyCostEvent(state, message({ step: 1, usage: usage({ out: 1_000_000 }) }));
  state = applyCostEvent(state, message({ step: 1, usage: usage({ out: 500_000 }) }));
  assert.equal(viewCostState(state).turnYuan, '¥ 4.00CNY');
});

test('本回合费用不受跨回合的旧样本影响', () => {
  let state = createCostState();
  state = applyCostEvent(state, { type: 'turn/start', seq: 0, time: PEAK_TIME, data: { turn: 1 } });
  state = applyCostEvent(state, message({ turn: 1, step: 1, usage: usage({ miss: 1_000_000 }) }));
  state = applyCostEvent(state, { type: 'turn/start', seq: 4, time: PEAK_TIME, data: { turn: 2 } });
  state = applyCostEvent(state, message({ turn: 2, step: 1, usage: usage({ miss: 1_000_000 }) }));
  assert.equal(viewCostState(state).turnYuan, '¥ 2.00CNY');
  assert.equal(viewCostState(state).yuan, '¥ 4.00CNY');
});

test('旧检查点没有 turn 字段时仍可继续折叠（增量字段不要求清缓存）', () => {
  const legacy = createCostState();
  delete legacy.turn;
  const view = viewCostState(legacy);
  assert.equal(view.turnYuan, '¥ 0.00CNY');
  const next = applyCostEvent(legacy, message({ step: 1, usage: usage({ out: 1_000_000 }) }));
  assert.equal(viewCostState(next).turnYuan, '¥ 8.00CNY');
  assert.equal(viewCostState(next).yuan, '¥ 8.00CNY');
});

test('旧状态经 stateSchema 归一化后保留金额，只补默认 turn', () => {
  const legacy = createCostState();
  delete legacy.turn;
  const parsed = { ...legacy };
  assert.equal(viewCostState(parsed).yuan, '¥ 0.00CNY');
});
