# dsh-cost-meter

English | [简体中文](README.md)

Adds a **¥ cost** pill to the composer statistics bar in DeepSeek Harness (DSH). It prices every call using DeepSeek's official peak/off-peak schedule, shows this session plus its sub-sessions, the current turn's cost, and the current peak/off-peak period, and supports pricing updates and account-balance reconciliation.

Version: `0.2.0`. Verified against DSH `0.4.0-rc.1`; `package.json` declares `engines.dsh: ^0.4.0-rc.1` and `engines.node: >=22`. This release supports the DSH 0.4 series only and no longer supports DSH 0.3 or earlier.

## Features

- Shows the cost of the current conversation (this session plus all sub-sessions) in the `cost` cell of `conversation.composer.dock`.
- Shows current-turn cost, peak/off-peak split, three token buckets, per-model details, and priced/unpriced call counts.
- Shows whether the current period is peak or off-peak and when the next switch happens, including weekends and statutory holidays.
- Provides "check pricing updates" and "read balance" reconciliation; the balance baseline is stored in browser `localStorage`.
- Provides an offline CLI that reuses the same folding and pricing code to recompute historical sessions.
- Registers no tools, injects no prompts, and appends nothing to session logs.

## Installation

This repository is itself a DSH bundle package (`package.json` declares `dsh.bundle.patch` and `dsh.client`); both its package name and bundle name are `@hosheali/dsh-cost-meter`. Link the repository directory into the profile's bundle list, or insert the `cost-meter` row from `cordis.patch.yml` into the profile's `cordis.patch.yml`, then recompose the profile.

The npm release name is `@hosheali/dsh-cost-meter`; the unscoped npm package `dsh-cost-meter` belongs to another project and is not this plugin.

The Host half requires `ctx.sessionProjections` (declared via `inject`) and registers `/api/cost-meter/rpc` through `ctx.webServer`; the Client half requires `slots` and `locale`. The RPC route uses the host webServer's default authentication policy.

## How costs are calculated

All amounts are accumulated as integer micro-fen (`1 micro-fen = 1e-8 yuan`) to avoid floating-point error. Display matches DeepSeek's balance format: `¥ 1,712.78CNY`, thousands separators, two decimal places truncated down, `<¥ 0.01CNY` for amounts below one cent, and up to 8 decimal places on hover.

Current pricing segment (CNY, `verifiedAt: 2026-11-04`):

| Model | Cache-hit input (fen/M) | Cache-miss input (fen/M) | Output (fen/M) |
| --- | ---: | ---: | ---: |
| `deepseek-flash` | 2 | 100 | 400 |
| `deepseek-v4-pro` | 15 | 450 | 1350 |

The peak multiplier is `2`; peak windows are weekdays in Beijing time `09:00–12:00` and `14:00–18:00`, while weekends and built-in statutory holidays are off-peak. Unknown models fall back to `deepseek-flash` and are marked as estimated. `web_search` / `web_fetch` cost `0.5 fen/call` (5 yuan per 1,000 calls).

Folding rules: read `data.usage` on `assistant/message`; a later sample for the same `turn/step` replaces the previous one; `llm/retry-started` closes that replacement slot; `turn/start` resets the current-turn cost. A message without `usage` only increments `unpricedCalls` and is not billed. See [FACTS.md](FACTS.md) for exact field semantics.

## Sub-sessions and read fallback

One "conversation" may consist of multiple session logs; sub-sessions link through `parentSession` in the header. The plugin keeps a 3-second in-memory cache for the most recent 32 roots and tries:

1. Live session: `sessionProjections.getProjections(session, ['sessionCost'])`;
2. Ended session: `sessionProjections.getProjectionsFromCache(header, ['sessionCost'])` (zero-I/O read of the projection cache);
3. Old session without a cache row: `sessionPersistence.open(id, 'read')` opens and folds the log, skipping the inherited prefix `inheritedEventCount` to avoid double counting.

The sub-session tree refreshes on mount, on projection changes (400 ms throttle), and when a turn ends; it polls every 5 seconds only while a sub-session is running.

## Pricing sync and holidays

- Pricing source: `https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md`. It is fetched only when the user clicks "check pricing updates"; after confirmation a new segment is appended and written to `$DSH_HOME/cost-meter/pricing.json`. Historical events keep the prices in force when they happened.
- Holiday subscription: `https://raw.githubusercontent.com/NateScarlet/holiday-cn/master/<year>.json`, taking only `isOffDay: true`; refreshed once at startup and every 24 hours, written to `$DSH_HOME/cost-meter/holidays.json`. On failure, existing data remains and the built-in 2026 holiday table serves as fallback.

## Local files and diagnostics

- If `$DSH_HOME` is unset, `~/.dsh` is used;
- Plugin directory: `$DSH_HOME/cost-meter/`, containing `pricing.json`, `holidays.json`, and `diag.log`;
- Browser reconciliation baseline key: `dsh-cost-meter:balance-baseline`;
- The diagnostic log records projection registration results and `costTree` data sources for desktop troubleshooting.

## Offline CLI

```bash
node bin/cost.mjs                                  # most recent local session
node bin/cost.mjs <session.v4.jsonl.zstd>          # specific session log
node bin/cost.mjs --json <file>                    # machine-readable output
node bin/cost.mjs --all                            # summarize all local sessions
node bin/cost.mjs --tree <session id>              # root session and sub-session tree
```

The CLI shares `lib/fold.js` and `lib/pricing.js` with the UI.

## Known limits

- Session-log scope: only model calls that produce `assistant/message` and `web_search` / `web_fetch` tool calls are counted; auxiliary calls such as automated review, title generation, and context compaction have no corresponding session event and are not counted.
- The plugin reads only `data.usage` on `assistant/message`; the current host `tokenUsage` projection also consumes `assistant/attempt` and in-stream `usage`, so token totals can differ on retried failures or interruptions.
- The balance is account-wide: other devices, sessions, and clients on the same account affect the difference. The ratio is a reconciliation aid, not a billing assertion.
- The built-in price table was verified on 2026-11-04; after a price change, use the sync feature to append a new segment.

## Verification

```bash
node --test "test/**/*.test.js"
node --check lib/index.js
node --check lib/client.js
node --check bin/cost.mjs
```

The repository currently has 7 test files and all 82 tests pass; full verification records and code evidence are in [FACTS.md](FACTS.md).

## License

MIT
