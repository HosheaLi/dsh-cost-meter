/**
 * @hosheali/dsh-cost-meter —— client 半边（浏览器）。
 *
 * 手写 bundle：`window.__ModuleLoader__.load({ id, factory })`，factory 内只 require
 * 平台种子 `react`，不 require 任何 `@deepseek-ai/*` 包（那会随宿主版本漂移）。
 *
 * 落点是 `conversation.composer.dock` 的 `cost` 单元（order 2），紧挨宿主自带的
 * `activity`(0) 与 `usage`(1) 两枚胶囊右侧。数据来自 host 注册的 `sessionCost` 投影
 * （`useProjection('sessionCost')`），不轮询、不重放日志。
 *
 * 弹层里除了明细，还有**上游对账**：调 `POST /api/cost-meter/rpc` 读账户余额。
 * 余额是唯一权威的「钱」信号 —— 模型响应里没有费用字段，所以本地推算只能靠它核对；
 * 而余额是账户级的，因此对账只在「两次采样之间」比较增量，并明确提示这一局限。
 *
 * 样式只依赖 `--dsw-alias-*` / `--dsw-radius-*` 主题 token，class 前缀 `dscm-`。
 *
 * @module @hosheali/dsh-cost-meter/client
 */

window.__ModuleLoader__.load({
  id: '@hosheali/dsh-cost-meter',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;

    const React = require('react');
    const { createElement: h, useEffect, useLayoutEffect, useMemo, useRef, useState } = React;

    /**
     * 尽量用 `react-dom` 的 portal 把浮层挂到 `document.body`。
     *
     * 输入框那一列里存在会让 `position: fixed` 相对它定位的祖先（宿主自己的统计弹层就是
     * portal 到 body 的），不跳出去的话弹层会按祖先盒子定位、跑到视口右侧外面。
     * `react-dom` 不是平台种子，拿不到就退化为原地渲染（此时靠视口边缘对齐兜底）。
     */
    let createPortal;
    for (const specifier of ['react-dom', 'react-dom/client']) {
      try {
        const loaded = require(specifier);
        const candidate = loaded?.createPortal ?? loaded?.default?.createPortal;
        if (typeof candidate === 'function') {
          createPortal = candidate;
          break;
        }
      } catch {
        /* 这个入口不可用，试下一个 */
      }
    }

    /** RPC 路径必须与 host 半边的 `RPC_PATH` 一致。 */
    const RPC_PATH = '/api/cost-meter/rpc';
    /** 本插件的 locale 命名空间。 */
    const NS = 'dsh-cost-meter';
    /** 余额查询要走平台，给足超时但不无限等。 */
    const RPC_TIMEOUT_MS = 20000;
    /** 对账基线的本地存储键。 */
    const BASELINE_KEY = 'dsh-cost-meter:balance-baseline';
    /** 1 微分 = 1e-6 分 = 1e-8 元，与 host 侧一致。 */
    const MICRO_FEN_PER_YUAN = 100000000;

    const ZH = {
      'pill.aria': '本会话费用 {amount}，点开查看明细与对账',
      'dialog.title': '本会话费用',
      'dialog.estimated': '估算',
      'section.main': '主会话',
      'section.children': '子会话（{count} 个）',
      'children.none': '这个对话没有派生子会话。',
      'children.running': '运行中',
      'children.summary': '子会话合计',
      'children.total': '本对话合计',
      'children.unavailable': '子会话费用暂不可用。',
      'pill.title': '主会话 {self} ｜ 子会话 {children}',
      'turnLine': '本回合',
      'period.now': '现在',
      'period.peak': '高峰',
      'period.offPeak': '空闲',
      'period.weekend': '周末',
      'period.holiday': '法定节假日',
      'period.switchToPeak': '{time} 转高峰',
      'period.switchToOff': '{time} 转空闲',
      'holidays.subscribed': '节假日订阅：{years} · 更新于 {at}',
      'holidays.builtin': '节假日使用内置表（2026）',
      'section.split': '峰谷拆分',
      'section.tokens': 'token 三桶',
      'section.models': '按模型',
      'section.price': '计价依据',
      'peak': '高峰段',
      'offPeak': '空闲段',
      'uncached': '未命中输入',
      'cacheRead': '命中输入',
      'output': '输出',
      'search': '网页工具',
      'calls': '{count} 次',
      'callsUnit': '次',
      'pricedCalls': '已计价调用',
      'unpricedCalls': '未上报 usage',
      'unpricedNote': '有 {count} 次调用没有上报 usage（中断或被截断），未计费。',
      'estimatedNote': '有 {count} 次调用的模型不在价目表中，按兜底模型估算。',
      'price.source': '价目来源',
      'price.verified': '核对日期',
      'price.open': '打开官网价目',
      'price.note': '按每次调用发生时刻的峰谷价计费；空闲价为高峰价的一半。',
      'price.sync': '检查价目更新',
      'price.syncing': '检查中…',
      'price.latest': '价目已是最新。',
      'price.diff': '发现 {count} 处价目变化：',
      'price.apply': '应用新价目',
      'price.applied': '已应用新价目（{from} 生效）。此前发生的调用仍按当时的价格计。',
      'price.syncFailed': '检查失败：{error}',
      'price.change': '{path}：{before} → {after}',
      'price.syncCaveat': '应用后只影响之后的调用；已发生的调用仍按当时的价格计，历史金额不会跳变。',
      'reconcile.title': '上游对账',
      'reconcile.intro': '模型响应里没有费用字段，余额是唯一权威口径。点下面按钮读一次账户余额。',
      'reconcile.read': '读余额',
      'reconcile.reading': '读取中…',
      'reconcile.signedOut': '未登录账户，读不到余额。',
      'reconcile.failed': '读余额失败：{error}',
      'reconcile.baseline': '已记录基线（{at}）。继续用一会儿再点一次，就能看到这段区间的余额变化与本地推算的对比。',
      'reconcile.delta': '距上次采样 {span}：余额变化 {spend}，本地推算 {estimate}，比值 {ratio}',
      'reconcile.ratioGood': '（与价目一致）',
      'reconcile.ratioHigh': '（实际花得比推算多，可能是价目上调或有未计入的费用）',
      'reconcile.ratioLow': '（实际花得比推算少，可能有活动折扣或赠金抵扣）',
      'reconcile.caveat': '余额是账户级的：同一时段网页版、其它会话、其它客户端的消费也会算进这个差值，所以它是对账入口，不是断言。',
      'reconcile.balanceNow': '当前余额',
      'reconcile.bonus': '赠金',
      'reconcile.usagePage': '打开平台用量页',
      'dialog.close': '关闭',
      'dialog.empty': '本会话还没有可计费的调用。',
      'unknownModel': '（未知模型，按兜底价）',
    };

    const EN = {
      'pill.aria': 'This session cost {amount}. Open details and reconciliation.',
      'dialog.title': 'Session cost',
      'dialog.estimated': 'estimate',
      'section.main': 'Main session',
      'section.children': 'Sub-sessions ({count})',
      'children.none': 'This conversation spawned no sub-sessions.',
      'children.running': 'running',
      'children.summary': 'Sub-session total',
      'children.total': 'Conversation total',
      'children.unavailable': 'Sub-session costs are unavailable right now.',
      'pill.title': 'Main session {self} ｜ Sub-sessions {children}',
      'turnLine': 'This turn',
      'period.now': 'Now',
      'period.peak': 'Peak',
      'period.offPeak': 'Off-peak',
      'period.weekend': 'Weekend',
      'period.holiday': 'Public holiday',
      'period.switchToPeak': 'peak at {time}',
      'period.switchToOff': 'off-peak at {time}',
      'holidays.subscribed': 'Holiday data: {years} · updated {at}',
      'holidays.builtin': 'Holidays: built-in 2026 table',
      'section.split': 'Peak / off-peak',
      'section.tokens': 'Tokens',
      'section.models': 'By model',
      'section.price': 'Pricing source',
      'peak': 'Peak',
      'offPeak': 'Off-peak',
      'uncached': 'Input (cache miss)',
      'cacheRead': 'Input (cache hit)',
      'output': 'Output',
      'search': 'Web tools',
      'calls': '{count} calls',
      'callsUnit': 'calls',
      'pricedCalls': 'Priced calls',
      'unpricedCalls': 'Calls without usage',
      'unpricedNote': '{count} call(s) reported no usage (interrupted or truncated) and are not billed here.',
      'estimatedNote': '{count} call(s) used a model absent from the price table and were priced with the fallback model.',
      'price.source': 'Price source',
      'price.verified': 'Verified',
      'price.open': 'Open official pricing',
      'price.note': 'Each call is priced at the peak/off-peak rate in force when it ran; off-peak is half of peak.',
      'price.sync': 'Check pricing updates',
      'price.syncing': 'Checking…',
      'price.latest': 'Pricing is up to date.',
      'price.diff': 'Found {count} pricing change(s):',
      'price.apply': 'Apply new pricing',
      'price.applied': 'New pricing applied (effective {from}). Earlier calls keep the prices in force when they ran.',
      'price.syncFailed': 'Check failed: {error}',
      'price.change': '{path}: {before} → {after}',
      'price.syncCaveat': 'Applying affects later calls only; past calls keep the prices in force when they ran, so history never jumps.',
      'reconcile.title': 'Upstream reconciliation',
      'reconcile.intro': 'Model responses carry no cost field, so the wallet balance is the only authoritative figure. Read it once below.',
      'reconcile.read': 'Read balance',
      'reconcile.reading': 'Reading…',
      'reconcile.signedOut': 'Not signed in, so the balance cannot be read.',
      'reconcile.failed': 'Balance read failed: {error}',
      'reconcile.baseline': 'Baseline recorded ({at}). Keep working, then read again to compare the balance movement with the local estimate.',
      'reconcile.delta': 'Since {span}: balance changed {spend}, local estimate {estimate}, ratio {ratio}',
      'reconcile.ratioGood': ' (matches the price table)',
      'reconcile.ratioHigh': ' (charged more than estimated — prices may have changed, or something is not counted)',
      'reconcile.ratioLow': ' (charged less than estimated — a discount or bonus may be at work)',
      'reconcile.caveat': 'The balance is account-wide: web usage, other sessions and other clients in the same window count too, so this is a reconciliation entry point, not a verdict.',
      'reconcile.balanceNow': 'Balance now',
      'reconcile.bonus': 'Bonus',
      'reconcile.usagePage': 'Open platform usage',
      'dialog.close': 'Close',
      'dialog.empty': 'No billable calls in this session yet.',
      'unknownModel': ' (unknown model, fallback price)',
    };

    /** 插件上下文（apply 时赋值，供组件读 locale 快照）。 */
    let pluginCtx;

    /** 当前语言的字典；语言不认识时回落到英文。 */
    function dictionary() {
      let localeId = 'en';
      try {
        localeId = pluginCtx?.locale?.getSnapshot?.()?.id ?? pluginCtx?.locale?.getLocale?.()?.id ?? 'en';
      } catch {
        /* locale 服务缺席或形状变化：用默认字典，绝不因此让组件崩溃 */
      }
      return String(localeId).toLowerCase().startsWith('zh') ? ZH : EN;
    }

    /**
     * 取翻译函数：优先用 slot 注入的 `t`（它已绑定本插件命名空间），否则用内嵌字典。
     * @param props - slot props。
     * @returns `(key, params?) => string`。
     */
    function useT(props) {
      return (key, params) => {
        if (typeof props?.t === 'function') return props.t(key, params);
        const template = dictionary()[key];
        if (typeof template !== 'string') return key;
        if (params === undefined) return template;
        return template.replace(/\{(\w+)\}/g, (match, name) => (params[name] === undefined ? match : String(params[name])));
      };
    }

    /** 调 host 的 RPC。 */
    async function callRpc(method, args) {
      let response;
      try {
        response = await fetch(RPC_PATH, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ method, args: args ?? {} }),
          signal: AbortSignal.timeout(RPC_TIMEOUT_MS),
        });
      } catch (error) {
        if (error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          throw new Error(`请求超时（${RPC_TIMEOUT_MS / 1000} 秒未响应）`);
        }
        throw error;
      }
      let payload;
      try {
        payload = await response.json();
      } catch {
        throw new Error(`RPC 返回了非 JSON（HTTP ${response.status}）`);
      }
      if (payload?.ok !== true) throw new Error(payload?.error ?? `RPC 失败（HTTP ${response.status}）`);
      return payload.value;
    }

    /**
     * 把平台给的十进制余额字符串转成微分整数（不经过浮点）。
     * @param value - 例如 `"12.3456789"`。
     * @returns 微分；无法解析时返回 0。
     */
    function decimalToMicroFen(value) {
      const text = String(value ?? '').trim();
      if (!/^-?\d+(?:\.\d+)?$/.test(text)) return 0;
      const negative = text.startsWith('-');
      const [intPart, fracPart = ''] = (negative ? text.slice(1) : text).split('.');
      const frac = (fracPart + '00000000').slice(0, 8);
      const microFen = Number(intPart) * MICRO_FEN_PER_YUAN + Number(frac);
      return negative ? -microFen : microFen;
    }

    /** 币种 → 符号，与宿主 `formatMoney` 同源。 */
    const CURRENCY_SYMBOL = { CNY: '¥', USD: '$' };

    /** 整数部分加千分位。 */
    function groupThousands(integerText) {
      return integerText.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    }

    /**
     * 官方页面口径的金额：`¥ 1,712.78CNY`（与宿主 `formatMoney` **逐位一致**，
     * 靠 test/client.test.js 的一致性断言守住）。
     * @param microFen - 微分。
     * @param currency - 币种代码。
     * @returns 展示字符串。
     */
    function fmtMoney(microFen, currency) {
      const code = currency ?? 'CNY';
      const symbol = CURRENCY_SYMBOL[code] ?? '';
      if (!Number.isFinite(microFen) || microFen === 0) return `${symbol} 0.00${code}`;
      const negative = microFen < 0;
      const abs = Math.abs(microFen);
      if (abs < 1000000) return `${negative ? '-' : ''}<${symbol} 0.01${code}`;
      const cents = Math.trunc(abs / 1000000);
      const integer = Math.trunc(cents / 100);
      const fraction = cents % 100;
      return `${negative ? '-' : ''}${symbol} ${groupThousands(String(integer))}.${String(fraction).padStart(2, '0')}${code}`;
    }

    /**
     * 去掉金额开头的币种符号：图标已经画了 ¥，标签里再写一次就是两个 ¥。
     * 保留符号前的负号与 `<` 标记：`<¥ 0.01CNY` → `<0.01CNY`，`-¥ 15.00CNY` → `-15.00CNY`。
     * @param text - 已格式化的金额。
     * @returns 去掉符号的文本。
     */
    function stripCurrencySymbol(text) {
      return String(text).replace(/^(-?)(<)?[\u00a5$]\s*/, (_match, sign, lessThan) => `${sign ?? ''}${lessThan ?? ''}`);
    }

    /** 全精度金额，用于悬停提示。 */
    function fmtMoneyExact(microFen, currency) {
      const code = currency ?? 'CNY';
      const symbol = CURRENCY_SYMBOL[code] ?? '';
      if (!Number.isFinite(microFen) || microFen === 0) return `${symbol} 0.00${code}`;
      const negative = microFen < 0;
      const abs = Math.abs(microFen);
      const integer = Math.trunc(abs / 100000000);
      const fraction = String(abs % 100000000).padStart(8, '0').replace(/0+$/, '');
      const text = fraction === '' ? `${groupThousands(String(integer))}.00` : `${groupThousands(String(integer))}.${fraction}`;
      return `${negative ? '-' : ''}${symbol} ${text}${code}`;
    }

    /** 把一个时间戳格式化成 HH:mm:ss。 */
    function clockText(ms) {
      try {
        return new Date(ms).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
      } catch {
        return String(ms);
      }
    }

    /** 把一个时间点格式化成「今天 HH:mm」或「MM-DD HH:mm」。 */
    function pointText(ms) {
      try {
        const at = new Date(ms);
        const now = new Date();
        const sameDay = at.getFullYear() === now.getFullYear() && at.getMonth() === now.getMonth() && at.getDate() === now.getDate();
        const time = at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
        if (sameDay) return time;
        return `${String(at.getMonth() + 1).padStart(2, '0')}-${String(at.getDate()).padStart(2, '0')} ${time}`;
      } catch {
        return String(ms);
      }
    }

    /** 秒数 → 可读跨度。 */
    function spanText(ms) {
      const seconds = Math.max(0, Math.round(ms / 1000));
      if (seconds < 60) return `${seconds} 秒`;
      const minutes = Math.round(seconds / 60);
      if (minutes < 60) return `${minutes} 分钟`;
      const hours = Math.floor(minutes / 60);
      return `${hours} 小时 ${minutes % 60} 分`;
    }

    /** 读本地基线（对账用）。 */
    function readBaseline() {
      try {
        const raw = window.localStorage.getItem(BASELINE_KEY);
        if (raw === null) return null;
        const parsed = JSON.parse(raw);
        if (typeof parsed?.at !== 'number' || typeof parsed?.totalMicroFen !== 'number' || typeof parsed?.estimateMicroFen !== 'number') return null;
        return parsed;
      } catch {
        return null;
      }
    }

    /** 写本地基线。 */
    function writeBaseline(value) {
      try {
        window.localStorage.setItem(BASELINE_KEY, JSON.stringify(value));
      } catch {
        /* 隐私模式等场景写不进去，对账退化为「本次读数」，不影响主功能 */
      }
    }

    /** 从钱包数组里挑出展示金额与总额（优先取与价目同币种的钱包）。 */
    function walletSummary(wallets, bonusWallets, currency) {
      const pick = (list) => {
        const rows = Array.isArray(list) ? list : [];
        return rows.find((row) => row?.currency === currency) ?? rows[0];
      };
      const normal = pick(wallets);
      const bonus = pick(bonusWallets);
      const totalMicroFen = decimalToMicroFen(normal?.balance ?? '0') + decimalToMicroFen(bonus?.balance ?? '0');
      return {
        normal: normal === undefined ? null : { currency: normal.currency, microFen: decimalToMicroFen(normal.balance) },
        bonus: bonus === undefined ? null : { currency: bonus.currency, microFen: decimalToMicroFen(bonus.balance) },
        totalMicroFen,
        currency: normal?.currency ?? bonus?.currency ?? currency,
      };
    }

    // ── 样式 ────────────────────────────────────────────────────────────────

    const CSS = `
.dscm-anchor{min-width:0;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));display:inline-flex}
.dscm-pill{-webkit-app-region:no-drag;app-region:no-drag;box-sizing:border-box;border-radius:var(--dsw-radius-sm);max-width:100%;color:var(--dsw-alias-label-tertiary);background:0 0;border:none;align-items:center;gap:6px;padding:1px 8px;display:inline-flex;font:inherit;font-variant-numeric:tabular-nums;line-height:inherit;white-space:nowrap;cursor:pointer}
.dscm-pill:hover,.dscm-pill[aria-expanded=true]{background:var(--dsw-alias-interactive-bg-hover);color:var(--dsw-alias-label-secondary)}
.dscm-pill svg{flex:none;width:14px;height:14px}
.dscm-label{text-overflow:ellipsis;min-width:0;overflow:hidden;font-variant-numeric:tabular-nums}
.dscm-panel{-webkit-app-region:no-drag;app-region:no-drag;position:fixed;z-index:2147483000;box-sizing:border-box;width:min(380px,calc(100vw - 24px));max-height:min(70vh,560px);overflow:auto;padding:14px 16px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);box-shadow:0 16px 48px rgba(0,0,0,.28);font-size:12px;line-height:18px}
.dscm-head{display:flex;align-items:baseline;justify-content:space-between;gap:12px;margin-bottom:2px}
.dscm-head-title{font-size:13px;font-weight:600}
.dscm-amount{font-size:21px;font-weight:510;line-height:30px;font-variant-numeric:tabular-nums;letter-spacing:.01em;margin-bottom:8px}
.dscm-est{color:var(--dsw-alias-label-tertiary);font-size:11px;font-weight:400}
.dscm-rule{border-top:1px solid var(--dsw-alias-border-l1);margin:10px 0}
.dscm-section{margin:10px 0 4px;color:var(--dsw-alias-label-secondary);font-size:11px;font-weight:600;letter-spacing:.02em}
.dscm-row{display:flex;align-items:baseline;justify-content:space-between;gap:12px;padding:2px 0;min-width:0}
.dscm-key{color:var(--dsw-alias-label-tertiary);min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dscm-value{font-variant-numeric:tabular-nums;white-space:nowrap;flex:none}
.dscm-note{color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px;margin:6px 0 0}
.dscm-warn{color:var(--dsw-alias-state-warn-primary);font-size:11px;line-height:16px;margin:6px 0 0}
.dscm-error{color:var(--dsw-alias-state-error-primary);font-size:11px;line-height:16px;margin:6px 0 0;overflow-wrap:anywhere}
.dscm-tip{-webkit-app-region:no-drag;app-region:no-drag;display:inline-flex;align-items:safe center;gap:8px;position:fixed;z-index:1100;width:max-content;box-sizing:border-box;max-width:min(50vw,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;padding:3px 7px;border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-tooltip-bg);color:var(--dsw-static-neutral-bluish-00);font-size:13px;line-height:20px;white-space:pre-line;overflow-wrap:break-word;pointer-events:none;font-variant-numeric:tabular-nums;animation:dscm-tooltip-in .15s var(--ds-ease-in-out)}
.dscm-tip[data-side=top]{transform:translate(-50%,-100%)}
.dscm-tip-label{min-width:0}
@keyframes dscm-tooltip-in{0%{opacity:0}}
.dscm-child{display:flex;align-items:baseline;gap:8px;box-sizing:border-box;width:100%;padding:3px 6px;border:0;border-radius:var(--dsw-radius-sm);background:transparent;color:inherit;font:inherit;text-align:start;cursor:pointer;outline:none}
.dscm-child:hover,.dscm-child:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}
.dscm-child-name{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-secondary)}
.dscm-child-meta{color:var(--dsw-alias-label-tertiary);white-space:nowrap;font-size:11px}
.dscm-child-detail{padding:2px 6px 6px 14px;border-left:1px solid var(--dsw-alias-border-l1);margin:2px 0 6px 3px}
.dscm-actions{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.dscm-button{box-sizing:border-box;height:26px;padding:0 10px;border-radius:var(--dsw-radius-md);border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:12px;cursor:pointer;outline:none;text-decoration:none;display:inline-flex;align-items:center}
.dscm-button:hover{background:var(--dsw-alias-interactive-bg-hover)}
.dscm-button:disabled{cursor:not-allowed;opacity:.55}
.dscm-link{color:var(--dsw-alias-state-business-primary);text-decoration:none}
.dscm-link:hover{text-decoration:underline}
`;

    // ── 图标 ────────────────────────────────────────────────────────────────

    /**
     * 人民币符号 ¥（自绘）。
     *
     * 宿主图标集里没有任何货币类图标（只有 25 个通用图标，无 wallet/currency/yuan），
     * 所以这里按「原创建型」自己画：两笔斜冠 + 一竖 + 两横。
     */
    function YenIcon() {
      return h(
        'svg',
        { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', 'aria-hidden': true },
        h('path', { d: 'M7 4l5 7 5-7', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }),
        h('path', { d: 'M12 11v9', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }),
        h('path', { d: 'M7.5 12.5h9M7.5 16h9', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round' }),
      );
    }

    // ── 主组件 ───────────────────────────────────────────────────────────────

    /**
     * 费用胶囊 + 明细弹层。
     * @param props - slot 注入的标准 props（用到 `useProjection` 与 `t`）。
     */
    function CostPill(props) {
      const t = useT(props);
      const view = typeof props?.useProjection === 'function' ? props.useProjection('sessionCost') : undefined;
      const [open, setOpen] = useState(false);
      const [status, setStatus] = useState(null);
      const [balance, setBalance] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      const [baselineInfo, setBaselineInfo] = useState(null);
      const [syncResult, setSyncResult] = useState(null);
      const [syncing, setSyncing] = useState(false);
      const [tree, setTree] = useState(null);
      const [expandedChild, setExpandedChild] = useState(null);
      const [hover, setHover] = useState(false);
      const [tipPos, setTipPos] = useState(null);
      const tipRef = useRef(null);
      const hoverTimer = useRef(null);
      const sessionId = props?.sessionId;
      const running = typeof props?.useSession === 'function' ? props.useSession((snapshot) => snapshot.running) : undefined;
      const pricedCalls = typeof view?.pricedCalls === 'number' ? view.pricedCalls : 0;
      const selfMicroFen = typeof view?.microFen === 'number' ? view.microFen : 0;
      const childrenMicroFen = typeof tree?.childrenMicroFen === 'number' ? tree.childrenMicroFen : 0;
      const totalMicroFen = selfMicroFen + childrenMicroFen;
      const selfAmount = typeof view?.yuan === 'string' ? view.yuan : fmtMoney(selfMicroFen);
      const totalAmount = typeof tree?.childrenMicroFen === 'number' ? fmtMoney(totalMicroFen) : selfAmount;
      const currencyCode = status?.currency ?? 'CNY';
      const anchorRef = useRef(null);
      const panelRef = useRef(null);

      // 退出时立刻收起；避免定时器泄漏
      useEffect(() => () => {
        if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
      }, []);

      // 量出气泡宽度后再定位：居中于胶囊、夹在视口内，溢出时不会跑出屏幕
      useLayoutEffect(() => {
        if (!hover || open) {
          setTipPos(null);
          return;
        }
        const anchor = anchorRef.current?.getBoundingClientRect?.();
        const tip = tipRef.current;
        if (anchor === undefined || anchor === null || tip === null) return;
        const vw = window.innerWidth;
        const half = tip.offsetWidth / 2;
        const center = Math.min(Math.max(anchor.left + anchor.width / 2, half + 12), vw - half - 12);
        setTipPos({ left: center, top: Math.max(12, anchor.top - 8) });
      }, [hover, open, tree, selfAmount]);

      // 一次性环境上报：portal 是否可用、视口宽度。桌面端读不到宿主日志，只能落盘核对。
      useEffect(() => {
        callRpc('clientProbe', {
          portal: createPortal !== undefined,
          vw: typeof window === 'undefined' ? 0 : window.innerWidth,
          vh: typeof window === 'undefined' ? 0 : window.innerHeight,
          dpr: typeof window === 'undefined' ? 0 : window.devicePixelRatio,
        }).catch(() => {});
      }, []);

      // 拉子会话树：挂载、父会话投影变化（节流 400ms）、回合结束（running true→false）各一次。
      // 只有「有子会话在跑」时才会 5 秒轮询，其余时候零请求。
      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '') return undefined;
        let cancelled = false;
        const timer = setTimeout(() => {
          callRpc('costTree', { sessionId })
            .then((value) => {
              if (!cancelled) setTree(value);
            })
            .catch(() => {
              if (!cancelled) setTree({ unavailable: true });
            });
        }, 400);
        return () => {
          cancelled = true;
          clearTimeout(timer);
        };
      }, [sessionId, pricedCalls, running]);

      useEffect(() => {
        if (typeof sessionId !== 'string' || sessionId === '' || (tree?.runningCount ?? 0) === 0) return undefined;
        const handle = setInterval(() => {
          callRpc('costTree', { sessionId })
            .then((value) => setTree(value))
            .catch(() => {});
        }, 5000);
        return () => clearInterval(handle);
      }, [sessionId, tree?.runningCount]);

      // 打开时拉一次价目元信息（RPC 失败不阻塞明细显示）。
      useEffect(() => {
        if (!open || status !== null) return;
        let cancelled = false;
        callRpc('status')
          .then((value) => {
            if (!cancelled) setStatus(value);
          })
          .catch(() => {
            if (!cancelled) setStatus({ unavailable: true });
          });
        return () => {
          cancelled = true;
        };
      }, [open, status]);

      // Escape 关闭；点到面板与锚点之外关闭。
      useEffect(() => {
        if (!open) return undefined;
        const onKeyDown = (event) => {
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            setOpen(false);
          }
        };
        const onPointerDown = (event) => {
          const target = event.target;
          if (panelRef.current?.contains?.(target) === true) return;
          if (anchorRef.current?.contains?.(target) === true) return;
          setOpen(false);
        };
        document.addEventListener('keydown', onKeyDown, true);
        document.addEventListener('pointerdown', onPointerDown, true);
        return () => {
          document.removeEventListener('keydown', onKeyDown, true);
          document.removeEventListener('pointerdown', onPointerDown, true);
        };
      }, [open]);

      /** 检查官方价目是否变化；`apply` 为 true 时把新段写进表。 */
      const runSync = (apply) => {
        if (syncing) return;
        setSyncing(true);
        callRpc('syncPricing', { apply: apply === true })
          .then((value) => {
            setSyncing(false);
            setSyncResult(value);
            // 顺带刷新节假日订阅（失败无所谓，内置表继续生效）
            callRpc('syncHolidays')
              .catch(() => {})
              .then(() => setStatus(null));
          })
          .catch((reason) => {
            setSyncing(false);
            setSyncResult({ failed: reason instanceof Error ? reason.message : String(reason) });
          });
      };

      const readBalance = () => {
        if (busy) return;
        setBusy(true);
        setError(null);
        callRpc('balance', { locale: navigator.language })
          .then((value) => {
            setBusy(false);
            setBalance(value);
            if (value?.signedIn !== true) return;
            const summary = walletSummary(value.wallets, value.bonusWallets, status?.currency ?? 'CNY');
            const previous = readBaseline();
            const now = { at: Date.now(), totalMicroFen: summary.totalMicroFen, estimateMicroFen: totalMicroFen };
            writeBaseline(now);
            setBaselineInfo(previous === null ? { baselineOnly: true, at: now.at } : { previous, now });
          })
          .catch((reason) => {
            setBusy(false);
            setError(reason instanceof Error ? reason.message : String(reason));
          });
      };

      /**
       * 弹层几何：贴着胶囊上方，左右夹在**视口**内。
       *
       * 宽度由这里算死并写进 inline style，和夹取用的是同一个数字 —— 两边各算一份
       * 就会「夹取了但仍然溢出视口右边」。
       */
      const panelStyle = useMemo(() => {
        if (!open) return null;
        const vw = window.innerWidth;
        const rect = anchorRef.current?.getBoundingClientRect?.();
        if (rect === undefined) return null;
        const bottom = Math.max(12, window.innerHeight - rect.top + 8);
        const width = Math.min(440, vw - 24);
        // 拿不到 react-dom 时退化为「贴视口右边」：没有 portal 就跳不出会裁掉 fixed 的祖先，
        // 但靠右定边至少保证不会从右边界溢出去。
        if (createPortal === undefined) return { right: 12, width, bottom };
        const left = Math.max(12, Math.min(rect.left, vw - width - 12));
        return { left, width, bottom };
      }, [open]);

      const pill = h(
        'span',
        {
          ref: anchorRef,
          className: 'dscm-anchor',
          'data-composer-stat': 'cost',
          onMouseEnter: () => {
            if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
            hoverTimer.current = setTimeout(() => setHover(true), 200);
          },
          onMouseLeave: () => {
            if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
            hoverTimer.current = null;
            setHover(false);
          },
          onFocus: () => setHover(true),
          onBlur: () => {
            if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
            hoverTimer.current = null;
            setHover(false);
          },
        },
        h(
          'button',
          {
            type: 'button',
            className: 'dscm-pill',
            'aria-haspopup': 'dialog',
            'aria-expanded': open,
            'aria-label': t('pill.aria', { amount: totalAmount }),
            onClick: () => setOpen(!open),
          },
          h(YenIcon),
          h('span', { className: 'dscm-label' }, stripCurrencySymbol(totalAmount)),
        ),
      );

      let panel = null;
      if (open) {
        const rows = [];

        rows.push(h('div', { key: 'main-title', className: 'dscm-section' }, t('section.main')));
        rows.push(
          h('div', { key: 'turn', className: 'dscm-row' },
            h('span', { className: 'dscm-key' }, t('turnLine')),
            h('span', { className: 'dscm-value' }, view?.turnYuan ?? '—'),
          ),
        );

        if (status?.period !== undefined && status.period !== null) {
          const period = status.period;
          const stateLabel = period.peak === true
            ? t('period.peak')
            : period.reason === 'weekend' ? t('period.weekend') : period.reason === 'holiday' ? t('period.holiday') : t('period.offPeak');
          const switchText = period.nextSwitchAt === null || period.nextSwitchAt === undefined
            ? ''
            : period.nextSwitchPeak === true ? t('period.switchToPeak', { time: pointText(period.nextSwitchAt) }) : t('period.switchToOff', { time: pointText(period.nextSwitchAt) });
          rows.push(
            h('div', { key: 'period', className: 'dscm-row' },
              h('span', { className: 'dscm-key' }, t('period.now')),
              h('span', { className: 'dscm-value' }, switchText === '' ? stateLabel : `${stateLabel} · ${switchText}`),
            ),
          );
        }
        if (status?.holidays !== undefined) {
          const holidays = status.holidays;
          rows.push(
            h('p', { key: 'holidays', className: 'dscm-note' },
              Array.isArray(holidays.years) && holidays.years.length > 0
                ? t('holidays.subscribed', { years: holidays.years.join('/'), at: pointText(holidays.fetchedAt) })
                : t('holidays.builtin'),
            ),
          );
        }

        if (totalMicroFen === 0) {
          rows.push(h('p', { key: 'empty', className: 'dscm-note' }, t('dialog.empty')));
        } else {
          rows.push(
            h('div', { key: 'split', className: 'dscm-section' }, t('section.split')),
            h('div', { key: 'peak', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('peak')), h('span', { className: 'dscm-value' }, view?.peakYuan ?? '—')),
            h('div', { key: 'off', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('offPeak')), h('span', { className: 'dscm-value' }, view?.offPeakYuan ?? '—')),
          );
          if (typeof view?.searchCalls === 'number' && view.searchCalls > 0) {
            rows.push(
              h('div', { key: 'search', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, `${t('search')} · ${t('calls', { count: view.searchCalls })}`), h('span', { className: 'dscm-value' }, view?.searchYuan ?? '—')),
            );
          }

          rows.push(h('div', { key: 'tokens-title', className: 'dscm-section' }, t('section.tokens')));
          const tokens = view?.tokens ?? { uncached: 0, cacheRead: 0, output: 0 };
          rows.push(
            h('div', { key: 'tk1', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('uncached')), h('span', { className: 'dscm-value' }, String(tokens.uncached))),
            h('div', { key: 'tk2', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('cacheRead')), h('span', { className: 'dscm-value' }, String(tokens.cacheRead))),
            h('div', { key: 'tk3', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('output')), h('span', { className: 'dscm-value' }, String(tokens.output))),
          );

          if (Array.isArray(view?.models) && view.models.length > 0) {
            rows.push(h('div', { key: 'models-title', className: 'dscm-section' }, t('section.models')));
            for (const row of view.models) {
              rows.push(
                h(
                  'div',
                  { key: `m-${row.model}`, className: 'dscm-row' },
                  h('span', { className: 'dscm-key', title: row.model }, `${row.model}${row.estimatedCalls > 0 ? t('unknownModel') : ''}`),
                  h('span', { className: 'dscm-value' }, `${row.yuan} · ${t('calls', { count: row.calls })}`),
                ),
              );
            }
          }

          rows.push(
            h('div', { key: 'calls', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('pricedCalls')), h('span', { className: 'dscm-value' }, String(view?.pricedCalls ?? 0))),
          );
          if ((view?.unpricedCalls ?? 0) > 0) {
            rows.push(h('p', { key: 'unpriced', className: 'dscm-warn' }, t('unpricedNote', { count: view.unpricedCalls })));
          }
          if ((view?.estimatedCalls ?? 0) > 0) {
            rows.push(h('p', { key: 'est', className: 'dscm-warn' }, t('estimatedNote', { count: view.estimatedCalls })));
          }
        }

        // 子会话：每个都来自它自己的投影（活的读实时值，结束的读检查点），不重算
        const children = Array.isArray(tree?.children) ? tree.children : [];
        rows.push(h('div', { key: 'children-title', className: 'dscm-section' }, t('section.children', { count: tree?.childrenCount ?? 0 })));
        if (tree?.unavailable === true) {
          rows.push(h('p', { key: 'children-na', className: 'dscm-note' }, t('children.unavailable')));
        } else if (children.length === 0) {
          rows.push(h('p', { key: 'children-none', className: 'dscm-note' }, t('children.none')));
        } else {
          for (const child of children) {
            const openChild = expandedChild === child.id;
            const shortId = String(child.id).replace(/^session-/, '').slice(0, 8);
            rows.push(
              h('button', {
                key: `child-${child.id}`,
                type: 'button',
                className: 'dscm-child',
                'aria-expanded': openChild,
                onClick: () => setExpandedChild(openChild ? null : child.id),
              }, [
                h('span', { className: 'dscm-child-name', title: child.id }, `${shortId}${child.running === true ? ` · ${t('children.running')}` : ''}`),
                h('span', { className: 'dscm-child-meta' }, t('calls', { count: child.calls })),
                h('span', { className: 'dscm-value' }, child.yuan),
              ]),
            );
            if (!openChild) continue;
            rows.push(
              h('div', { key: `child-detail-${child.id}`, className: 'dscm-child-detail' }, [
                h('div', { key: 'd1', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('peak')), h('span', { className: 'dscm-value' }, child.peakYuan)),
                h('div', { key: 'd2', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('offPeak')), h('span', { className: 'dscm-value' }, child.offPeakYuan)),
                h('div', { key: 'd3', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('uncached')), h('span', { className: 'dscm-value' }, String(child.tokens?.uncached ?? 0))),
                h('div', { key: 'd4', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('cacheRead')), h('span', { className: 'dscm-value' }, String(child.tokens?.cacheRead ?? 0))),
                h('div', { key: 'd5', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('output')), h('span', { className: 'dscm-value' }, String(child.tokens?.output ?? 0))),
                ...(Array.isArray(child.models) ? child.models : []).map((row) => h('div', { key: `cm-${row.model}`, className: 'dscm-row' }, h('span', { className: 'dscm-key' }, row.model), h('span', { className: 'dscm-value' }, `${row.yuan} · ${t('calls', { count: row.calls })}`))),
              ]),
            );
          }
          rows.push(h('div', { key: 'children-sum', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('children.summary')), h('span', { className: 'dscm-value' }, tree?.childrenYuan ?? '—')));
        }

        // 计价依据
        const current = status?.current;
        rows.push(h('div', { key: 'price-rule' }, h('div', { className: 'dscm-rule' })));
        rows.push(h('div', { key: 'price-title', className: 'dscm-section' }, t('section.price')));
        rows.push(h('p', { key: 'price-note', className: 'dscm-note' }, t('price.note')));
        if (current !== undefined) {
          rows.push(h('div', { key: 'price-note2', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, current.note), h('span', { className: 'dscm-value' }, current.verifiedAt ?? '—')));
          rows.push(h('div', { key: 'price-models', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, (current.models ?? []).join(' / ')), h('span', { className: 'dscm-value' })));
          if (typeof current.source === 'string') {
            rows.push(
              h('p', { key: 'price-link', className: 'dscm-note' }, h('a', { className: 'dscm-link', href: current.source.replace(/\.md$/, ''), target: '_blank', rel: 'noreferrer noopener' }, t('price.open'))),
            );
          }
        }

        // 价目同步（价格调整/活动的显式入口）
        rows.push(
          h('div', { key: 'sync-actions', className: 'dscm-actions' },
            h('button', { type: 'button', className: 'dscm-button', disabled: syncing, onClick: () => runSync(false) }, syncing ? t('price.syncing') : t('price.sync')),
          ),
        );
        if (syncResult?.failed !== undefined) {
          rows.push(h('p', { key: 'sync-failed', className: 'dscm-error' }, t('price.syncFailed', { error: syncResult.failed })));
        } else if (syncResult?.applied === true) {
          rows.push(h('p', { key: 'sync-applied', className: 'dscm-note' }, t('price.applied', { from: syncResult.current?.from ?? '' })));
        } else if (syncResult?.changed === false) {
          rows.push(h('p', { key: 'sync-latest', className: 'dscm-note' }, t('price.latest')));
        } else if (syncResult?.changed === true) {
          rows.push(h('p', { key: 'sync-diff', className: 'dscm-warn' }, t('price.diff', { count: syncResult.changes?.length ?? 0 })));
          for (const change of syncResult.changes ?? []) {
            const fmt = (value) => (typeof value === 'number' ? `${(value / 100).toFixed(2)}元` : String(value));
            rows.push(h('div', { key: `chg-${change.path}`, className: 'dscm-row' },
              h('span', { className: 'dscm-key' }, change.path),
              h('span', { className: 'dscm-value' }, `${fmt(change.before)} → ${fmt(change.after)}`),
            ));
          }
          rows.push(h('div', { key: 'sync-apply', className: 'dscm-actions' },
            h('button', { type: 'button', className: 'dscm-button', disabled: syncing, onClick: () => runSync(true) }, t('price.apply')),
          ));
          rows.push(h('p', { key: 'sync-caveat', className: 'dscm-note' }, t('price.syncCaveat')));
        }

        // 上游对账
        rows.push(h('div', { key: 'recon-rule' }, h('div', { className: 'dscm-rule' })));
        rows.push(h('div', { key: 'recon-title', className: 'dscm-section' }, t('reconcile.title')));
        rows.push(h('p', { key: 'recon-intro', className: 'dscm-note' }, t('reconcile.intro')));

        if (balance?.signedIn === false) {
          rows.push(h('p', { key: 'recon-out', className: 'dscm-warn' }, t('reconcile.signedOut')));
        }
        if (balance?.signedIn === true) {
          const summary = walletSummary(balance.wallets, balance.bonusWallets, status?.currency ?? 'CNY');
          rows.push(
            h('div', { key: 'recon-bal', className: 'dscm-row' },
              h('span', { className: 'dscm-key' }, `${t('reconcile.balanceNow')} · ${clockText(balance.at)}`),
              h('span', { className: 'dscm-value' }, fmtMoney(summary.totalMicroFen, summary.currency ?? currencyCode)),
            ),
          );
          if (summary.bonus !== null && summary.bonus.microFen > 0) {
            rows.push(h('div', { key: 'recon-bonus', className: 'dscm-row' }, h('span', { className: 'dscm-key' }, t('reconcile.bonus')), h('span', { className: 'dscm-value' }, fmtMoney(summary.bonus.microFen, summary.currency ?? currencyCode))));
          }
          if (baselineInfo?.baselineOnly === true) {
            rows.push(h('p', { key: 'recon-base', className: 'dscm-note' }, t('reconcile.baseline', { at: clockText(baselineInfo.at) })));
          }
          if (baselineInfo?.previous !== undefined && baselineInfo?.now !== undefined) {
            const spend = baselineInfo.previous.totalMicroFen - baselineInfo.now.totalMicroFen;
            const estimate = baselineInfo.now.estimateMicroFen - baselineInfo.previous.estimateMicroFen;
            const ratio = estimate > 0 ? spend / estimate : null;
            const ratioText = ratio === null ? '—' : `${ratio.toFixed(2)}×`;
            const verdict = ratio === null ? '' : ratio >= 0.85 && ratio <= 1.15 ? t('reconcile.ratioGood') : ratio > 1.15 ? t('reconcile.ratioHigh') : t('reconcile.ratioLow');
            rows.push(
              h('p', { key: 'recon-delta', className: 'dscm-note' },
                t('reconcile.delta', {
                  span: spanText(baselineInfo.now.at - baselineInfo.previous.at),
                  spend: fmtMoney(spend, currencyCode),
                  estimate: fmtMoney(estimate, currencyCode),
                  ratio: ratioText,
                }) + verdict,
              ),
            );
          }
          if (typeof balance.usageUrl === 'string' && balance.usageUrl !== '') {
            rows.push(h('p', { key: 'recon-usage', className: 'dscm-note' }, h('a', { className: 'dscm-link', href: balance.usageUrl, target: '_blank', rel: 'noreferrer noopener' }, t('reconcile.usagePage'))));
          }
          rows.push(h('p', { key: 'recon-caveat', className: 'dscm-note' }, t('reconcile.caveat')));
        }
        if (error !== null) rows.push(h('p', { key: 'recon-error', className: 'dscm-error' }, t('reconcile.failed', { error })));

        rows.push(
          h('div', { key: 'actions', className: 'dscm-actions' },
            h('button', { type: 'button', className: 'dscm-button', disabled: busy, onClick: readBalance }, busy ? t('reconcile.reading') : t('reconcile.read')),
            h('button', { type: 'button', className: 'dscm-button', onClick: () => setOpen(false) }, t('dialog.close')),
          ),
        );

        panel = h(
          'div',
          { ref: panelRef, className: 'dscm-panel', role: 'dialog', 'aria-label': t('dialog.title'), style: panelStyle ?? undefined, 'data-cost-meter-panel': 'true' },
          h('div', { className: 'dscm-head' },
            h('span', { className: 'dscm-head-title' }, t('dialog.title')),
            h('span', { className: 'dscm-est' }, t('dialog.estimated')),
          ),
          h('div', { className: 'dscm-amount', title: fmtMoneyExact(totalMicroFen, currencyCode) }, totalAmount),
          rows,
        );
      }

      // 投影缺席（宿主未注册 sessionCost，或本会话尚未产生任何事件）时不占位：
      // 显示一个恒为 ¥0 的胶囊比不显示更误导。
      if (view === undefined) return h('style', { dangerouslySetInnerHTML: { __html: CSS } });
      // 悬停提示：DOM 与样式照抄宿主 Tooltip（bubble > label、side=top、portal、200ms 延迟），
      // 不再用原生 title（桌面端延迟不可控，且被祖先裁剪时不显示）。
      const tip = !hover || open
        ? null
        : h(
          'span',
          {
            ref: tipRef,
            className: 'dscm-tip',
            'data-side': 'top',
            'data-portal': '',
            role: 'tooltip',
            style: tipPos === null ? { left: 0, top: 0, visibility: 'hidden' } : { left: tipPos.left, top: tipPos.top },
          },
          h('span', { className: 'dscm-tip-label' }, t('pill.title', {
            self: selfAmount,
            children: tree?.childrenYuan ?? fmtMoney(0),
          })),
        );

      // 浮层一律挂到 body：输入框那一列存在会让 fixed 相对它定位的祖先，不跳出去就会跑到视口外
      const portal = (node) => {
        if (node === null) return null;
        if (createPortal === undefined || typeof document === 'undefined') return node;
        try {
          return createPortal(node, document.body);
        } catch {
          return node; // portal 运行时失败也不能让组件崩掉
        }
      };

      return h(
        React.Fragment,
        null,
        h('style', { dangerouslySetInnerHTML: { __html: CSS } }),
        pill,
        portal(tip),
        portal(panel),
      );
    }

    // ── 插件入口 ──────────────────────────────────────────────────────────────

    const inject = ['slots', 'locale'];

    /**
     * client 半边入口。
     * @param ctx - client 插件上下文。
     */
    function apply(ctx) {
      pluginCtx = ctx;

      ctx.effect(() => {
        const disposers = [];
        try {
          disposers.push(ctx.locale.register(NS, 'zh', ZH));
          disposers.push(ctx.locale.register(NS, 'en', EN));
        } catch (error) {
          console.warn('cost-meter: locale registration skipped:', error);
        }
        return () => {
          for (const dispose of disposers) dispose?.();
        };
      }, 'cost-meter: locale');

      // 未声明的 slot 注册会在加载时抛错，所以一律走 `slots.inject`。
      ctx.effect(
        () =>
          ctx.slots.inject('conversation.composer.dock', () =>
            ctx.slots.register(
              {
                name: 'conversation.composer.dock',
                id: 'cost',
                order: 2,
                locale: NS,
              },
              CostPill,
            ),
          ),
        'cost-meter: composer dock entry',
      );
    }

    exports.apply = apply;
    exports.inject = inject;
    /** 供 node 端契约测试使用；浏览器侧无副作用。 */
    exports.__logic = { decimalToMicroFen, fmtMoney, fmtMoneyExact, stripCurrencySymbol, walletSummary, dictionary, ZH, EN, spanText };
    return module.exports;
  },
});
