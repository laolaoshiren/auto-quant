/**
 * 交易所错误码的中文翻译。
 *
 * ## 为什么这些用例存在
 *
 * 订单记录里原本直接显示原始字符串：
 *
 *     Binance -4130: An open stop or take profit order with GTC...
 *
 * **那是给开发者看的。** 操作员看到英文技术报错时，既不知道发生了什么、
 * 也不知道该不该动手 —— 而那一栏存在的唯一意义就是回答这两个问题。
 *
 * 两个方向都要钉：
 *   · **认得出的码**要翻译成人话，并且**保留原始码**（排查靠它）
 *   · **认不出的码**要原样显示，**不能猜** —— 按错误的理解去处理比不翻译更糟
 */

import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AI_DRIVEN_MODES,
  AI_NATIVE_PLAYBOOK_TAGS,
  AiNativePlaybookLabels,
  beijingDayStartIso,
  CLOSE_REASON_LABELS,
  CLOSE_REASONS,
  closeReasonLabel,
  fmtBeijingTime,
  exchangeErrorCode,
  exchangeErrorLabel,
  isAiDriven,
  isAiNative,
  isPortfolioQuant,
  traderUsesLlm,
  LOG_SCOPE_ICONS,
  LOG_SCOPE_LABELS,
  logScopeKind,
  logScopeLabel,
  marginPercentToPricePercent,
  normalizeAiNativePlaybook,
  normalizeTraderMode,
  TRADER_MODES,
  type PositionView,
  type V4AllocationOverviewItem,
  type V4PortfolioOverview,
  type V4RegimeId,
  type V4SleeveId,
  type V4SleeveSource,
  type V4DrawdownBrakeState,
  usesLlm,
  usesManagedRadar,
  usesManagedRiskProfile,
  usesModelPicker,
} from './domain.js';
import { RawDecisionSchema, type Decision } from './decision.js';
import type { SymbolInfo } from './indicators.js';
import {
  AI_MANAGED_HARD_LIMITS,
  AI_NATIVE_SAFETY_BOUNDS,
  DEFAULT_MANAGED_RISK_PROFILE,
  DEFAULT_PORTFOLIO_QUANT_PROFILE,
  MANAGED_RISK_PROFILES,
  MANAGED_RISK_PROFILE_IDS,
  ManagedRiskProfileSchema,
  PORTFOLIO_QUANT_PROFILES,
  PORTFOLIO_QUANT_PROFILE_IDS,
  PortfolioQuantProfileSchema,
  StrategyConfigSchema,
  TraderRiskProfileSchema,
  applyManagedRiskProfile,
  applyPortfolioAiAssistConfig,
  applyPortfolioQuantRiskProfile,
  buildAiNativeDefaultConfig,
  buildPortfolioQuantDefaultConfig,
  clampAiManagedHardLimits,
  clampAiNativeConfig,
  clampPortfolioQuantConfig,
  computeEffectiveSlotCapacity,
  defaultStrategyConfig,
  inferManagedRiskProfile,
  inferPortfolioQuantProfile,
  isManagedRiskProfileId,
  isPortfolioAiAssistEnabled,
  isPortfolioEventDefenseEnabled,
  isPortfolioQuantProfileId,
  isPositionStopAtBreakeven,
  managedProfileLimitsFor,
  portfolioQuantProfileFor,
  unboundedAiManagedConfig,
} from './strategy.js';

test('实测撞到的 -4130 被翻译成可行动的一句话', () => {
  /*
   * 这条码是这一轮从订单记录里发现的：保本止损"先挂新再撤旧"，
   * 而币安不允许同一仓位存在两张条件单 —— 于是连刷四条拒绝。
   *
   * 翻译必须说清**该怎么办**（先撤掉原来那张），而不只是说"重复了"。
   */
  const raw = "Binance -4130: An open stop or take profit order with GTC would be triggered immediately.";
  const out = exchangeErrorLabel(raw);
  assert.match(out, /已有止损或止盈单/, '要翻译成中文');
  assert.match(out, /先撤掉/, '要说清怎么办 —— 否则操作员知道发生了什么也不知道该做什么');
  assert.match(out, /-4130/, '**原始码必须保留** —— 排查与对交易所文档都要靠它');
  assert.ok(!/An open stop/.test(out), '不该把英文原文留在给操作员的文案里');
});

test('-4164（取整后名义不足）也被翻译', () => {
  const out = exchangeErrorLabel(
    "Binance -4164: Order's notional must be no smaller than 5 (unless you choose reduce only).",
  );
  assert.match(out, /名义价值/, '要说是名义价值的问题');
  assert.match(out, /-4164/);
});

test('-4061（持仓模式不匹配）也被翻译 —— 它是「整个机器人瘫持」而不是「这一笔失败」', () => {
  /*
   * 这一条原来是缺的，于是界面上显示的是交易所的英文原文：
   *
   *     ✕ 执行失败
   *     币安错误 -4061：Order's position side does not match user's setting.
   *
   * 而它比其它错误码**更**需要看懂：双向持仓模式下**连平仓单都会被拒**
   * （`reduceOnly` 不豁免 `positionSide`），所以不是"少赚一笔"，
   * 是开不了、平不了、保护位也挂不上 —— 整个机器人不动了。
   *
   * 而且**解法不在机器人这边**：它一律发 `positionSide=BOTH`，
   * 要去交易所端把持仓模式改回单向。文案必须把这一点说清楚，
   * 否则操作员会反复重启机器人而问题一直在。
   */
  const raw =
    "Binance -4061: Order's position side does not match user's setting.";
  const out = exchangeErrorLabel(raw);
  assert.match(out, /持仓模式/, '要指出是持仓模式的问题');
  assert.match(out, /单向持仓/, '要说清**改成什么** —— 这是操作员唯一要做的事');
  assert.match(out, /-4061/, '原始码必须保留');
  assert.ok(
    !/does not match/.test(out),
    '不该把英文原文留在给操作员的文案里 —— 那正是这条错误码被补上的原因',
  );
});

test('认不出的错误码**原样返回**，绝不猜', () => {  /*
   * 猜一个不认识的码的含义，比不翻译更糟：它会让操作员按错误的理解去处理，
   * 而原始字符串里其实带着交易所的完整说明。
   */
  const raw = 'Binance -9999: Something nobody has seen before.';
  assert.equal(exchangeErrorLabel(raw), raw, '认不出时必须原样返回');
});

test('不含错误码的字符串原样返回', () => {
  for (const raw of ['', '网络超时', 'fetch failed']) {
    assert.equal(exchangeErrorLabel(raw), raw);
  }
});

test('错误码提取：带与不带 Binance 前缀都能取到', () => {
  assert.equal(exchangeErrorCode('Binance -4130: x'), '-4130');
  assert.equal(exchangeErrorCode('-4164: x'), '-4164');
  assert.equal(exchangeErrorCode('没有码'), null);
});

test('★★★ P0 #9：exchangeErrorCode 兼容 BinanceApiError 中文格式（全角冒号与括号错误码），修复 -4061 熔断识别', () => {
  const hedgeMsg =
    '账户的持仓模式与订单不匹配 —— 双向持仓模式下必须指定多头/空头方向，而本机器人按单向模式下单。请到交易所端把持仓模式改回「单向持仓」。（币安错误码 -4061，接口 /fapi/v1/order）';
  assert.equal(exchangeErrorCode(hedgeMsg), '-4061');
  assert.equal(
    exchangeErrorCode(`open_long ETHUSDT 执行失败：${hedgeMsg}`),
    '-4061',
  );
  assert.match(exchangeErrorLabel(hedgeMsg), /单向持仓.*（-4061）/);

  const postOnlyCn = '币安错误 -5022：Post Only order will be rejected.（接口 /fapi/v1/order）';
  assert.equal(exchangeErrorCode(postOnlyCn), '-5022');
  assert.equal(exchangeErrorLabel(postOnlyCn), postOnlyCn);

  const reduceOnlyCn = '币安错误 -2022：ReduceOnly Order is rejected.（接口 /fapi/v1/order）';
  assert.equal(exchangeErrorCode(reduceOnlyCn), '-2022');

  assert.equal(exchangeErrorCode('Binance API -4509: TIF GTE can only be used with open positions'), '-4509');
  assert.equal(exchangeErrorCode('port 8080: 币安错误码 -4061'), '-4061');
  assert.equal(exchangeErrorCode('价格 1000，数量 500'), null);
  assert.equal(exchangeErrorCode('网络超时'), null);
});

/* -------------------------------------------------------------------------- */
/*  自然日边界（北京时间）                                                      */
/* -------------------------------------------------------------------------- */

test('日界落在北京时间 0:00 —— 不是 UTC 0:00', () => {
  /*
   * 这个函数存在的全部理由就是这一条断言。
   *
   * 原来熔断用的是 `setUTCHours(0, 0, 0, 0)`，也就是 **UTC 零点 = 北京时间
   * 早上 8 点**。于是北京时间 9-19 07:30 的一笔平仓被算进「UTC 9-18」，
   * 操作员上午看到的「今日已实现亏损」实际覆盖 9-18 08:00 → 9-19 08:00 ——
   * **与他的认知差 8 小时**，而熔断正是拿这个数字决定要不要停手的。
   *
   * 所以边界必须精确落在北京时间的 0:00：9-18 23:59:59 还算前一天，
   * 9-19 00:00:00 就必须翻页。
   */
  // UTC 16:00 == 北京时间次日 00:00
  assert.equal(
    beijingDayStartIso(Date.parse('2026-09-18T16:00:00Z')),
    '2026-09-18T16:00:00.000Z',
    '北京 9-19 00:00 → 日界应当是它自己',
  );
  assert.equal(
    beijingDayStartIso(Date.parse('2026-09-18T15:59:59Z')),
    '2026-09-17T16:00:00.000Z',
    '北京 9-18 23:59:59 → 仍属 9-18（日界是北京 9-18 00:00）',
  );
  // 这一条是原实现真正算错的那一格
  assert.equal(
    beijingDayStartIso(Date.parse('2026-09-18T23:30:00Z')),
    '2026-09-18T16:00:00.000Z',
    '北京 9-19 07:30 → 必须算进 9-19；按 UTC 会错算成 9-18',
  );
  assert.equal(
    beijingDayStartIso(Date.parse('2026-09-19T15:59:59Z')),
    '2026-09-18T16:00:00.000Z',
    '北京 9-19 23:59:59 → 仍属 9-19',
  );
  assert.equal(
    beijingDayStartIso(Date.parse('2026-09-19T16:00:00Z')),
    '2026-09-19T16:00:00.000Z',
    '北京 9-20 00:00 → 翻到新的一天',
  );
});

test('日界与服务器时区无关', () => {
  /*
   * 用 `setHours(0,0,0,0)` 也能得到"某一天的零点"，但那用的是**服务器**的
   * 时区：换一台 UTC 的机器，日界会静默变回 UTC 零点，而且不会有任何报错。
   *
   * 这个函数按常量 +8 显式平移，所以同一个时刻在任何时区的机器上
   * 都给出同一个 UTC 边界。
   */
  const at = Date.parse('2026-09-18T23:30:00Z');
  assert.equal(beijingDayStartIso(at), beijingDayStartIso(at), '同一输入必须稳定');
  assert.ok(
    beijingDayStartIso(at).endsWith('Z'),
    '返回值是 UTC ISO —— 库里存的是 UTC，比较也必须用 UTC',
  );
});

test('★ fmtBeijingTime 跨日/跨时区统一输出中国时间 UTC+8', () => {
  // UTC 2026-11-26 09:35:44 == 北京时间 2026-11-26 17:35:44
  const utcIso = '2026-11-26T09:35:44.000Z';
  assert.equal(fmtBeijingTime(utcIso, 'full'), '2026-11-26 17:35:44');
  assert.equal(fmtBeijingTime(utcIso, 'minute'), '2026-11-26 17:35');
  assert.equal(fmtBeijingTime(utcIso, 'mdhm'), '11-26 17:35');
  assert.equal(fmtBeijingTime(utcIso, 'hm'), '17:35');
  assert.equal(fmtBeijingTime(utcIso, 'hms'), '17:35:44');

  // 跨自然日边界：UTC 2026-11-26 18:15:00 == 北京时间次日 2026-11-27 02:15:00
  const crossDay = '2026-11-26T18:15:00.000Z';
  assert.equal(fmtBeijingTime(crossDay, 'minute'), '2026-11-27 02:15');
  assert.equal(fmtBeijingTime(crossDay, 'md'), '11-27');
  assert.equal(fmtBeijingTime(null), '—');
});

/* -------------------------------------------------------------------------- */
/*  平仓原因的中文标签                                                          */
/* -------------------------------------------------------------------------- */

test('★ 止损触发但结果是盈利时，说成「移动止损」而不是「触发止损」', () => {
  /*
   * ## 这条用例来自一次真实的误判
   *
   * 操作员看到成交列表里两笔**显示盈利**、而平仓原因写着**「触发止损」**，
   * 判断这是自相矛盾的 bug。而数据两边都对：
   *
   *     ETHUSDT  入场 2634.32  止损位 2660（在成本**之上**）  触发时 +0.17
   *     BNBUSDT  入场 775.11   止损位 778.6（在成本**之上**）  触发时 +0.03
   *
   * 那两笔确实**触发了止损单**，而止损位已经被 `adjust_protection` 上移到成本之上
   * —— 触发的结果是保本或小赚离场。**那正是提示词要求它做的事**
   * （"把止损提到成本价或更高，等于把这笔交易变成最坏情况不亏"）。
   *
   * 问题只在措辞：「触发止损」四个字在中文里天然等于"亏了"。
   */
  assert.equal(
    closeReasonLabel('stop_loss', 0.171),
    '移动止损（保本离场）',
    '止损触发且**赚钱**时必须说清它是保本离场，否则与同一行的盈利数字自相矛盾',
  );

  /* 反面：真的亏了，就照旧说「触发止损」—— 那是最需要被看见的一种离场。 */
  assert.equal(closeReasonLabel('stop_loss', -0.21), '触发止损');
  assert.equal(closeReasonLabel('stop_loss', 0), '触发止损', '恰好持平不算"保本离场"的盈利情形');
});

test('不传盈亏时退回通用说法，不猜', () => {
  /*
   * 有些调用点只拿到机器码（日志行、回放历史）。那时宁可用宽泛的说法，
   * 也不该凭空断言"这笔赚了"。
   */
  assert.equal(closeReasonLabel('stop_loss'), '触发止损');
  assert.equal(closeReasonLabel('stop_loss', null), '触发止损');
});

test('只有止损那一种原因会分叉 —— 止盈与其它原因不受盈亏影响', () => {
  /*
   * 止盈触发本来就只会赚钱，不需要区分；而"模型主动平仓"既可能赚也可能亏，
   * 那个原因本身没有歧义（它说的是"谁平的"，不是"结果如何"）。
   */
  assert.equal(closeReasonLabel('take_profit', 0.5), '触发止盈');
  assert.equal(closeReasonLabel('model_decision', 0.5), '模型主动平仓');
  assert.equal(closeReasonLabel('model_decision', -0.5), '模型主动平仓');
  /* 未知机器码原样返回 —— 库里可能读到迁移前留下的值。 */
  assert.equal(closeReasonLabel('some_future_code', 0.5), 'some_future_code');
});

test('★★★ 每一个 CLOSE_REASONS 成员都必须有中文标签 —— 否则界面渲染出裸机器码', () => {
  /*
   * ## 这个测试防的是什么（外部 issue #138）
   *
   * `reconcileTradeHistory()` 对「方向字段不可信、金额取自交易所流水」的补录回合
   * 写入 `closeReason: 'reconciled_reversed'`（`autoTrader.ts:6056`），
   * 而那个码**不在 `CLOSE_REASONS` 里**、`CLOSE_REASON_LABELS` 也没有它。
   *
   * 于是控制台的「平仓原因」列渲染成**未翻译的英文机器码**：
   *
   *     reconciled_reversed      ← 操作员看不懂这是什么
   *
   * 而 `docs/MODULES.md` 配方 5 白纸黑字写着「加一个平仓原因，
   * `CLOSE_REASONS` 与 `CLOSE_REASON_LABELS` 必须同时加」—— 这正是
   * **本该拦住它的机制**，只是缺一条把它变成可执行断言的测试。
   *
   * ## 为什么这条断言要写成「穷尽」而不是逐个列
   *
   * 逐个列（`assert.equal(closeReasonLabel('reconciled'), '…')`）只能证明
   * **今天**这几个有标签；将来加第 10 个原因时，写它的人只要忘了同步，
   * 这条测试照样绿。穷尽遍历则让"新原因漏了标签"当场变红 ——
   * 与 `simulate.ts:805` 用权威名单做校验是同一个思路（同一份常量，不再各写一份）。
   */
  for (const reason of CLOSE_REASONS) {
    const label = CLOSE_REASON_LABELS[reason];
    assert.ok(
      typeof label === 'string' && label.length > 0,
      `★★★ CLOSE_REASONS 里的 '${reason}' 没有中文标签 —— ` +
        `控制台会把它渲染成裸机器码（见 docs/MODULES.md 配方 5）`,
    );
    /* 标签必须**真的翻译过**，不能是把机器码原样抄回来。 */
    assert.notEqual(
      label,
      reason,
      `★★★ '${reason}' 的标签与机器码相同 —— 那等于没翻译`,
    );
    /* 且必须能通过 closeReasonLabel 拿到（而不是只有 map 里有）。 */
    assert.equal(
      closeReasonLabel(reason),
      label,
      `closeReasonLabel('${reason}') 必须返回它的中文标签`,
    );
  }
});

/* -------------------------------------------------------------------------- */
/*  「对保证金」与「价格」两个口径的换算                                        */
/* -------------------------------------------------------------------------- */

test('实测 #95 的峰值浮盈换算回价格 —— 5x 下 3.146% 是 0.629%', () => {
  /*
   * 这组数字是生产上真实留下的（持仓 `#95` XRPUSDT，5x，入场 1.513）：
   *
   *     positions.peak_pnl_percent = 3.1456890134116477
   *
   * 而那段持仓时间里交易所的最高价只有 1.5318 —— 也就是价格口径 **+1.24%**。
   *
   * 模型在复盘里把这个数当成了**价格涨幅**，反算出 1.5606 这个从未出现的价格，
   * 于是判定一张从未被触及的止盈单（1.5565）"该兑现却没兑现"。
   * 换算成价格口径之后，那个误读一眼就能看出来。
   */
  const pricePercent = marginPercentToPricePercent(3.1456890134116477, 5);
  assert.ok(
    Math.abs(pricePercent - 0.6291378026823295) < 1e-12,
    `5x 下的价格口径必须小 5 倍，实际算出 ${pricePercent}`,
  );
  assert.equal(pricePercent.toFixed(3), '0.629');
});

test('杠杆是除数 —— 同一个保证金收益率，杠杆越高对应的价格变动越小', () => {
  /*
   * 这条是「保本止损 / 回撤守卫的触发线在价格上到底多远」的全部依据：
   * 配置里写的是对保证金的口径，而模型脑子里想的是价格。
   */
  assert.equal(marginPercentToPricePercent(1, 3), 1 / 3);
  assert.equal(marginPercentToPricePercent(1, 5), 0.2);
  assert.ok(
    marginPercentToPricePercent(1, 10) < marginPercentToPricePercent(1, 2),
    '杠杆越高，同一个"保证金浮盈 1%"在价格上越近',
  );
  /* 1x 时两个口径重合 —— 那时换算必须是恒等的，不能引入误差。 */
  assert.equal(marginPercentToPricePercent(2.5, 1), 2.5);
});

test('杠杆不可用时原样返回，不猜也不除零', () => {
  /*
   * `leverage` 来自数据库列，而迁移前的老行可能是 `0`。
   * 那时**宁可少做一次换算**（把数原样带出去），也不能算出 `Infinity` ——
   * 一个 `Infinity` 印进提示词会比不换算更糟。
   */
  assert.equal(marginPercentToPricePercent(3, 0), 3);
  assert.equal(marginPercentToPricePercent(3, Number.NaN), 3);
  assert.equal(marginPercentToPricePercent(3, -5), 3);
});
/* -------------------------------------------------------------------------- */
/*  智能托管的起点：不替模型预设边界                                              */
/* -------------------------------------------------------------------------- */

test('★ 智能托管的起始配置不设边界 —— 上限顶格、门槛归零', () => {
  /*
   * ## 用户的直接要求（原话）
   *
   * > 「这是智能托管模式，我去哪里改？……如果非要顶一个默认值，我觉得系统别搞这么
   * >  保守啊，持仓不限制，杠杆不限制，保证金模式也不限制才对，既然完全交给模型，
   * >  那么怎么操作都由模型决定啊，而不是系统就提前写死了，模型改还有什么意义呢？？」
   *
   * ## 他指出的矛盾是真的
   *
   * 提示词对模型说「这些数字……**归你调**……它们不是"不可更改的规定"，而是
   * **你当前选定的边界**」—— 而**选定它们的既不是模型、界面上也没有入口**：
   * 智能托管的机器人不引用策略（`strategyId = null`），策略编辑页对它无效，
   * 起点来自 `StrategyConfigSchema.parse({})` 那组保守默认值
   * （3 个持仓 / 5x / 逐仓 / 75 分门槛）。**"能改"与"替你定死"互相矛盾。**
   *
   * 所以这条用例钉的是：`unboundedAiManagedConfig()` 必须**处处顶格**，
   * 而不是又一组"看起来更合理"的保守值。
   */
  /*
   * 2026-11-24 收口：智能托管保留策略风格自由（门槛归零、不强制止盈），
   * 但账户物理安全边界（杠杆、保证金占比、持仓数、单币敞口、日亏/总回撤熔断）
   * 必须落在 AI_MANAGED_HARD_LIMITS 硬底线以内，杜绝 125x/100% 裸奔。
   */
  const cfg = unboundedAiManagedConfig();
  const rc = cfg.riskControl;
  const cb = cfg.circuitBreaker;

  assert.ok(rc.maxPositions > 0 && rc.maxPositions <= AI_MANAGED_HARD_LIMITS.maxPositions);
  assert.ok(rc.btcEthMaxLeverage > 0 && rc.btcEthMaxLeverage <= AI_MANAGED_HARD_LIMITS.btcEthMaxLeverage);
  assert.ok(rc.altcoinMaxLeverage > 0 && rc.altcoinMaxLeverage <= AI_MANAGED_HARD_LIMITS.altcoinMaxLeverage);
  assert.ok(
    rc.btcEthMaxPositionValueRatio > 0 &&
      rc.btcEthMaxPositionValueRatio <= AI_MANAGED_HARD_LIMITS.btcEthMaxPositionValueRatio,
  );
  assert.ok(
    rc.altcoinMaxPositionValueRatio > 0 &&
      rc.altcoinMaxPositionValueRatio <= AI_MANAGED_HARD_LIMITS.altcoinMaxPositionValueRatio,
  );
  assert.ok(rc.maxMarginUsage > 0 && rc.maxMarginUsage <= AI_MANAGED_HARD_LIMITS.maxMarginUsage);
  assert.ok(cb.maxDailyLossPercent > 0 && cb.maxDailyLossPercent <= AI_MANAGED_HARD_LIMITS.maxDailyLossPercent);
  assert.ok(
    cb.maxTotalDrawdownPercent > 0 &&
      cb.maxTotalDrawdownPercent <= AI_MANAGED_HARD_LIMITS.maxTotalDrawdownPercent,
  );

  /* 门槛类：归零 —— "要不要出手"属于策略风格，由模型判断，不由数字拦。 */
  assert.equal(rc.minRiskRewardRatio, 0, '盈亏比门槛要归零');
  assert.equal(rc.minConfidence, 0, '置信度门槛要归零');

  /* 止盈是策略选择，交给模型。 */
  assert.equal(rc.requireTakeProfit, false, '不该强制止盈');

  /* 止损是结构要求，强制保留。 */
  assert.equal(
    rc.requireStopLoss,
    true,
    '★ 止损必须保留 —— 那是结构要求（不许裸奔），不是替模型做交易决定',
  );

  /* M1.1 / ABC 审计：智能托管默认关闭早期机械回撤守卫，开启按档位驱动的保本 + 追踪止损基线。 */
  const defaultSpec = MANAGED_RISK_PROFILES.balanced;
  assert.equal(cfg.drawdownGuard.enabled, false, '智能托管默认关闭早期机械回撤守卫');
  assert.equal(rc.breakevenTriggerPercent, 5, '智能托管默认开启 5% 浮盈保本总开关');
  assert.equal(rc.riskPerTradePercent, defaultSpec.riskPerTradePercent, '默认平衡档单笔风险预算必须同步为 2%');
  assert.equal(rc.trailingStopPercent, defaultSpec.trailingFloorPct, '默认平衡档追踪止损底线必须同步为 3.0%');

  /* 历史旧配置（125x / 100% / 熔断关闭 / 旧平衡档 3.5% 风险）过 clampAiManagedHardLimits 后必须全部按回硬底线并收拢对齐。 */
  const clamped = clampAiManagedHardLimits({
    ...cfg,
    riskControl: {
      ...rc,
      requireStopLoss: false,
      riskPerTradePercent: 3.5,
      trailingStopPercent: 2.5,
      maxPositions: 20,
      btcEthMaxLeverage: 125,
      altcoinMaxLeverage: 125,
      maxMarginUsage: 100,
    },
    circuitBreaker: {
      ...cb,
      maxDailyLossPercent: 0,
      maxTotalDrawdownPercent: 0,
    },
  });
  /* 默认 balanced 档：必须按 balanced 档上限钳制，旧 3.5% 风险收拢回 2%、2.5% 追踪对齐 3.0%。 */
  const bal = MANAGED_RISK_PROFILES.balanced;
  assert.equal(clamped.riskControl.requireStopLoss, true);
  assert.equal(clamped.riskControl.riskPerTradePercent, bal.riskPerTradePercent);
  assert.equal(clamped.riskControl.trailingStopPercent, bal.trailingFloorPct);
  assert.equal(clamped.riskControl.maxPositions, bal.maxPositions);
  assert.equal(clamped.riskControl.btcEthMaxLeverage, bal.btcEthMaxLeverage);
  assert.equal(clamped.riskControl.altcoinMaxLeverage, bal.altcoinMaxLeverage);
  assert.equal(clamped.riskControl.maxMarginUsage, bal.maxMarginUsage);
  assert.equal(clamped.circuitBreaker.maxDailyLossPercent, bal.maxDailyLossPercent);
  assert.equal(clamped.circuitBreaker.maxTotalDrawdownPercent, bal.maxTotalDrawdownPercent);

  /* 进取档 aggressive：旧生产 #21 落库含 risk=2 / trailing=2.5 / marginBasedLimit=false / minQuoteVolume24h=100M，
   * 经 clampAiManagedHardLimits 重启加载后必须无缝自动升级为 3.5 / 3.5 / marginBasedLimit=true（无需人工改库）；
   * 同时旧线上落库 risk=5.5% 的进取档配置也必须被强制钳制收拢至 Half-Kelly 上限 3.5%。 */
  const legacyProdAgg = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('aggressive'),
    managedRiskProfile: 'aggressive',
    coinSource: {
      ...unboundedAiManagedConfig('aggressive').coinSource,
      minQuoteVolume24h: 100_000_000,
    },
    riskControl: {
      ...rc,
      requireStopLoss: false,
      riskPerTradePercent: 2,
      trailingStopPercent: 2.5,
      marginBasedLimit: false,
      maxPositions: 20,
      btcEthMaxLeverage: 125,
      altcoinMaxLeverage: 125,
      maxMarginUsage: 100,
    },
    circuitBreaker: {
      ...cb,
      maxDailyLossPercent: 0,
      maxTotalDrawdownPercent: 0,
    },
  });
  const clampedAgg = clampAiManagedHardLimits(legacyProdAgg);
  const agg = MANAGED_RISK_PROFILES.aggressive;
  assert.equal(clampedAgg.riskControl.requireStopLoss, true);
  assert.equal(clampedAgg.riskControl.marginBasedLimit, true, '旧生产进取档 marginBasedLimit=false 重启后必须自动升级为 true');
  assert.equal(clampedAgg.riskControl.riskPerTradePercent, agg.riskPerTradePercent, '旧存量进取档 2% 必须自动升级对齐 3.5%');
  assert.equal(clampedAgg.riskControl.trailingStopPercent, agg.trailingFloorPct, '旧存量进取档 2.5% 追踪必须升级对齐 3.5%');
  assert.equal(clampedAgg.riskControl.maxPositions, agg.maxPositions, '进取档持仓数上限须保持精选 2 仓');
  assert.equal(agg.maxPositions, 2);
  assert.equal(MANAGED_RISK_PROFILES.balanced.maxPositions, 2);
  assert.equal(MANAGED_RISK_PROFILES.conservative.maxPositions, 2);
  assert.equal(unboundedAiManagedConfig('aggressive').throttle.reentryCooldownMinutes, 60);
  assert.equal(unboundedAiManagedConfig('balanced').throttle.reentryCooldownMinutes, 120);
  const legacyCooldown10 = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('aggressive'),
    throttle: { ...unboundedAiManagedConfig('aggressive').throttle, reentryCooldownMinutes: 10 },
  });
  assert.equal(clampAiManagedHardLimits(legacyCooldown10).throttle.reentryCooldownMinutes, 60, '旧存量进取档默认 10m 冷却须自动升级至 60m');
  const legacyCooldown120Agg = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('aggressive'),
    throttle: { ...unboundedAiManagedConfig('aggressive').throttle, reentryCooldownMinutes: 120 },
  });
  assert.equal(clampAiManagedHardLimits(legacyCooldown120Agg).throttle.reentryCooldownMinutes, 60, '进取档历史 120m 冷却须自动对齐回 60m 高进攻节拍');
  const legacyCooldown60Bal = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('balanced'),
    throttle: { ...unboundedAiManagedConfig('balanced').throttle, reentryCooldownMinutes: 60 },
  });
  assert.equal(clampAiManagedHardLimits(legacyCooldown60Bal).throttle.reentryCooldownMinutes, 120, '稳健/平衡档旧存量 60m 冷却仍须自动升级至 120m');
  const customCooldown = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('aggressive'),
    throttle: { ...unboundedAiManagedConfig('aggressive').throttle, reentryCooldownMinutes: 90 },
  });
  assert.equal(clampAiManagedHardLimits(customCooldown).throttle.reentryCooldownMinutes, 90, '用户自定义冷却时长应保持不动');
  const explicitZeroCooldown = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('aggressive'),
    throttle: { ...unboundedAiManagedConfig('aggressive').throttle, reentryCooldownMinutes: 0 },
  });
  assert.equal(clampAiManagedHardLimits(explicitZeroCooldown).throttle.reentryCooldownMinutes, 0, '显式设为 0 关闭冷却应保持不动');
  assert.equal(clampedAgg.riskControl.btcEthMaxLeverage, AI_MANAGED_HARD_LIMITS.btcEthMaxLeverage);
  assert.equal(clampedAgg.riskControl.altcoinMaxLeverage, AI_MANAGED_HARD_LIMITS.altcoinMaxLeverage);
  assert.equal(clampedAgg.riskControl.maxMarginUsage, AI_MANAGED_HARD_LIMITS.maxMarginUsage);
  assert.equal(clampedAgg.circuitBreaker.maxDailyLossPercent, AI_MANAGED_HARD_LIMITS.maxDailyLossPercent);
  assert.equal(
    clampedAgg.circuitBreaker.maxTotalDrawdownPercent,
    AI_MANAGED_HARD_LIMITS.maxTotalDrawdownPercent,
  );

  // 进取档恢复 3.5% 进攻火力：线上存量落库 5.5% 必须钳制回 3.5%，旧 2.5% 必须自动抬升至 3.5%，用户显式调低至 1.8% 则保持不变
  const legacyHighRiskAgg = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('aggressive'),
    managedRiskProfile: 'aggressive',
    riskControl: {
      ...unboundedAiManagedConfig('aggressive').riskControl,
      riskPerTradePercent: 5.5,
    },
  });
  assert.equal(
    clampAiManagedHardLimits(legacyHighRiskAgg).riskControl.riskPerTradePercent,
    3.5,
    '旧存量进取档 5.5% 重启加载必须强制钳制收拢至 3.5%',
  );
  const legacy25Agg = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('aggressive'),
    managedRiskProfile: 'aggressive',
    riskControl: {
      ...unboundedAiManagedConfig('aggressive').riskControl,
      riskPerTradePercent: 2.5,
    },
  });
  assert.equal(
    clampAiManagedHardLimits(legacy25Agg).riskControl.riskPerTradePercent,
    3.5,
    '旧存量进取档 2.5% 重启加载必须自动恢复对齐 3.5%',
  );
  const customLowerAgg = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('aggressive'),
    managedRiskProfile: 'aggressive',
    riskControl: {
      ...unboundedAiManagedConfig('aggressive').riskControl,
      riskPerTradePercent: 1.8,
    },
  });
  assert.equal(
    clampAiManagedHardLimits(customLowerAgg).riskControl.riskPerTradePercent,
    1.8,
    '低于档位上限的自定义单笔风险预算（1.8%）必须保留不被抬高',
  );
  const overLimitCons = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('conservative'),
    managedRiskProfile: 'conservative',
    riskControl: {
      ...unboundedAiManagedConfig('conservative').riskControl,
      riskPerTradePercent: 4,
    },
  });
  assert.equal(
    clampAiManagedHardLimits(overLimitCons).riskControl.riskPerTradePercent,
    2,
    '稳健档越界单笔风险预算必须钳制回 2%',
  );

  // 稳健档与固定策略默认均保持 marginBasedLimit: false，零污染
  assert.equal(unboundedAiManagedConfig('conservative').riskControl.marginBasedLimit, false);
  assert.equal(unboundedAiManagedConfig('balanced').riskControl.marginBasedLimit, false);
  assert.equal(unboundedAiManagedConfig('aggressive').riskControl.marginBasedLimit, true);
  assert.equal(defaultStrategyConfig().riskControl.marginBasedLimit, false);
  assert.equal(applyManagedRiskProfile(defaultStrategyConfig(), 'aggressive').riskControl.marginBasedLimit, true);
  assert.equal(applyManagedRiskProfile(defaultStrategyConfig(), 'conservative').riskControl.marginBasedLimit, false);

  // P2 #6：稳健/平衡档即使历史落库异常包含 marginBasedLimit=true，经 clampAiManagedHardLimits 也必须钳回 false（对齐 patch.ts）
  for (const prof of ['conservative', 'balanced'] as const) {
    const dirty = StrategyConfigSchema.parse({
      ...unboundedAiManagedConfig(prof),
      managedRiskProfile: prof,
      riskControl: {
        ...unboundedAiManagedConfig(prof).riskControl,
        marginBasedLimit: true,
      },
    });
    assert.equal(
      clampAiManagedHardLimits(dirty).riskControl.marginBasedLimit,
      false,
      `${prof} 档 marginBasedLimit=true 必须钳回 false`,
    );
  }
});

test('智能托管三档风险护栏（稳健 / 平衡 / 进取）真实策略参数、应用与历史配置推断正确', () => {
  const def = unboundedAiManagedConfig();
  assert.equal(def.managedRiskProfile, 'balanced');
  assert.equal(def.riskControl.btcEthMaxLeverage, 20);
  assert.equal(def.riskControl.altcoinMaxLeverage, 10);
  assert.equal(def.riskControl.riskPerTradePercent, 2);
  assert.equal(def.circuitBreaker.watermarkResetAt ?? null, null);

  assert.deepEqual(
    {
      risk: MANAGED_RISK_PROFILES.conservative.riskPerTradePercent,
      dir: MANAGED_RISK_PROFILES.conservative.maxDirectionalRiskPercent,
      beR: MANAGED_RISK_PROFILES.conservative.breakevenTriggerR,
      trR: MANAGED_RISK_PROFILES.conservative.trailingStartR,
      atrM: MANAGED_RISK_PROFILES.conservative.trailingAtrMultiple,
      floor: MANAGED_RISK_PROFILES.conservative.trailingFloorPct,
      halve: MANAGED_RISK_PROFILES.conservative.allowMajorAltHalving,
    },
    { risk: 2, dir: 5, beR: 1.5, trR: 2.5, atrM: 2.5, floor: 3.5, halve: true },
  );
  assert.deepEqual(
    {
      risk: MANAGED_RISK_PROFILES.balanced.riskPerTradePercent,
      dir: MANAGED_RISK_PROFILES.balanced.maxDirectionalRiskPercent,
      beR: MANAGED_RISK_PROFILES.balanced.breakevenTriggerR,
      trR: MANAGED_RISK_PROFILES.balanced.trailingStartR,
      atrM: MANAGED_RISK_PROFILES.balanced.trailingAtrMultiple,
      floor: MANAGED_RISK_PROFILES.balanced.trailingFloorPct,
      halve: MANAGED_RISK_PROFILES.balanced.allowMajorAltHalving,
    },
    { risk: 2, dir: 5.5, beR: 1.5, trR: 2.5, atrM: 2.5, floor: 3.5, halve: false },
  );
  assert.deepEqual(
    {
      risk: MANAGED_RISK_PROFILES.aggressive.riskPerTradePercent,
      dir: MANAGED_RISK_PROFILES.aggressive.maxDirectionalRiskPercent,
      beR: MANAGED_RISK_PROFILES.aggressive.breakevenTriggerR,
      trR: MANAGED_RISK_PROFILES.aggressive.trailingStartR,
      atrM: MANAGED_RISK_PROFILES.aggressive.trailingAtrMultiple,
      floor: MANAGED_RISK_PROFILES.aggressive.trailingFloorPct,
      halve: MANAGED_RISK_PROFILES.aggressive.allowMajorAltHalving,
      notionalRatio: MANAGED_RISK_PROFILES.aggressive.maxSingleNotionalEquityRatio,
      minStopAtr: MANAGED_RISK_PROFILES.aggressive.minInitialStopAtr15m,
      minStopPct: MANAGED_RISK_PROFILES.aggressive.minInitialStopPct,
      maxStopPct: MANAGED_RISK_PROFILES.aggressive.maxInitialStopPct,
      maxBeMovePct: MANAGED_RISK_PROFILES.aggressive.maxBreakevenPriceMovePct,
      bonusSlots: MANAGED_RISK_PROFILES.aggressive.freeRollBonusSlots,
      maxAdds: MANAGED_RISK_PROFILES.aggressive.maxAddsPerPosition,
      extremeScale: MANAGED_RISK_PROFILES.aggressive.extreme24hRiskScale,
      chopSlots: MANAGED_RISK_PROFILES.aggressive.chopLowErMaxPositions,
      cooldownMin: MANAGED_RISK_PROFILES.aggressive.reentryCooldownMinutes,
      profitCooldownMin: MANAGED_RISK_PROFILES.aggressive.profitReentryCooldownMinutes,
    },
    {
      risk: 3.5,
      dir: 9,
      beR: 1.5,
      trR: 2.5,
      atrM: 2.5,
      floor: 3.5,
      halve: false,
      notionalRatio: 3.0,
      minStopAtr: 1.6,
      minStopPct: 1.0,
      maxStopPct: 4.5,
      maxBeMovePct: 4.5,
      bonusSlots: 1,
      maxAdds: 2,
      extremeScale: 1.0,
      chopSlots: 2,
      cooldownMin: 60,
      profitCooldownMin: 20,
    },
  );
  assert.equal(MANAGED_RISK_PROFILES.balanced.maxSingleNotionalEquityRatio, 1.8);
  assert.equal(MANAGED_RISK_PROFILES.balanced.maxInitialStopPct, 6.0);
  assert.equal(MANAGED_RISK_PROFILES.balanced.maxBreakevenPriceMovePct, 6.0);
  assert.equal(MANAGED_RISK_PROFILES.balanced.freeRollBonusSlots, 0);
  assert.equal(MANAGED_RISK_PROFILES.conservative.maxInitialStopPct, 6.0);
  assert.equal(MANAGED_RISK_PROFILES.conservative.maxBreakevenPriceMovePct, 6.0);
  assert.equal(MANAGED_RISK_PROFILES.conservative.freeRollBonusSlots, 0);
  assert.equal(MANAGED_RISK_PROFILES.balanced.extreme24hRiskScale, 0.5);
  assert.equal(MANAGED_RISK_PROFILES.balanced.chopLowErMaxPositions, 1);
  assert.equal(MANAGED_RISK_PROFILES.conservative.profitReentryCooldownMinutes, 120);
  assert.equal(MANAGED_RISK_PROFILES.balanced.profitReentryCooldownMinutes, 120);

  assert.equal(isPositionStopAtBreakeven({ side: 'long', entryPrice: 100, stopLoss: 99.5 }), false);
  assert.equal(isPositionStopAtBreakeven({ side: 'long', entryPrice: 100, stopLoss: 100.12 }), true);
  assert.equal(isPositionStopAtBreakeven({ side: 'short', entryPrice: 100, stopLoss: 100.5 }), false);
  assert.equal(isPositionStopAtBreakeven({ side: 'short', entryPrice: 100, stopLoss: 99.8 }), true);
  assert.deepEqual(
    computeEffectiveSlotCapacity(2, 1, [
      { side: 'long', entryPrice: 100, stopLoss: 97 },
      { side: 'short', entryPrice: 10, stopLoss: 10.4 },
    ]),
    { effectiveMaxPositions: 2, freeRolledCount: 0, bonusSlots: 0 },
  );
  assert.deepEqual(
    computeEffectiveSlotCapacity(2, 1, [
      { side: 'long', entryPrice: 100, stopLoss: 100.2 },
      { side: 'short', entryPrice: 10, stopLoss: 9.8 },
    ]),
    { effectiveMaxPositions: 3, freeRolledCount: 2, bonusSlots: 1 },
  );

  for (const id of ['conservative', 'balanced', 'aggressive'] as const) {
    const spec = MANAGED_RISK_PROFILES[id];
    const applied = applyManagedRiskProfile(def, id);
    assert.equal(applied.managedRiskProfile, id);
    assert.equal(applied.riskControl.btcEthMaxLeverage, spec.btcEthMaxLeverage);
    assert.equal(applied.riskControl.altcoinMaxLeverage, spec.altcoinMaxLeverage);
    assert.equal(applied.riskControl.maxMarginUsage, spec.maxMarginUsage);
    assert.equal(applied.riskControl.riskPerTradePercent, spec.riskPerTradePercent);
    assert.equal(applied.riskControl.trailingStopPercent, spec.trailingFloorPct);
    assert.equal(applied.circuitBreaker.maxDailyLossPercent, spec.maxDailyLossPercent);
    assert.equal(inferManagedRiskProfile(applied), id);
  }

  // 兼容历史未落库 managedRiskProfile 字段的老配置
  const legacyConservative = {
    ...def,
    managedRiskProfile: undefined,
    riskControl: { ...def.riskControl, btcEthMaxLeverage: 10, altcoinMaxLeverage: 5 },
  };
  assert.equal(inferManagedRiskProfile(legacyConservative), 'conservative');
});

test('出厂默认值本身不变 —— 传统策略模式仍然有它自己的保守起点', () => {
  /*
   * 这一条防的是"顺手把默认值也改了"。
   *
   * `defaultStrategyConfig()` 服务于**传统策略**模式：那里的参数是操作员在策略
   * 编辑页里明确选的，保守是**有意**的起点。智能托管的"不设边界"是另一件事，
   * 两者不该互相污染 —— 否则改一处会静默改变另一类机器人的行为。
   */
  const rc = defaultStrategyConfig().riskControl;
  assert.equal(rc.maxPositions, 3, '传统策略的默认持仓数仍是 3');
  assert.equal(rc.btcEthMaxLeverage, 5, '传统策略的默认杠杆仍是 5x');
  assert.equal(rc.marginMode, 'isolated', '传统策略的默认保证金模式仍是逐仓');
  assert.equal(rc.minConfidence, 75, '传统策略的默认置信度门槛仍是 75');
});

test('★★★ normalizeTraderMode 安全兼容历史已退役的 jev / ai_team 与未知模式码', () => {
  assert.deepEqual(TRADER_MODES, ['strategy', 'ai_managed', 'quant', 'ai_native', 'portfolio_quant', 'momentum_sniper']);
  assert.equal(normalizeTraderMode('strategy'), 'strategy');
  assert.equal(normalizeTraderMode('ai_managed'), 'ai_managed');
  assert.equal(normalizeTraderMode('quant'), 'quant');
  assert.equal(normalizeTraderMode('ai_native'), 'ai_native');
  assert.equal(normalizeTraderMode('portfolio_quant'), 'portfolio_quant');
  assert.equal(normalizeTraderMode('momentum_sniper'), 'momentum_sniper');
  assert.equal(normalizeTraderMode('ai_team'), 'strategy');
  assert.equal(normalizeTraderMode('jev'), 'strategy');
  assert.equal(normalizeTraderMode(''), 'strategy');
  assert.equal(normalizeTraderMode(null), 'strategy');
  assert.equal(normalizeTraderMode(undefined), 'strategy');
  assert.equal(normalizeTraderMode('unknown_future_mode'), 'strategy');
});

test('★★★ portfolio_quant（V4.5 组合量化）模式谓词、4 档锁定参数与 3/4 档隔离正确', () => {
  assert.ok(AI_DRIVEN_MODES.includes('portfolio_quant'));
  assert.equal(isAiDriven('portfolio_quant'), true);
  assert.equal(isPortfolioQuant('portfolio_quant'), true);
  assert.equal(isPortfolioQuant('quant'), false);
  assert.equal(isPortfolioQuant('ai_managed'), false);
  assert.equal(isPortfolioQuant('ai_native'), false);
  assert.equal(isPortfolioQuant('strategy'), false);

  assert.equal(usesLlm('portfolio_quant'), false);
  assert.equal(usesModelPicker('portfolio_quant'), false);
  assert.equal(usesManagedRadar('portfolio_quant'), false);
  assert.equal(usesManagedRiskProfile('portfolio_quant'), true);

  // 3 档 vs 4 档严格分离：绝不把 'adaptive' 污染进智能托管 / 纯量化 / WFO 3 档
  assert.deepEqual(MANAGED_RISK_PROFILE_IDS, ['conservative', 'balanced', 'aggressive']);
  assert.deepEqual(PORTFOLIO_QUANT_PROFILE_IDS, ['adaptive', 'conservative', 'balanced', 'aggressive']);
  assert.equal(DEFAULT_MANAGED_RISK_PROFILE, 'balanced');
  assert.equal(DEFAULT_PORTFOLIO_QUANT_PROFILE, 'adaptive');
  assert.equal(ManagedRiskProfileSchema.safeParse('adaptive').success, false);
  assert.equal(PortfolioQuantProfileSchema.safeParse('adaptive').success, true);
  assert.equal(TraderRiskProfileSchema.safeParse('adaptive').success, true);

  // 类型守卫
  assert.equal(isManagedRiskProfileId('conservative'), true);
  assert.equal(isManagedRiskProfileId('balanced'), true);
  assert.equal(isManagedRiskProfileId('aggressive'), true);
  assert.equal(isManagedRiskProfileId('adaptive'), false);
  assert.equal(isManagedRiskProfileId(null), false);
  assert.equal(isPortfolioQuantProfileId('adaptive'), true);
  assert.equal(isPortfolioQuantProfileId('balanced'), true);
  assert.equal(isPortfolioQuantProfileId('unknown'), false);

  // 4 档锁定参数精确核验（1:1 对齐 v5.1 认证蓝图，严格 4 档无 turbo）
  assert.deepEqual(
    {
      label: PORTFOLIO_QUANT_PROFILES.adaptive.label,
      shortLabel: PORTFOLIO_QUANT_PROFILES.adaptive.shortLabel,
      targetPortAnnVol: PORTFOLIO_QUANT_PROFILES.adaptive.targetPortAnnVol,
      minVolScale: PORTFOLIO_QUANT_PROFILES.adaptive.minVolScale,
      maxVolScale: PORTFOLIO_QUANT_PROFILES.adaptive.maxVolScale,
      maxGrossLeverage: PORTFOLIO_QUANT_PROFILES.adaptive.maxGrossLeverage,
      maxSingleWeight: PORTFOLIO_QUANT_PROFILES.adaptive.maxSingleWeight,
      ctaScale: PORTFOLIO_QUANT_PROFILES.adaptive.ctaScale,
      carryScale: PORTFOLIO_QUANT_PROFILES.adaptive.carryScale,
      csmomScale: PORTFOLIO_QUANT_PROFILES.adaptive.csmomScale,
      flowAttnScale: PORTFOLIO_QUANT_PROFILES.adaptive.flowAttnScale,
      ddBrakeStartPct: PORTFOLIO_QUANT_PROFILES.adaptive.ddBrakeStartPct,
      ddBrakeEndPct: PORTFOLIO_QUANT_PROFILES.adaptive.ddBrakeEndPct,
      ddBrakeFloor: PORTFOLIO_QUANT_PROFILES.adaptive.ddBrakeFloor,
      ddBrakeDirFloor: PORTFOLIO_QUANT_PROFILES.adaptive.ddBrakeDirFloor,
      ddBrakeNeutFloor: PORTFOLIO_QUANT_PROFILES.adaptive.ddBrakeNeutFloor,
      maxMarginUsage: PORTFOLIO_QUANT_PROFILES.adaptive.maxMarginUsage,
      defaultLeverage: PORTFOLIO_QUANT_PROFILES.adaptive.defaultLeverage,
      maxLeverage: PORTFOLIO_QUANT_PROFILES.adaptive.maxLeverage,
      maxDailyLossPercent: PORTFOLIO_QUANT_PROFILES.adaptive.maxDailyLossPercent,
      maxTotalDrawdownPercent: PORTFOLIO_QUANT_PROFILES.adaptive.maxTotalDrawdownPercent,
    },
    {
      label: '智能动态 · 旗舰',
      shortLabel: '智能动态',
      targetPortAnnVol: 0.64,
      minVolScale: 0.50,
      maxVolScale: 1.55,
      maxGrossLeverage: 4.5,
      maxSingleWeight: 0.44,
      ctaScale: 0.60,
      carryScale: 0.80,
      csmomScale: 0.30,
      flowAttnScale: 0.30,
      ddBrakeStartPct: 18,
      ddBrakeEndPct: 36,
      ddBrakeFloor: 0.55,
      ddBrakeDirFloor: 0.22,
      ddBrakeNeutFloor: 0.78,
      maxMarginUsage: 95,
      defaultLeverage: 5,
      maxLeverage: 5,
      maxDailyLossPercent: 20,
      maxTotalDrawdownPercent: 48,
    },
  );
  assert.deepEqual(
    {
      label: PORTFOLIO_QUANT_PROFILES.conservative.label,
      shortLabel: PORTFOLIO_QUANT_PROFILES.conservative.shortLabel,
      targetPortAnnVol: PORTFOLIO_QUANT_PROFILES.conservative.targetPortAnnVol,
      minVolScale: PORTFOLIO_QUANT_PROFILES.conservative.minVolScale,
      maxVolScale: PORTFOLIO_QUANT_PROFILES.conservative.maxVolScale,
      maxGrossLeverage: PORTFOLIO_QUANT_PROFILES.conservative.maxGrossLeverage,
      maxSingleWeight: PORTFOLIO_QUANT_PROFILES.conservative.maxSingleWeight,
      ctaScale: PORTFOLIO_QUANT_PROFILES.conservative.ctaScale,
      carryScale: PORTFOLIO_QUANT_PROFILES.conservative.carryScale,
      csmomScale: PORTFOLIO_QUANT_PROFILES.conservative.csmomScale,
      flowAttnScale: PORTFOLIO_QUANT_PROFILES.conservative.flowAttnScale,
      ddBrakeStartPct: PORTFOLIO_QUANT_PROFILES.conservative.ddBrakeStartPct,
      ddBrakeEndPct: PORTFOLIO_QUANT_PROFILES.conservative.ddBrakeEndPct,
      ddBrakeFloor: PORTFOLIO_QUANT_PROFILES.conservative.ddBrakeFloor,
      ddBrakeDirFloor: PORTFOLIO_QUANT_PROFILES.conservative.ddBrakeDirFloor,
      ddBrakeNeutFloor: PORTFOLIO_QUANT_PROFILES.conservative.ddBrakeNeutFloor,
      maxMarginUsage: PORTFOLIO_QUANT_PROFILES.conservative.maxMarginUsage,
      defaultLeverage: PORTFOLIO_QUANT_PROFILES.conservative.defaultLeverage,
      maxLeverage: PORTFOLIO_QUANT_PROFILES.conservative.maxLeverage,
      maxDailyLossPercent: PORTFOLIO_QUANT_PROFILES.conservative.maxDailyLossPercent,
      maxTotalDrawdownPercent: PORTFOLIO_QUANT_PROFILES.conservative.maxTotalDrawdownPercent,
    },
    {
      label: '稳健 · 控波24%',
      shortLabel: '稳健',
      targetPortAnnVol: 0.24,
      minVolScale: 0.55,
      maxVolScale: 1.35,
      maxGrossLeverage: 1.6,
      maxSingleWeight: 0.22,
      ctaScale: 0.45,
      carryScale: 0.65,
      csmomScale: 0.22,
      flowAttnScale: 0.22,
      ddBrakeStartPct: 10,
      ddBrakeEndPct: 22,
      ddBrakeFloor: 0.50,
      ddBrakeDirFloor: 0.20,
      ddBrakeNeutFloor: 0.72,
      maxMarginUsage: 90,
      defaultLeverage: 3,
      maxLeverage: 3,
      maxDailyLossPercent: 8,
      maxTotalDrawdownPercent: 22,
    },
  );
  assert.deepEqual(
    {
      label: PORTFOLIO_QUANT_PROFILES.balanced.label,
      shortLabel: PORTFOLIO_QUANT_PROFILES.balanced.shortLabel,
      targetPortAnnVol: PORTFOLIO_QUANT_PROFILES.balanced.targetPortAnnVol,
      minVolScale: PORTFOLIO_QUANT_PROFILES.balanced.minVolScale,
      maxVolScale: PORTFOLIO_QUANT_PROFILES.balanced.maxVolScale,
      maxGrossLeverage: PORTFOLIO_QUANT_PROFILES.balanced.maxGrossLeverage,
      maxSingleWeight: PORTFOLIO_QUANT_PROFILES.balanced.maxSingleWeight,
      ctaScale: PORTFOLIO_QUANT_PROFILES.balanced.ctaScale,
      carryScale: PORTFOLIO_QUANT_PROFILES.balanced.carryScale,
      csmomScale: PORTFOLIO_QUANT_PROFILES.balanced.csmomScale,
      flowAttnScale: PORTFOLIO_QUANT_PROFILES.balanced.flowAttnScale,
      ddBrakeStartPct: PORTFOLIO_QUANT_PROFILES.balanced.ddBrakeStartPct,
      ddBrakeEndPct: PORTFOLIO_QUANT_PROFILES.balanced.ddBrakeEndPct,
      ddBrakeFloor: PORTFOLIO_QUANT_PROFILES.balanced.ddBrakeFloor,
      ddBrakeDirFloor: PORTFOLIO_QUANT_PROFILES.balanced.ddBrakeDirFloor,
      ddBrakeNeutFloor: PORTFOLIO_QUANT_PROFILES.balanced.ddBrakeNeutFloor,
      maxMarginUsage: PORTFOLIO_QUANT_PROFILES.balanced.maxMarginUsage,
      defaultLeverage: PORTFOLIO_QUANT_PROFILES.balanced.defaultLeverage,
      maxLeverage: PORTFOLIO_QUANT_PROFILES.balanced.maxLeverage,
      maxDailyLossPercent: PORTFOLIO_QUANT_PROFILES.balanced.maxDailyLossPercent,
      maxTotalDrawdownPercent: PORTFOLIO_QUANT_PROFILES.balanced.maxTotalDrawdownPercent,
    },
    {
      label: '平衡 · 控波32%',
      shortLabel: '平衡',
      targetPortAnnVol: 0.32,
      minVolScale: 0.55,
      maxVolScale: 1.40,
      maxGrossLeverage: 2.2,
      maxSingleWeight: 0.26,
      ctaScale: 0.58,
      carryScale: 0.80,
      csmomScale: 0.28,
      flowAttnScale: 0.28,
      ddBrakeStartPct: 11,
      ddBrakeEndPct: 24,
      ddBrakeFloor: 0.55,
      ddBrakeDirFloor: 0.22,
      ddBrakeNeutFloor: 0.75,
      maxMarginUsage: 92,
      defaultLeverage: 4,
      maxLeverage: 4,
      maxDailyLossPercent: 12,
      maxTotalDrawdownPercent: 28,
    },
  );
  assert.deepEqual(
    {
      label: PORTFOLIO_QUANT_PROFILES.aggressive.label,
      shortLabel: PORTFOLIO_QUANT_PROFILES.aggressive.shortLabel,
      targetPortAnnVol: PORTFOLIO_QUANT_PROFILES.aggressive.targetPortAnnVol,
      minVolScale: PORTFOLIO_QUANT_PROFILES.aggressive.minVolScale,
      maxVolScale: PORTFOLIO_QUANT_PROFILES.aggressive.maxVolScale,
      maxGrossLeverage: PORTFOLIO_QUANT_PROFILES.aggressive.maxGrossLeverage,
      maxSingleWeight: PORTFOLIO_QUANT_PROFILES.aggressive.maxSingleWeight,
      ctaScale: PORTFOLIO_QUANT_PROFILES.aggressive.ctaScale,
      carryScale: PORTFOLIO_QUANT_PROFILES.aggressive.carryScale,
      csmomScale: PORTFOLIO_QUANT_PROFILES.aggressive.csmomScale,
      flowAttnScale: PORTFOLIO_QUANT_PROFILES.aggressive.flowAttnScale,
      ddBrakeStartPct: PORTFOLIO_QUANT_PROFILES.aggressive.ddBrakeStartPct,
      ddBrakeEndPct: PORTFOLIO_QUANT_PROFILES.aggressive.ddBrakeEndPct,
      ddBrakeFloor: PORTFOLIO_QUANT_PROFILES.aggressive.ddBrakeFloor,
      ddBrakeDirFloor: PORTFOLIO_QUANT_PROFILES.aggressive.ddBrakeDirFloor,
      ddBrakeNeutFloor: PORTFOLIO_QUANT_PROFILES.aggressive.ddBrakeNeutFloor,
      maxMarginUsage: PORTFOLIO_QUANT_PROFILES.aggressive.maxMarginUsage,
      defaultLeverage: PORTFOLIO_QUANT_PROFILES.aggressive.defaultLeverage,
      maxLeverage: PORTFOLIO_QUANT_PROFILES.aggressive.maxLeverage,
      maxDailyLossPercent: PORTFOLIO_QUANT_PROFILES.aggressive.maxDailyLossPercent,
      maxTotalDrawdownPercent: PORTFOLIO_QUANT_PROFILES.aggressive.maxTotalDrawdownPercent,
    },
    {
      label: '进取 · 控波84%',
      shortLabel: '进取',
      targetPortAnnVol: 0.84,
      minVolScale: 0.55,
      maxVolScale: 1.55,
      maxGrossLeverage: 6.2,
      maxSingleWeight: 0.55,
      ctaScale: 0.72,
      carryScale: 0.98,
      csmomScale: 0.36,
      flowAttnScale: 0.36,
      ddBrakeStartPct: 22,
      ddBrakeEndPct: 44,
      ddBrakeFloor: 0.55,
      ddBrakeDirFloor: 0.22,
      ddBrakeNeutFloor: 0.78,
      maxMarginUsage: 95,
      defaultLeverage: 7,
      maxLeverage: 7,
      maxDailyLossPercent: 25,
      maxTotalDrawdownPercent: 58,
    },
  );

  // 新建默认走旗舰 'adaptive'；存量缺省配置推断安全回落 'balanced'（既有在跑机器人零漂移）
  assert.equal(buildPortfolioQuantDefaultConfig().managedRiskProfile, 'adaptive');
  assert.equal(portfolioQuantProfileFor(undefined).id, 'balanced');
  assert.equal(portfolioQuantProfileFor(null).id, 'balanced');
  assert.equal(portfolioQuantProfileFor('unknown').id, 'balanced');
  assert.equal(portfolioQuantProfileFor('turbo').id, 'balanced');
  assert.equal(portfolioQuantProfileFor('adaptive').id, 'adaptive');
  assert.equal(inferPortfolioQuantProfile(null), 'balanced');
  assert.equal(inferPortfolioQuantProfile({ managedRiskProfile: undefined }), 'balanced');
  assert.equal(inferPortfolioQuantProfile({ managedRiskProfile: 'unknown' }), 'balanced');
  assert.equal(inferPortfolioQuantProfile({ managedRiskProfile: 'adaptive' }), 'adaptive');

  for (const id of PORTFOLIO_QUANT_PROFILE_IDS) {
    const spec = PORTFOLIO_QUANT_PROFILES[id];
    assert.equal(spec.csmomRebalanceHours, 24);
    assert.equal(spec.trendRebalanceHours, 24);
    assert.equal(spec.carryRebalanceHours, 24);
    assert.equal(spec.carryTrancheAlpha, 0.35);
    assert.equal(spec.flowAttnRebalanceHours, 24);
    assert.ok(spec.dirVolCapShare >= 0.40 && spec.dirVolCapShare <= 0.55);
    assert.equal(spec.dirMinScale, 0.35);
    assert.ok(spec.dirMaxScale >= 1.00 && spec.dirMaxScale <= 1.30);
    assert.equal(spec.neutTargetMult, 0.94);
    assert.equal(spec.neutMinScale, 0.45);
    assert.ok(spec.neutMaxScale >= 2.80 && spec.neutMaxScale <= 6.0);
    assert.equal(spec.portVolCeilingMult, 1.05);
    assert.deepEqual(spec.neutBudgetShares, { carry: 0.56, csmom: 0.22, flowAttn: 0.22 });
    assert.equal(spec.catastropheStopPct, 20);
    assert.equal(spec.catastropheStopVolMult, 4.0);
    assert.ok(spec.catastropheStopMinPct >= 9 && spec.catastropheStopMinPct <= 16);
    assert.equal(spec.catastropheStopMaxPct, 24);
    assert.equal(spec.makerFirstEnabled, true);
    assert.ok(spec.description.length > 0 && spec.tagline.length > 0);

    const cfg = buildPortfolioQuantDefaultConfig(id);
    assert.equal(cfg.managedRiskProfile, id);
    assert.equal(cfg.riskControl.requireStopLoss, true);
    assert.equal(cfg.riskControl.requireTakeProfit, false);
    assert.equal(cfg.riskControl.marginMode, 'isolated');
    assert.ok(
      cfg.riskControl.riskPerTradePercent >= Math.max(8, spec.maxSingleWeight * spec.catastropheStopMaxPct) &&
        cfg.riskControl.riskPerTradePercent <= 20,
      `${id} 单笔风险上限须覆盖最大单币权重 × 灾难止损且 ≤ 20%`,
    );
    assert.equal(cfg.riskControl.btcEthMaxLeverage, spec.maxLeverage);
    assert.equal(cfg.riskControl.altcoinMaxLeverage, spec.maxLeverage);
    assert.equal(cfg.riskControl.defaultLeverage, spec.defaultLeverage);
    assert.equal(cfg.riskControl.maxMarginUsage, spec.maxMarginUsage);
    assert.ok(
      cfg.riskControl.btcEthMaxPositionValueRatio >= spec.maxSingleWeight + 0.08,
      `${id} 单币名义上限需为单币权重留足死区缓冲`,
    );
    assert.equal(cfg.circuitBreaker.maxDailyLossPercent, spec.maxDailyLossPercent);
    assert.equal(cfg.circuitBreaker.maxTotalDrawdownPercent, spec.maxTotalDrawdownPercent);
  }

  const switched = applyPortfolioQuantRiskProfile(
    {
      ...buildPortfolioQuantDefaultConfig('balanced'),
      circuitBreaker: {
        ...buildPortfolioQuantDefaultConfig('balanced').circuitBreaker,
        watermarkResetAt: '2026-12-01T00:00:00.000Z',
      },
    },
    'adaptive',
  );
  assert.equal(switched.managedRiskProfile, 'adaptive');
  assert.equal(switched.circuitBreaker.watermarkResetAt, '2026-12-01T00:00:00.000Z');
  assert.equal(switched.circuitBreaker.maxDailyLossPercent, PORTFOLIO_QUANT_PROFILES.adaptive.maxDailyLossPercent);

  const clamped = clampPortfolioQuantConfig({
    ...applyPortfolioQuantRiskProfile(switched, 'conservative'),
    riskControl: {
      ...switched.riskControl,
      btcEthMaxLeverage: 50,
      altcoinMaxLeverage: 50,
      requireStopLoss: false,
      requireTakeProfit: true,
      marginMode: 'crossed',
    },
  });
  assert.equal(clamped.managedRiskProfile, 'conservative');
  assert.equal(clamped.riskControl.btcEthMaxLeverage, PORTFOLIO_QUANT_PROFILES.conservative.maxLeverage);
  assert.equal(clamped.riskControl.altcoinMaxLeverage, PORTFOLIO_QUANT_PROFILES.conservative.maxLeverage);
  assert.equal(clamped.riskControl.requireStopLoss, true);
  assert.equal(clamped.riskControl.requireTakeProfit, false);
  assert.equal(clamped.riskControl.marginMode, 'isolated');

  // 存量无 managedRiskProfile 字段的 V4 配置经 clampPortfolioQuantConfig 保持 balanced 零漂移
  const legacyV4 = StrategyConfigSchema.parse({
    ...buildPortfolioQuantDefaultConfig('balanced'),
    managedRiskProfile: undefined,
  });
  assert.equal(clampPortfolioQuantConfig(legacyV4).managedRiskProfile, 'balanced');

  // 防御性收窄：若 'adaptive' 误入 3 档托管辅助函数，一律安全回落 'balanced'
  const rogueAdaptiveOnManaged = StrategyConfigSchema.parse({
    ...unboundedAiManagedConfig('balanced'),
    managedRiskProfile: 'adaptive',
  });
  assert.equal(inferManagedRiskProfile(rogueAdaptiveOnManaged), 'balanced');
  assert.equal(managedProfileLimitsFor('adaptive').id, 'balanced');
  const clampedManaged = clampAiManagedHardLimits(rogueAdaptiveOnManaged);
  assert.equal(clampedManaged.managedRiskProfile, 'balanced');
  assert.equal(clampedManaged.riskControl.btcEthMaxLeverage, MANAGED_RISK_PROFILES.balanced.btcEthMaxLeverage);
});

test('★★★ V4.5 Decision.executionPolicy 仅内部可见（LLM RawDecisionSchema 剥离）+ SymbolInfo/PositionView/V4 遥测契约', () => {
  // RawDecisionSchema 绝不暴露 executionPolicy 给模型，传入也会被 zod strip 掉
  const rawParsed = RawDecisionSchema.parse({
    symbol: 'ETHUSDT',
    action: 'open_long',
    executionPolicy: 'maker_first',
    execution_policy: 'maker_first',
  }) as Record<string, unknown>;
  assert.equal('executionPolicy' in rawParsed, false);
  assert.equal('execution_policy' in rawParsed, false);

  // 内部 Decision / SymbolInfo / PositionView / V4PortfolioOverview 契约编译与字段验证
  const internalDecision: Decision = {
    symbol: 'ETHUSDT',
    action: 'open_long',
    leverage: 3,
    positionSizeUsd: 120,
    executionPolicy: 'maker_first',
    stopLoss: 2000,
    takeProfit: null,
    confidence: 80,
    riskUsd: 24,
    reducePercent: null,
    reduceQuantity: null,
    reasoning: 'V4 rebalance',
    setupScore: null,
    setupScoreBasis: 'V4_OPEN',
    adjustments: [],
  };
  assert.equal(internalDecision.executionPolicy, 'maker_first');

  const symInfo: SymbolInfo = {
    symbol: 'ETHUSDT',
    baseAsset: 'ETH',
    quoteAsset: 'USDT',
    status: 'TRADING',
    pricePrecision: 2,
    quantityPrecision: 3,
    tickSize: 0.01,
    stepSize: 0.001,
    minQty: 0.001,
    maxQty: 10000,
    minNotional: 20,
    contractSize: 1,
    onboardDate: Date.UTC(2020, 0, 1),
  };
  assert.equal(symInfo.onboardDate, Date.UTC(2020, 0, 1));

  const posView: Pick<PositionView, 'symbol' | 'accruedFundingUsd'> = {
    symbol: 'ETHUSDT',
    accruedFundingUsd: 0.42,
  };
  assert.equal(posView.accruedFundingUsd, 0.42);

  const sleeveId: V4SleeveId = 'flow_attn';
  const source: V4SleeveSource = 'flow_attn';
  const regimeId: V4RegimeId = 'balanced_growth';
  const brakeState: V4DrawdownBrakeState = 'caution';
  const alloc: V4AllocationOverviewItem = {
    symbol: 'ETHUSDT',
    source,
    trendContribution: 0.15,
    carryContribution: 0.1,
    csmomContribution: 0.05,
    flowAttnContribution: 0.04,
    activeSleeves: ['trend', 'carry', 'csmom', sleeveId],
    netOffsetSavedUsd: 45,
    accruedFundingUsd: 0.42,
    funding7dAnnualizedPct: 18.5,
    riskCapNote: null,
    stopLossPct: 18.4,
    netWeight: 0.28,
    targetNotionalUsd: 280,
    currentNotionalUsd: 270,
    driftRatio: 0.0357,
    inDeadband: true,
    marginUsedUsd: 90,
    unrealizedPnlUsd: 4.5,
  };
  const overview: V4PortfolioOverview = {
    traderId: 1,
    profileId: 'adaptive',
    profileLabel: PORTFOLIO_QUANT_PROFILES.adaptive.label,
    maxGrossLeverage: 2.8,
    ctaScale: 0.6,
    carryScale: 0.8,
    csmomScale: 0.3,
    flowAttnScale: 0.3,
    maxSingleWeight: 0.30,
    catastropheStopPct: 20,
    deadbandRatio: 0.25,
    trendIntervalHours: 24,
    carryIntervalHours: 24,
    csmomIntervalHours: 24,
    flowAttnIntervalHours: 24,
    lastTrendRebalanceMs: 1,
    nextTrendRebalanceMs: 2,
    lastCarryRebalanceMs: 1,
    nextCarryRebalanceMs: 2,
    lastCsmomRebalanceMs: 1,
    nextCsmomRebalanceMs: 2,
    lastFlowAttnRebalanceMs: 1,
    nextFlowAttnRebalanceMs: 2,
    capitalTier: {
      tierLabel: '标准全分散档(≥250U · K=5/≤16仓)',
      carryK: 5,
      carryHoldRank: 10,
      maxPositions: 16,
      minNotionalCapUsd: 250,
    },
    heldCarryLongs: ['ETHUSDT'],
    heldCarryShorts: ['DOGEUSDT'],
    skippedByMinNotional: [],
    engineVersion: 3,
    regime: {
      regime: regimeId,
      regimeLabel: '均衡复合增长',
      postureSummary: 'V5 四引擎分舱控波均衡共振',
      riskScale: 0.945,
      realizedVolPct: 38.1,
      targetVolPct: 40,
      volScale: 1.05,
      dirVolScale: 0.72,
      neutVolScale: 1.48,
      crisisBetaClampActive: false,
      crisisBetaClampScale: 1.0,
      corr72h: 0.41,
      currentDrawdownPct: 14.2,
      drawdownBrakeState: brakeState,
      drawdownBrakeScale: 0.9,
      drawdownBrakeLabel: '轻度减速 90%',
      netBetaToBtc: 0.18,
    },
    sleeves: [
      {
        id: 'flow_attn',
        label: '量价秩序流突破',
        shortLabel: '量价流',
        enabled: true,
        budgetShare: 0.22,
        effectiveScale: 0.28,
        grossWeight: 0.28,
        netWeight: 0.0,
        longCount: 5,
        shortCount: 5,
        rebalanceHours: 24,
        lastRebalanceMs: 1,
        nextRebalanceMs: 2,
      },
    ],
    netOffsetTotalUsd: 120,
    funding: {
      openAccruedFundingUsd: 1.25,
      realizedFundingUsd: 8.4,
      totalNetFundingUsd: 9.65,
      estimatedDailyFundingUsd: 0.62,
      estimatedAnnualizedCarryPct: 22.6,
      source: 'exact_history',
    },
    execution: {
      makerFirstEnabled: true,
      totalOrders: 20,
      makerFills: 16,
      takerFallbacks: 4,
      makerFillRatePct: 80,
      estimatedFeeSavedUsd: 2.34,
      lastRebalanceMakerPct: 85,
    },
    metrics: {
      equityUsd: 1000,
      longNotionalUsd: 900,
      shortNotionalUsd: 700,
      grossLeverage: 1.6,
      netExposureRatio: 0.2,
      trendNetWeight: 0.2,
      trendGrossWeight: 0.5,
      carryNetWeight: 0,
      carryGrossWeight: 0.8,
      csmomNetWeight: 0,
      csmomGrossWeight: 0.3,
      flowAttnNetWeight: 0,
      flowAttnGrossWeight: 0.3,
      openCount: 10,
      targetCount: 10,
    },
    allocations: [alloc],
    lastUpdatedAt: '2026-12-28T00:00:00.000Z',
  };
  assert.equal(overview.engineVersion, 3);
  assert.equal(overview.regime?.regime, 'balanced_growth');
  assert.equal(overview.regime?.dirVolScale, 0.72);
  assert.equal(overview.regime?.neutVolScale, 1.48);
  assert.equal(overview.regime?.crisisBetaClampActive, false);
  assert.equal(overview.regime?.corr72h, 0.41);
  assert.equal(overview.sleeves?.[0]?.id, 'flow_attn');
  assert.equal(overview.allocations[0]?.flowAttnContribution, 0.04);
  assert.equal(overview.metrics.flowAttnGrossWeight, 0.3);
  assert.equal(overview.funding?.totalNetFundingUsd, 9.65);
  assert.equal(overview.execution?.makerFillRatePct, 80);
});

test('★★★ ai_native 模式谓词隔离正确且不误套托管雷达/三档护栏', () => {
  assert.ok(AI_DRIVEN_MODES.includes('ai_native'));
  assert.equal(isAiDriven('ai_native'), true);
  assert.equal(isAiNative('ai_native'), true);
  assert.equal(isAiNative('ai_managed'), false);
  assert.equal(isAiNative('quant'), false);
  assert.equal(isAiNative('strategy'), false);

  assert.equal(usesModelPicker('strategy'), true);
  assert.equal(usesModelPicker('ai_native'), true);
  assert.equal(usesModelPicker('ai_managed'), true);
  assert.equal(usesModelPicker('quant'), false);

  assert.equal(usesManagedRadar('ai_managed'), true);
  assert.equal(usesManagedRadar('quant'), true);
  assert.equal(usesManagedRadar('ai_native'), false);
  assert.equal(usesManagedRadar('strategy'), false);

  assert.equal(usesManagedRiskProfile('ai_managed'), true);
  assert.equal(usesManagedRiskProfile('quant'), true);
  assert.equal(usesManagedRiskProfile('ai_native'), false);
  assert.equal(usesManagedRiskProfile('strategy'), false);

  assert.equal(usesLlm('ai_native'), true);
  assert.equal(usesLlm('quant'), false);
});

test('★★★ AI_NATIVE_PLAYBOOK_TAGS 穷尽中文标签、归一化与 RawDecisionSchema 解析', () => {
  assert.equal(AI_NATIVE_PLAYBOOK_TAGS.length, 8);
  for (const tag of AI_NATIVE_PLAYBOOK_TAGS) {
    const label = AiNativePlaybookLabels[tag];
    assert.ok(typeof label === 'string' && label.length > 0, `缺少 ${tag} 中文标签`);
    assert.notEqual(label, tag, `${tag} 标签不应等于英文机器码`);
    assert.equal(normalizeAiNativePlaybook(tag), tag);
    const parsed = RawDecisionSchema.parse({ symbol: 'BTCUSDT', action: 'open_long', playbook: tag });
    assert.equal(parsed.playbook, tag);
  }
  assert.equal(normalizeAiNativePlaybook(null), null);
  assert.equal(normalizeAiNativePlaybook(undefined), null);
  assert.equal(normalizeAiNativePlaybook('unknown_tag'), null);
  assert.equal(RawDecisionSchema.parse({ symbol: 'BTCUSDT', action: 'hold', playbook: null }).playbook, null);
  assert.equal(RawDecisionSchema.parse({ symbol: 'BTCUSDT', action: 'hold' }).playbook, undefined);
});

test('★★★ buildAiNativeDefaultConfig 与 clampAiNativeConfig 锁死防爆仓物理安全带', () => {
  const def = buildAiNativeDefaultConfig();
  assert.equal(def.managedRiskProfile, undefined);
  assert.equal(def.riskControl.maxPositions, AI_NATIVE_SAFETY_BOUNDS.maxPositions);
  assert.equal(def.riskControl.btcEthMaxLeverage, AI_NATIVE_SAFETY_BOUNDS.maxLeverage);
  assert.equal(def.riskControl.altcoinMaxLeverage, AI_NATIVE_SAFETY_BOUNDS.maxLeverage);
  assert.equal(def.riskControl.riskPerTradePercent, AI_NATIVE_SAFETY_BOUNDS.maxSingleTradeRiskPct);
  assert.equal(def.riskControl.requireStopLoss, true);
  assert.equal(def.riskControl.requireTakeProfit, false);
  assert.equal(def.riskControl.marginMode, 'isolated');
  assert.equal(def.riskControl.marginBasedLimit, false);
  assert.equal(def.coinSource.minQuoteVolume24h, AI_NATIVE_SAFETY_BOUNDS.minQuoteVolume24hUsd);
  assert.equal(def.coinSource.excludeStablecoins, true);
  assert.equal(def.circuitBreaker.maxDailyLossPercent, AI_NATIVE_SAFETY_BOUNDS.defaultDailyLossPct);
  assert.equal(def.circuitBreaker.maxTotalDrawdownPercent, AI_NATIVE_SAFETY_BOUNDS.defaultTotalDrawdownPct);

  const dirty: ReturnType<typeof buildAiNativeDefaultConfig> = {
    ...def,
    managedRiskProfile: 'aggressive',
    coinSource: { ...def.coinSource, minQuoteVolume24h: 100_000, excludeStablecoins: false },
    riskControl: {
      ...def.riskControl,
      maxPositions: 18,
      btcEthMaxLeverage: 125,
      altcoinMaxLeverage: 50,
      defaultLeverage: 40,
      btcEthMaxPositionValueRatio: 50,
      altcoinMaxPositionValueRatio: 30,
      maxMarginUsage: 100,
      riskPerTradePercent: 15,
      marginBasedLimit: true,
      requireStopLoss: false,
      requireTakeProfit: true,
      marginMode: 'crossed',
      minStopLossFeeMultiple: 0,
    },
    circuitBreaker: {
      ...def.circuitBreaker,
      maxDailyLossPercent: 0,
      maxTotalDrawdownPercent: 80,
    },
  };
  const clamped = clampAiNativeConfig(dirty);
  assert.equal(clamped.managedRiskProfile, undefined);
  assert.equal(clamped.coinSource.minQuoteVolume24h, 3_000_000);
  assert.equal(clamped.coinSource.excludeStablecoins, true);
  assert.equal(clamped.riskControl.maxPositions, 6);
  assert.equal(clamped.riskControl.btcEthMaxLeverage, 20);
  assert.equal(clamped.riskControl.altcoinMaxLeverage, 20);
  assert.equal(clamped.riskControl.defaultLeverage, 20);
  assert.equal(clamped.riskControl.btcEthMaxPositionValueRatio, 20);
  assert.equal(clamped.riskControl.altcoinMaxPositionValueRatio, 20);
  assert.equal(clamped.riskControl.maxMarginUsage, 90);
  assert.equal(clamped.riskControl.riskPerTradePercent, 5);
  assert.equal(clamped.riskControl.marginBasedLimit, false);
  assert.equal(clamped.riskControl.requireStopLoss, true);
  assert.equal(clamped.riskControl.requireTakeProfit, false);
  assert.equal(clamped.riskControl.marginMode, 'isolated');
  assert.equal(clamped.riskControl.minStopLossFeeMultiple, 3);
  assert.equal(clamped.circuitBreaker.maxDailyLossPercent, 20);
  assert.equal(clamped.circuitBreaker.maxTotalDrawdownPercent, 40);

  // 合法更保守的自定义值必须保留，不被强行抬高
  const conservativeCustom = clampAiNativeConfig({
    ...def,
    coinSource: { ...def.coinSource, minQuoteVolume24h: 10_000_000 },
    riskControl: {
      ...def.riskControl,
      maxPositions: 3,
      btcEthMaxLeverage: 10,
      altcoinMaxLeverage: 8,
      defaultLeverage: 4,
      riskPerTradePercent: 2.5,
      maxMarginUsage: 60,
    },
    circuitBreaker: {
      ...def.circuitBreaker,
      maxDailyLossPercent: 10,
      maxTotalDrawdownPercent: 25,
    },
  });
  assert.equal(conservativeCustom.coinSource.minQuoteVolume24h, 10_000_000);
  assert.equal(conservativeCustom.riskControl.maxPositions, 3);
  assert.equal(conservativeCustom.riskControl.btcEthMaxLeverage, 10);
  assert.equal(conservativeCustom.riskControl.altcoinMaxLeverage, 8);
  assert.equal(conservativeCustom.riskControl.defaultLeverage, 4);
  assert.equal(conservativeCustom.riskControl.riskPerTradePercent, 2.5);
  assert.equal(conservativeCustom.riskControl.maxMarginUsage, 60);
  assert.equal(conservativeCustom.circuitBreaker.maxDailyLossPercent, 10);
  assert.equal(conservativeCustom.circuitBreaker.maxTotalDrawdownPercent, 25);

  // 非法 <= 0 / NaN 边界兜底
  const zeroPos = clampAiNativeConfig({
    ...def,
    riskControl: { ...def.riskControl, maxPositions: 0, riskPerTradePercent: Number.NaN },
  });
  assert.equal(zeroPos.riskControl.maxPositions, 1);
  assert.equal(zeroPos.riskControl.riskPerTradePercent, 5);
});

test('★★★ P2 #11：LOG_SCOPE_LABELS / LOG_SCOPE_ICONS / logScopeKind 覆盖全部服务端 createLogger scope', () => {
  const here = fileURLToPath(new URL('.', import.meta.url));
  const serverSrc = join(here, '..', '..', 'server', 'src');
  assert.ok(existsSync(serverSrc), '应能定位 packages/server/src');

  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === 'dist') continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.endsWith('.ts') && !entry.endsWith('.test.ts')) files.push(full);
    }
  };
  walk(serverSrc);

  const scopes = new Set<string>();
  for (const f of files) {
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(/createLogger\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      scopes.add(m[1]!);
    }
  }
  assert.ok(scopes.size >= 15, `应扫出全部服务端 logger scope，实得 ${scopes.size}`);

  for (const scope of scopes) {
    assert.ok(
      typeof LOG_SCOPE_LABELS[scope] === 'string' && LOG_SCOPE_LABELS[scope]!.length > 0,
      `LOG_SCOPE_LABELS 缺少 '${scope}'`,
    );
    assert.notEqual(logScopeLabel(scope), scope, `logScopeLabel('${scope}') 不应退回原码`);
    assert.ok(
      typeof LOG_SCOPE_ICONS[scope] === 'string' && LOG_SCOPE_ICONS[scope]!.length > 0,
      `LOG_SCOPE_ICONS 缺少 '${scope}'`,
    );
    assert.notEqual(logScopeKind(scope), 'other', `logScopeKind('${scope}') 不应退化为 'other'`);
  }
  assert.equal(logScopeKind('gate:broker'), 'exchange');
  assert.equal(logScopeKind('routed-model'), 'ai');
  assert.equal(logScopeKind('managed:cycle'), 'runtime');
  assert.equal(logScopeKind('managed:review'), 'runtime');
  assert.equal(logScopeKind('radar:pulse'), 'runtime');
});

test('★★★ V4.5 可选 AI 投委协同（portfolioAiAssist）默认关闭且跨档位切换完整保留', () => {
  assert.equal(usesLlm('portfolio_quant'), false, '模式级 usesLlm 默认保持 false');
  assert.equal(traderUsesLlm('portfolio_quant'), false);
  assert.equal(traderUsesLlm('portfolio_quant', { portfolioAiAssistEnabled: false }), false);
  assert.equal(traderUsesLlm('portfolio_quant', { portfolioAiAssistEnabled: true }), true);
  assert.equal(traderUsesLlm('quant', { portfolioAiAssistEnabled: true }), false);

  const base = buildPortfolioQuantDefaultConfig('adaptive');
  assert.equal(isPortfolioAiAssistEnabled(base), false);
  assert.equal(isPortfolioEventDefenseEnabled(base), false);

  const enabled = applyPortfolioAiAssistConfig(base, { enabled: true, eventDefenseEnabled: true });
  assert.equal(isPortfolioAiAssistEnabled(enabled), true);
  assert.equal(isPortfolioEventDefenseEnabled(enabled), true);

  // 热切换风险档位不得悄悄丢失 portfolioAiAssist 开关
  const switched = applyPortfolioQuantRiskProfile(enabled, 'balanced');
  assert.equal(switched.managedRiskProfile, 'balanced');
  assert.equal(isPortfolioAiAssistEnabled(switched), true);
  assert.equal(isPortfolioEventDefenseEnabled(switched), true);

  const disabled = applyPortfolioAiAssistConfig(switched, { enabled: false });
  assert.equal(isPortfolioAiAssistEnabled(disabled), false);
});
