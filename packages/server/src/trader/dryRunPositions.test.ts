/**
 * **模拟盘的持仓必须能活过一轮**（2026-10-15 线上实测抓到的核心功能缺陷）
 *
 * ## 事故：团队模式的仓位平均只活 3.8 分钟
 *
 * 用户开了团队模式机器人 `#11`（`dry_run=1`），实测它的 37 笔平仓：
 * ```
 *   持有时间：最短 0.0 分 · p50 3.8 分 · p90 6.2 分 · 最长 7.3 分
 *   【持有 > 15 分钟（超过一个周期）的：0 笔】
 *
 *   对照 #10（实盘，同一个平台）：p50 109 分 · 94% 超过 15 分钟
 * ```
 * 也就是说：**它开仓，然后在同一个周期里被自己对账平掉，再开仓，如此空转。**
 * 那正是"团队模式为什么不赚钱"的真正答案 —— 不是模型不行，是**仓位活不过一轮**。
 *
 * ## 根因（三个事实凑成的）
 *
 * ```
 *   ① 模拟盘的成交是本地模拟的（`simulateStandard`）—— 从不真的下单
 *   ② 而 `BinanceBroker.getPositions()` 【没有 dryRun 守卫】→ 真去查交易所
 *      → 那个账户上从来没有它的仓位 → 恒返回空数组
 *   ③ `reconcilePositions()` 于是看到"本地有、交易所没有"
 *      → `bookVanishedPosition()` 拿 `lastFillFor()`（可能是同账户【其他机器人】
 *        的成交价）当出场价 → `detectCloseReason()` 猜一个原因
 *      → `positionStore.close()` 把仓位抹掉
 * ```
 *
 * ## 次生伤害（同一份数据实测）
 *
 * ```
 *   · 保护单从未成交：stop_loss / take_profit 的 FILLED = 0（31 张 CANCELED）
 *   · 31/32 笔的出场价【离所有保护单都 >0.5%】（最远 5.74%）
 *     ⇒ close_reason 是"离谁近猜谁"，而那个"最近的"不是触发它的单
 *   · 标 take_profit 却亏钱 5 笔（止盈单在有利方向，逻辑上不可能）
 * ```
 *
 * ## 修法
 *
 * `effectivePositions()`：**模拟盘用本地持仓 + 真实标记价合成**，
 * 实盘直接转发。一处生效、处处生效 —— 而"处处"包括：
 * ```
 *   reconcilePositions    ← 不再把每个仓位判成"已消失"
 *   applyDrawdownGuard    ← 回撤守卫从"从不触发"变成真的会触发
 *   applyBreakevenGuard   ← 保本/移动止损从"从不触发"变成真的会触发
 *   recordEquity          ← 浮盈不再恒为 0（权益曲线因此才有形状）
 * ```
 *
 * ⚠️ **实盘一行都不动** —— 那里交易所就是唯一真相来源，而 `#10 赚大钱`
 * 正在用真实资金跑（用户的硬约束）。
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { codeOnly } from '../testUtils/sourceText.js';

const AUTO = readFileSync(new URL('./autoTrader.ts', import.meta.url), 'utf8');
const CODE = codeOnly(AUTO);
const PAPER = readFileSync(new URL('./paperPositions.ts', import.meta.url), 'utf8');
const PAPER_CODE = codeOnly(PAPER);
const GUARDS = readFileSync(new URL('./mechanicalGuards.ts', import.meta.url), 'utf8');
const GUARDS_CODE = codeOnly(GUARDS);

test('★★★ 必须有 effectivePositions()，且模拟盘走本地持仓', () => {
  assert.ok(
    /private async effectivePositions\(symbol\?: string\): Promise<ExchangePosition\[\]>/.test(CODE),
    '★ 必须有 effectivePositions() —— 它是"按模式选持仓真相来源"的唯一入口',
  );
  const at = CODE.indexOf('private async effectivePositions');
  const body = CODE.slice(at, at + 800);
  assert.ok(
    /if \(!this\.isDryRun\) return this\.deps\.broker\.getPositions\(symbol\);/.test(body),
    '★ 实盘必须直接转发（交易所是唯一真相来源）',
  );
  assert.ok(
    /buildDryRunExchangePositions\(/.test(body),
    '★ 模拟盘必须委托给 paperPositions.ts 的 buildDryRunExchangePositions',
  );
  const paperAt = PAPER_CODE.indexOf('export async function buildDryRunExchangePositions');
  const paperBody = PAPER_CODE.slice(paperAt, paperAt + 1600);
  assert.ok(
    /positionStore\s*\r?\n?\s*\.open\(input\.traderId\)/.test(paperBody) ||
      /positionStore\.open\(input\.traderId\)/.test(paperBody),
    '★ 模拟盘必须用本地持仓合成（那些仓位本来就是本地模拟的）',
  );
  assert.ok(
    (/resolvePaperMarkPrice\(local\.symbol,/.test(paperBody) &&
      /broker\.getMarkPrice\(symbol\)/.test(PAPER_CODE)) ||
      /getMarkPrice\(local\.symbol\)/.test(paperBody),
    '★ 必须取真实标记价 —— 行情不是模拟的，浮盈要按它算',
  );
});

test('★★★ 对账不能用交易所持仓判模拟盘的仓位"已消失"', () => {
  /*
   * 这是那个缺陷的**直接成因**：`reconcilePositions` 拿交易所列表比对，
   * 而模拟盘上那个列表恒为空 → 每个本地仓位都被判成"已消失"并平掉。
   */
  const at = CODE.indexOf('private async reconcilePositions');
  assert.ok(at > 0, '★ 应当能找到 reconcilePositions');
  const body = CODE.slice(at, at + 2600);
  assert.ok(
    /if \(this\.isDryRun\) \{\s*\r?\n\s*await this\.settleDryRunPositions\(\);\s*\r?\n\s*return;/.test(body),
    '★ 模拟盘必须走自己的结算并 return —— 不能落到"比对交易所列表"那段',
  );
});

test('★★★ 模拟盘的保护单必须真的会触发（不能永远停在 NEW）', () => {
  assert.ok(
    /private async settleDryRunPositions\(\)/.test(CODE),
    '★ 必须有模拟盘结算 —— 否则保护单永不触发，close_reason 只能靠猜',
  );
  const at = CODE.indexOf('private async settleDryRunPositions');
  const delegateBody = CODE.slice(at, at + 1000);
  assert.ok(
    /settleDryRunPositionsForTrader\(/.test(delegateBody),
    '★ settleDryRunPositions 必须委托给 paperPositions.ts 的 settleDryRunPositionsForTrader',
  );
  assert.ok(
    /this\.bookClosedPosition\(local, reason, exitPrice, exitFee, undefined, \{[\s\S]*?entryFeeFallback/.test(
      delegateBody,
    ),
    '★ 必须走唯一的平仓记账路径（§2.3），不能自己写 trades',
  );

  const settleAt = PAPER_CODE.indexOf('export async function settleDryRunPositionsForTrader');
  const body = PAPER_CODE.slice(settleAt);
  assert.ok(
    /const hitStop =\s*\r?\n?\s*stop !== null && stop > 0 && \(isLong \? (?:mark|stopCheckMark) <= stop : (?:mark|stopCheckMark) >= stop\)/.test(
      body,
    ),
    '★ 做多的止损判据是"标记价 ≤ 止损"（做空反过来）',
  );
  assert.ok(
    /target !== null &&\s*\r?\n?\s*target > 0 &&\s*\r?\n?\s*\(isLong \? (?:mark|targetCheckMark) >= target : (?:mark|targetCheckMark) <= target\)/.test(
      body,
    ) || /target !== null && target > 0 && \(isLong \? (?:mark|targetCheckMark) >= target : (?:mark|targetCheckMark) <= target\)/.test(body),
    '★ 止盈判据同理',
  );
  assert.ok(
    /applyPaperSlippage\(stop as number, isLong \? 'SELL' : 'BUY', stopSlipRate\)/.test(body) &&
      /: \(target as number\)/.test(body),
    '★ 模拟盘止损必须以触发价为锚施加保守穿仓滑点，止盈按 Maker 目标价精确结算',
  );
  assert.ok(
    /await input\.bookClosedPosition\(\s*local,\s*reason,\s*exitPrice,\s*exitFee,\s*entryFee(?:,\s*triggeredOrderId)?,?\s*\)/.test(
      body,
    ),
    '★ 必须通过回调进入唯一的平仓记账路径',
  );
  assert.ok(
    /status:\s*'FILLED'/.test(body) && /cancelOpenProtectionBySymbol\(/.test(body),
    '★ 模拟盘止损/止盈触发后必须立即将触发保护单标为 FILLED 并撤销对侧保护单，不能留待对账误标 CANCELED',
  );
});

test('★★★ 止损优先：同一轮同时穿过止损与止盈时按保守方向处理', () => {
  const settleAt = PAPER_CODE.indexOf('export async function settleDryRunPositionsForTrader');
  const body = PAPER_CODE.slice(settleAt);
  assert.ok(
    /const reason: CloseReason = hitStop \? 'stop_loss' : 'take_profit'/.test(body),
    '★ 两个都碰到时按止损处理（少赚好过多亏）',
  );
});

test('★★★ 模拟盘的结算必须记手续费（记 0 会让它比现实更容易赚）', () => {
  const at = CODE.indexOf('private async settleDryRunPositions');
  const delegateBody = CODE.slice(at, at + 1200);
  assert.ok(
    /dryRunRoundTripFee:\s*\(exitPrice, quantity\) => this\.dryRunRoundTripFee\(exitPrice, quantity\)/.test(
      delegateBody,
    ),
    '★ settle 必须走共用的 dryRunRoundTripFee() —— 否则各条平仓路径的成本口径会再次分叉',
  );
  assert.ok(
    /entryFeeFallback/.test(delegateBody),
    '★ 拆出来的开仓侧费用必须交给 bookClosedPosition 的回退路径',
  );
  const settleAt = PAPER_CODE.indexOf('export async function settleDryRunPositionsForTrader');
  const body = PAPER_CODE.slice(settleAt);
  assert.ok(
    /(?:const|let) \{ entryFee, exitFee \} = input\.dryRunRoundTripFee\(exitPrice, local\.quantity\)/.test(body),
    '★ paperPositions 内部必须调用注入的 dryRunRoundTripFee()',
  );

  /* 共用估算本体（阶段 2b 已迁至 closeBooking.ts，autoTrader.ts 保留委托入口）：总额 = 名义 × 往返费率；两侧各半。 */
  const helperAt = CODE.indexOf('private dryRunRoundTripFee(');
  assert.ok(helperAt > 0, '★ 必须有共用的 dryRunRoundTripFee() 委托入口');
  const closeBookingCode = readFileSync(new URL('./closeBooking.ts', import.meta.url), 'utf8');
  const implAt = closeBookingCode.indexOf('export function dryRunRoundTripFeeForTrader(');
  assert.ok(implAt >= 0, '★ closeBooking.ts 必须包含 dryRunRoundTripFeeForTrader 实现');
  const helper = closeBookingCode.slice(implAt, implAt + 900);
  assert.ok(
    /exitPrice \* quantity \* ctx\.effectiveConfig\(\)\.riskControl\.fallbackRoundTripFeeRate/.test(helper),
    '★ 手续费总额 = 名义价值 × 往返费率（复用策略里已有的费率）',
  );
  assert.ok(
    /const exitFee = total \/ 2/.test(helper) && /entryFee: total - exitFee/.test(helper),
    '★ 往返费要对半拆到 entry/exit 两侧（总额不变，只改归属）',
  );
});

test('★★★ 回撤守卫与保本守卫也必须走 effectivePositions（否则模拟盘上静默失效）', () => {
  /*
   * ⚠️ 这两个是**静默失效**的典型：直接读 `broker.getPositions()` 在模拟盘上
   * 恒返回空 → 两个守卫**从不触发**，而界面上看不出任何异常。
   * 阶段 2 抽出到 `mechanicalGuards.ts` 后，同时校验 `autoTrader.ts` 委托注入与新模块调用。
   */
  const pairs: ReadonlyArray<{ method: string; extracted: string }> = [
    { method: 'applyDrawdownGuard', extracted: 'applyDrawdownGuardForTrader' },
    { method: 'applyBreakevenGuard', extracted: 'applyBreakevenGuardForTrader' },
  ];
  for (const { method, extracted } of pairs) {
    const at = CODE.indexOf(`private async ${method}`);
    assert.ok(at > 0, `★ 应当能找到 ${method}`);
    const body = CODE.slice(at, at + 1800);
    assert.ok(
      new RegExp(`${extracted}\\(`).test(body),
      `★ ${method} 必须委托给 mechanicalGuards.ts 的 ${extracted}`,
    );
    assert.ok(
      /getEffectivePositions:\s*\(\)\s*=>\s*this\.effectivePositions\(\)/.test(body),
      `★ ${method} 必须把 this.effectivePositions() 注入机械守卫 —— 否则模拟盘上它从不触发（静默失效）`,
    );

    const guardAt = GUARDS_CODE.indexOf(`export async function ${extracted}`);
    assert.ok(guardAt > 0, `★ mechanicalGuards.ts 应当导出 ${extracted}`);
    const guardBody = GUARDS_CODE.slice(guardAt, guardAt + 2800);
    assert.ok(
      /await input\.getEffectivePositions\(\)/.test(guardBody),
      `★ ${extracted} 内部必须 await input.getEffectivePositions()，不得直读 broker.getPositions`,
    );
  }
});

test('★★ 读不到标记价时跳过结算，不猜', () => {
  /*
   * §2.3：读不到 ≠ 没触发。据一个猜出来的价平仓会**永久污染账本**。
   */
  const at = CODE.indexOf('private async settleDryRunPositions');
  assert.ok(at > 0, '★ 应当能找到 settleDryRunPositions');
  assert.ok(
    /settleDryRunPositionsForTrader\(/.test(CODE.slice(at, at + 1000)),
    '★ settleDryRunPositions 必须委托给 paperPositions.ts 的 settleDryRunPositionsForTrader',
  );
  const paperAt = PAPER_CODE.indexOf('export async function settleDryRunPositionsForTrader');
  assert.ok(paperAt > 0, '★ paperPositions.ts 应当导出 settleDryRunPositionsForTrader');
  const body = PAPER_CODE.slice(paperAt, paperAt + 3200);
  assert.ok(
    /catch \(error\)[\s\S]{0,400}?continue;/.test(body),
    '★ 标记价读不到时必须跳过这个标的（而不是用 0 或入场价硬算）',
  );
});
