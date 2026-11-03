/**
 * 费用投影的纯折叠：把 durable 会话事件折成「本会话花了多少」。
 *
 * 语义**刻意镜像**宿主自带的 `tokenUsage` 投影（`@deepseek-ai/dsh-token-meter`
 * 的 `usage-projection.js`），这样费用与「用量」胶囊的 token 总账天然一致：
 *
 *  - 取 `assistant/message` 上的 provider 上报 usage；没有 usage 的调用（被中断、
 *    或被截断的 host 消息）只计数、不计费 —— 我们不猜没被上报的 token。
 *  - 同 `turn`/`step` 的后一个样本**替换**前一个（一次 step 只结算一次）。
 *  - `llm/retry-started` 结束替换作用域，让它之后的样本作为新增计费。
 *  - 与计价无关的事件返回**同一个状态引用**，避免无意义的重发布。
 *
 * @module dsh-cost-meter/fold
 */

import { attemptCost, searchCost, formatMoney, PRICING } from './pricing.js';

/** 空状态。冻结以防被下游就地修改。 */
export const EMPTY_COST_STATE = Object.freeze({
  microFen: 0,
  peakMicroFen: 0,
  offPeakMicroFen: 0,
  searchMicroFen: 0,
  searchCalls: 0,
  tokens: Object.freeze({ uncached: 0, cacheRead: 0, output: 0 }),
  models: Object.freeze({}),
  turn: Object.freeze({ id: 0, microFen: 0 }),
  last: null,
  pricedCalls: 0,
  unpricedCalls: 0,
  estimatedCalls: 0,
});

/**
 * 新建一个可变的初始状态（投影的 `init`）。
 * @returns 初始状态。
 */
export function createCostState() {
  return {
    microFen: 0,
    peakMicroFen: 0,
    offPeakMicroFen: 0,
    searchMicroFen: 0,
    searchCalls: 0,
    tokens: { uncached: 0, cacheRead: 0, output: 0 },
    models: {},
    turn: { id: 0, microFen: 0 },
    last: null,
    pricedCalls: 0,
    unpricedCalls: 0,
    estimatedCalls: 0,
  };
}

function addTokens(a, b) {
  return {
    uncached: a.uncached + b.uncached,
    cacheRead: a.cacheRead + b.cacheRead,
    output: a.output + b.output,
  };
}

function subTokens(a, b) {
  return {
    uncached: a.uncached - b.uncached,
    cacheRead: a.cacheRead - b.cacheRead,
    output: a.output - b.output,
  };
}

function adjustModel(models, model, deltaMicroFen, deltaTokens, { estimated = false, calls = 0 } = {}) {
  const key = String(model);
  const previous = models[key] ?? {
    microFen: 0,
    tokens: { uncached: 0, cacheRead: 0, output: 0 },
    calls: 0,
    estimatedCalls: 0,
  };
  const next = {
    microFen: previous.microFen + deltaMicroFen,
    tokens: addTokens(previous.tokens, deltaTokens),
    calls: previous.calls + calls,
    estimatedCalls: previous.estimatedCalls + (estimated ? calls : 0),
  };
  const copy = { ...models };
  if (next.calls <= 0 && next.microFen <= 0) delete copy[key];
  else copy[key] = next;
  return copy;
}

/** 从状态里减掉一份贡献（用于同 step 的样本替换）。 */
function subtract(state, contribution) {
  if (contribution === undefined) return state;
  const { microFen, peak, model, estimated, tokens } = contribution;
  return {
    ...state,
    microFen: state.microFen - microFen,
    peakMicroFen: state.peakMicroFen - (peak ? microFen : 0),
    offPeakMicroFen: state.offPeakMicroFen - (peak ? 0 : microFen),
    tokens: subTokens(state.tokens, tokens),
    models: adjustModel(state.models, model, -microFen, {
      uncached: -tokens.uncached,
      cacheRead: -tokens.cacheRead,
      output: -tokens.output,
    }, { estimated, calls: -1 }),
    turn: { ...state.turn, microFen: state.turn.microFen - microFen },
    pricedCalls: state.pricedCalls - 1,
    estimatedCalls: state.estimatedCalls - (estimated ? 1 : 0),
  };
}

/** 往状态里加一份贡献。 */
function add(state, contribution) {
  const { microFen, peak, model, estimated, tokens } = contribution;
  return {
    ...state,
    microFen: state.microFen + microFen,
    peakMicroFen: state.peakMicroFen + (peak ? microFen : 0),
    offPeakMicroFen: state.offPeakMicroFen + (peak ? 0 : microFen),
    tokens: addTokens(state.tokens, tokens),
    models: adjustModel(state.models, model, microFen, tokens, { estimated, calls: 1 }),
    turn: { ...state.turn, microFen: state.turn.microFen + microFen },
    pricedCalls: state.pricedCalls + 1,
    estimatedCalls: state.estimatedCalls + (estimated ? 1 : 0),
  };
}

function sameContribution(a, b) {
  return (
    a.microFen === b.microFen &&
    a.peak === b.peak &&
    a.model === b.model &&
    a.estimated === b.estimated &&
    a.tokens.uncached === b.tokens.uncached &&
    a.tokens.cacheRead === b.tokens.cacheRead &&
    a.tokens.output === b.tokens.output
  );
}

/**
 * 折叠一个事件。
 * @param state - 当前状态。
 * @param event - durable 会话事件（`{ type, time, data }`）。
 * @param table - 价目表，默认 {@link PRICING}。
 * @returns 新状态；与计价无关时返回**同一个引用**。
 */
export function applyCostEvent(state, event, table = PRICING) {
  // 旧检查点可能没有 turn 字段（本字段是后加的）：就地补一个，而不是让整条会话失败。
  const turnState = state.turn ?? { id: 0, microFen: 0 };
  const withTurn = turnState === state.turn ? state : { ...state, turn: turnState };

  if (event?.type === 'turn/start') {
    const id = event.data?.turn ?? 0;
    if (turnState.id === id) return withTurn;
    return { ...withTurn, turn: { id, microFen: 0 } };
  }

  if (event?.type === 'llm/retry-started') {
    const { turn, step } = event.data ?? {};
    if (state.last !== null && state.last.turn === turn && state.last.step === step) {
      return { ...state, last: null };
    }
    return state;
  }

  if (event?.type !== 'assistant/message') return state;

  const usage = event.data?.usage;
  if (usage === undefined || usage === null) {
    return { ...state, unpricedCalls: state.unpricedCalls + 1 };
  }

  const turn = event.data.turn;
  const step = event.data.step;
  const model = event.data.message?.source?.model ?? 'unknown';
  const tokens = {
    uncached: usage.inputTokens ?? 0,
    cacheRead: usage.cacheReadTokens ?? 0,
    output: usage.outputTokens ?? 0,
  };
  const priced = attemptCost(
    {
      time: event.time,
      model,
      uncachedInputTokens: tokens.uncached,
      cacheReadTokens: tokens.cacheRead,
      cacheWriteTokens: usage.cacheWriteTokens ?? 0,
      outputTokens: tokens.output,
    },
    table,
  );
  const contribution = { microFen: priced.microFen, peak: priced.peak, model: priced.model, estimated: priced.estimated, tokens };

  const previous = withTurn.last !== null && withTurn.last.turn === turn && withTurn.last.step === step ? withTurn.last.contribution : undefined;
  if (previous !== undefined && sameContribution(previous, contribution)) return withTurn;

  const replaced = subtract(withTurn, previous);
  return { ...add(replaced, contribution), last: { turn, step, contribution } };
}

/**
 * 记录一次 Search / Fetch 请求（DeepSeek 从 2026-11-01 起按次计费）。
 * @param state - 当前状态。
 * @param count - 成功请求次数。
 * @param table - 价目表。
 * @returns 新状态；`count` 为 0 时返回同一引用。
 */
export function applySearchEvent(state, count = 1, table = PRICING) {
  if (!(count > 0)) return state;
  const segment = table.segments.at(-1);
  const cost = searchCost(count, segment);
  return {
    ...state,
    searchMicroFen: state.searchMicroFen + cost,
    searchCalls: state.searchCalls + count,
  };
}

/**
 * 投影的 wire 视图：把内部状态投影成客户端直接渲染的纯 JSON。
 * @param state - 折叠状态。
 * @returns 可序列化视图。
 */
export function viewCostState(state) {
  const total = state.microFen + state.searchMicroFen;
  const turnMicroFen = state.turn?.microFen ?? 0;
  const models = Object.entries(state.models)
    .map(([model, value]) => ({
      model,
      microFen: value.microFen,
      yuan: formatMoney(value.microFen),
      tokens: value.tokens,
      calls: value.calls,
      estimatedCalls: value.estimatedCalls,
    }))
    .sort((a, b) => b.microFen - a.microFen);
  return {
    version: 2,
    microFen: total,
    yuan: formatMoney(total),
    modelMicroFen: state.microFen,
    modelYuan: formatMoney(state.microFen),
    peakMicroFen: state.peakMicroFen,
    peakYuan: formatMoney(state.peakMicroFen),
    offPeakMicroFen: state.offPeakMicroFen,
    offPeakYuan: formatMoney(state.offPeakMicroFen),
    searchMicroFen: state.searchMicroFen,
    searchYuan: formatMoney(state.searchMicroFen),
    searchCalls: state.searchCalls,
    tokens: state.tokens,
    models,
    pricedCalls: state.pricedCalls,
    unpricedCalls: state.unpricedCalls,
    estimatedCalls: state.estimatedCalls,
    turnMicroFen,
    turnYuan: formatMoney(turnMicroFen),
  };
}
