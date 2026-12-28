/**
 * host 半边的契约测试：投影单元形状 + RPC 方法的数据路径。
 *
 * 这里不做真实账户调用（要联网、要登录），只验证**形状与降级**：账户缺席/未登录时
 * 必须返回可解释的状态，而不是抛一个 UI 无法呈现的异常。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { costProjection, createMethods, readSessionCost, SEARCH_TOOLS, RPC_PATH } from '../lib/index.js';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** 造一个最小 host ctx。 */
function stubCtx(services = {}) {
  return { get: (name) => services[name], logger: { warn: () => {}, info: () => {} } };
}

test('投影单元声明了唯一 key 与非负 stateVersion', () => {
  assert.equal(costProjection.key, 'sessionCost');
  assert.equal(Number.isSafeInteger(costProjection.stateVersion), true);
  assert.equal(costProjection.stateVersion >= 1, true);
  assert.equal(typeof costProjection.init, 'function');
  assert.equal(typeof costProjection.apply, 'function');
  assert.equal(typeof costProjection.stateSchema.parse, 'function');
  assert.equal(typeof costProjection.wire.viewSchema.parse, 'function');
  assert.equal(typeof costProjection.wire.view, 'function');
});

test('投影 apply 会折叠 assistant/message 并输出可序列化视图', () => {
  const event = {
    type: 'assistant/message',
    seq: 1,
    time: Date.UTC(2026, 10, 4, 2, 0, 0), // 2026-11-04 10:00 北京时间（高峰）
    data: {
      turn: 1,
      step: 1,
      usage: { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 1_000_000 },
      message: { source: { provider: 'deepseek-account', model: 'deepseek-flash' } },
    },
  };
  const state = costProjection.apply(costProjection.init(), event);
  const view = costProjection.wire.view(state);
  assert.equal(view.yuan, '¥ 2.00CNY');
  assert.equal(view.peakYuan, '¥ 2.00CNY');
  assert.deepEqual(JSON.parse(JSON.stringify(view)), view);
});

test('投影把 web_search 记成按次费用，且不计入模型费用', () => {
  const state = costProjection.apply(costProjection.init(), { type: 'tool/call', seq: 2, time: Date.now(), data: { name: 'web_search' } });
  const view = costProjection.wire.view(state);
  assert.equal(view.searchCalls, 1);
  assert.equal(view.searchYuan, '<¥ 0.01CNY');
  assert.equal(view.modelYuan, '¥ 0.00CNY');
});

test('只认 DeepSeek 侧的网页工具名，别的工具不计费', () => {
  assert.deepEqual([...SEARCH_TOOLS].sort(), ['web_fetch', 'web_search']);
  const state = costProjection.apply(costProjection.init(), { type: 'tool/call', seq: 3, time: Date.now(), data: { name: 'mcp__one-search__one_search' } });
  assert.equal(costProjection.wire.view(state).searchCalls, 0);
});

test('RPC 路径与客户端约定一致', () => {
  assert.equal(RPC_PATH, '/api/cost-meter/rpc');
});

test('bundle patch 注入的包名与 package.json 一致', () => {
  const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8');
  const match = patch.match(/^\s+name: '([^']+)'/m);
  assert.equal(match?.[1], packageJson.name);
});

test('status 暴露当前价目段、模型清单与核对日期', () => {
  const methods = createMethods(stubCtx());
  const status = methods.status();
  assert.equal(status.currency, 'CNY');
  assert.equal(status.current.models.includes('deepseek-flash'), true);
  assert.equal(status.current.models.includes('deepseek-v4-pro'), true);
  assert.equal(/^\d{4}-\d{2}-\d{2}$/.test(status.current.verifiedAt), true);
  assert.equal(status.current.source.includes('api-docs.deepseek.com'), true);
  assert.equal(status.current.peakMultiplier, 2);
});

test('账户服务缺席时 balance 抛可读错误而不是崩溃', async () => {
  const methods = createMethods(stubCtx());
  await assert.rejects(() => methods.balance(), /账户服务不可用/);
});

test('未登录时 balance 返回 signedIn=false 而不是抛错', async () => {
  const account = {
    getState: async () => ({ status: 'signed-out', links: { usageUrl: 'https://platform.test/usage', topUpUrl: 'https://platform.test/topup' }, attempt: null }),
    getBalance: async () => null,
  };
  const methods = createMethods(stubCtx({ deepseekAccount: account }));
  const value = await methods.balance();
  assert.equal(value.signedIn, false);
  assert.deepEqual(value.wallets, []);
  assert.equal(value.usageUrl, 'https://platform.test/usage');
});

test('登录后 balance 透传钱包与赠金，并带上采样时间', async () => {
  const account = {
    getState: async () => ({ status: 'credential-stored', links: { usageUrl: 'https://platform.test/usage', topUpUrl: 'https://platform.test/topup' }, attempt: null }),
    getBalance: async () => ({ status: 'ready', value: [{ currency: 'CNY', balance: '42.5' }], bonusWallets: [{ currency: 'CNY', balance: '5' }] }),
  };
  const methods = createMethods(stubCtx({ deepseekAccount: account }));
  const value = await methods.balance({ locale: 'zh-CN' });
  assert.equal(value.signedIn, true);
  assert.deepEqual(value.wallets, [{ currency: 'CNY', balance: '42.5' }]);
  assert.deepEqual(value.bonusWallets, [{ currency: 'CNY', balance: '5' }]);
  assert.equal(typeof value.at, 'number');
});

test('balance 上报的客户端版本与 package.json 一致，兼容声明针对 DSH 0.4', async () => {
  let client;
  const account = {
    getState: async () => ({ status: 'signed-out', links: {}, attempt: null }),
    getBalance: async (received) => {
      client = received;
      return null;
    },
  };
  const methods = createMethods(stubCtx({ deepseekAccount: account }));
  await methods.balance();
  assert.equal(client.version, packageJson.version);
  assert.equal(packageJson.engines.dsh, '^0.4.0-rc.1');
  assert.equal(packageJson.name, '@hosheali/dsh-cost-meter');
  assert.equal(packageJson.private, undefined);
  assert.equal(packageJson.publishConfig?.access, 'public');
});

test('平台拒绝查询时 balance 抛错（UI 会显示失败原因）', async () => {
  const account = {
    getState: async () => ({ status: 'credential-stored', links: {}, attempt: null }),
    getBalance: async () => ({ status: 'failed' }),
  };
  const methods = createMethods(stubCtx({ deepseekAccount: account }));
  await assert.rejects(() => methods.balance(), /平台拒绝/);
});

test('活的子会话通过 getProjections 读取实时投影', async () => {
  const live = { id: 'live-child' };
  const view = { microFen: 1234, yuan: '¥ 0.00CNY', pricedCalls: 2, tokens: { uncached: 1, cacheRead: 0, output: 0 }, models: [] };
  const ctx = stubCtx({
    sessions: { get: (id) => (id === live.id ? live : undefined) },
    sessionProjections: {
      getProjections: (session, keys) => {
        assert.equal(session, live);
        assert.deepEqual(keys, ['sessionCost']);
        return { values: { sessionCost: view } };
      },
    },
  });

  const result = await readSessionCost(ctx, live.id, undefined);
  assert.equal(result.source, 'live');
  assert.equal(result.view, view);
  assert.equal(result.running, false);
});

test('已结束子会话通过 getProjectionsFromCache 零 I/O 读取', async () => {
  const header = { id: 'cold-child', parentSession: 'root' };
  const view = { microFen: 4321, yuan: '¥ 0.00CNY', pricedCalls: 3, tokens: { uncached: 1, cacheRead: 0, output: 0 }, models: [] };
  let opened = 0;
  const ctx = stubCtx({
    sessionProjections: {
      getProjectionsFromCache: (received, keys) => {
        assert.equal(received, header);
        assert.deepEqual(keys, ['sessionCost']);
        return { values: { sessionCost: view } };
      },
    },
    sessionPersistence: {
      open: async () => {
        opened += 1;
        throw new Error('不应触发冷读');
      },
    },
  });

  const result = await readSessionCost(ctx, header.id, header);
  assert.equal(result.source, 'cache');
  assert.equal(result.view, view);
  assert.equal(opened, 0);
});
