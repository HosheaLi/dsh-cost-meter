/**
 * client 半边的契约与一致性测试。
 *
 * client bundle 只 require `react`，所以这里用一个占位 `react` 把它加载起来，
 * 只测 factory 暴露的 `__logic`（金额换算/格式化/钱包汇总）—— 不渲染组件。
 *
 * 最重要的一条：**客户端与宿主侧的金额格式化必须逐位一致**。两边各写了一份实现
 * （宿主用 node，客户端不能用宿主模块），一旦漂移，弹层里的数字会和胶囊、和离线
 * 脚本对不上，而那正是这个插件的全部意义。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { formatMoney } from '../lib/pricing.js';

const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

/** 用最小 react 桩把 client bundle 加载起来，返回它的 `__logic`。 */
function loadClientLogic() {
  const source = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8');
  let captured;
  let registrationId;
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition) {
        registrationId = definition.id;
        captured = definition.factory(() => ({
          createElement: () => null,
          Fragment: 'fragment',
          useEffect: () => {},
          useMemo: (fn) => fn(),
          useRef: () => ({ current: null }),
          useState: (value) => [value, () => {}],
          }));
        },
      },
      localStorage: { getItem: () => null, setItem: () => {} },
      innerWidth: 1280,
      innerHeight: 800,
    },
    document: { addEventListener: () => {}, removeEventListener: () => {} },
    navigator: { language: 'zh-CN' },
    fetch: () => Promise.reject(new Error('no network in tests')),
  };
  // 只读执行，不触及网络：bundle 顶层只做定义。
  new Function('window', 'document', 'navigator', 'fetch', source)(sandbox.window, sandbox.document, sandbox.navigator, sandbox.fetch);
  assert.equal(typeof captured?.__logic, 'object');
  assert.equal(registrationId, packageJson.name);
  return captured.__logic;
}

const logic = loadClientLogic();

test('bundle 暴露的桶与宿主侧命名空间一致', () => {
  assert.equal(typeof logic.decimalToMicroFen, 'function');
  assert.equal(typeof logic.fmtMoney, 'function');
  assert.equal(typeof logic.walletSummary, 'function');
  assert.equal(Object.keys(logic.ZH).length, Object.keys(logic.EN).length);
});

test('平台余额字符串按十进制精确转成微分，不经过浮点', () => {
  assert.equal(logic.decimalToMicroFen('0'), 0);
  assert.equal(logic.decimalToMicroFen('1'), 100000000);
  assert.equal(logic.decimalToMicroFen('12.34'), 1234000000);
  assert.equal(logic.decimalToMicroFen('0.00000001'), 1);
  assert.equal(logic.decimalToMicroFen('123.456789012'), 12345678901);
  assert.equal(logic.decimalToMicroFen('bad'), 0);
});

test('客户端金额格式化与宿主侧逐位一致（0 到 20 元的密集采样）', () => {
  const samples = [0, 1, 2, 999, 2000, 123456, 2_000_000, 12_345_678, 100_000_000, 250_000_000, 1_234_500_000, 2_000_000_000];
  for (const microFen of samples) {
    assert.equal(logic.fmtMoney(microFen), formatMoney(microFen), `microFen=${microFen}`);
  }
  // 再扫一遍整元区间，确保进位/截断规则没有分支差异
  for (let yuan = 0; yuan <= 20; yuan += 1) {
    const microFen = yuan * 100_000_000 + 4_321_000;
    assert.equal(logic.fmtMoney(microFen), formatMoney(microFen), `microFen=${microFen}`);
  }
});

test('钱包汇总：优先同币种，赠金独立，总差额为两者之和', () => {
  const summary = logic.walletSummary(
    [{ currency: 'CNY', balance: '10.5' }],
    [{ currency: 'CNY', balance: '2.25' }],
    'CNY',
  );
  assert.equal(summary.totalMicroFen, 1275000000);
  assert.equal(summary.bonus.microFen, 225000000);
  assert.equal(summary.currency, 'CNY');
});

test('钱包为空时不编造 0 元余额', () => {
  const summary = logic.walletSummary(undefined, undefined, 'CNY');
  assert.equal(summary.normal, null);
  assert.equal(summary.bonus, null);
  assert.equal(summary.totalMicroFen, 0);
});

test('胶囊标签去掉重复的币种符号，但保留负号与不足一分标记', () => {
  const strip = logic.stripCurrencySymbol;
  assert.equal(strip('¥ 2.14CNY'), '2.14CNY');
  assert.equal(strip('¥ 1,712.78CNY'), '1,712.78CNY');
  assert.equal(strip('<¥ 0.01CNY'), '<0.01CNY');
  assert.equal(strip('-¥ 15.00CNY'), '-15.00CNY');
  assert.equal(strip('$ 2.00USD'), '2.00USD');
  assert.equal(strip('¥ 0.00CNY'), '0.00CNY');
});
