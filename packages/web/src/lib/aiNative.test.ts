/**
 * 「AI 原生（实验）」模式前端纯辅助函数、徽章穷尽性与轨迹导出鉴权单测。
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AI_NATIVE_PLAYBOOK_TAGS,
  AI_NATIVE_SAFETY_BOUNDS,
  AiNativePlaybookLabels,
  TRADER_MODES,
  isAiNative,
  usesManagedRadar,
  usesManagedRiskProfile,
  usesModelPicker,
} from '@aq/shared';
import { MODE_BADGE } from '../components/Badges';
import { ApiError, api, clearToken, setToken } from './api';
import {
  AI_NATIVE_DEFAULT_PAPER_BALANCE,
  AI_NATIVE_HEAD_RETRY_DELAY_MS,
  TRAILING_TP_TITLE,
  buildVisibleRecordKey,
  formatPlaybookLabel,
  formatPlaybookWinRate,
  formatTakeProfitDisplay,
  hasTrajectoryMatch,
  initialAiNativeModelSelection,
  needsExperimentalLiveAck,
  needsPatchExperimentalLiveAck,
  parseAiNativeEditableBounds,
  parseCustomRssLines,
  parseVisibleRecordKey,
  planAiNativeTrajectoryFetch,
  resolveAiNativeModelPatch,
  resolveExperimentalLiveAckGate,
  shouldScheduleTrajectoryHeadRetry,
  validateAiNativeEditableBounds,
} from './aiNative';
import { toolLabelOf } from './toolLabels';

test('★ optional TP = null / <= 0 渲染为「追踪」并带解释 title；正数去末尾零', () => {
  for (const emptyTp of [null, undefined, 0, -5, Number.NaN]) {
    const out = formatTakeProfitDisplay(emptyTp);
    assert.equal(out.kind, 'trailing', `takeProfit=${String(emptyTp)} 应渲染为 trailing`);
    assert.equal(out.text, '追踪');
    assert.equal(out.title, TRAILING_TP_TITLE);
  }

  assert.deepEqual(formatTakeProfitDisplay(null, { isForeign: true }), {
    kind: 'foreign',
    text: '—',
  });
  assert.deepEqual(formatTakeProfitDisplay(null, { protectionPending: true }), {
    kind: 'pending',
    text: '挂单中',
  });

  assert.deepEqual(formatTakeProfitDisplay(90.4), { kind: 'price', text: '90.4' });
  assert.deepEqual(formatTakeProfitDisplay(0.0039), { kind: 'price', text: '0.0039' });
  assert.deepEqual(formatTakeProfitDisplay(71250.5), { kind: 'price', text: '71,250.5' });
});

test('★ playbook 标签映射覆盖全部 AI_NATIVE_PLAYBOOK_TAGS 且未知安全返回 null', () => {
  for (const tag of AI_NATIVE_PLAYBOOK_TAGS) {
    assert.equal(formatPlaybookLabel(tag), AiNativePlaybookLabels[tag]);
    assert.ok((formatPlaybookLabel(tag) ?? '').length >= 2);
  }
  assert.equal(formatPlaybookLabel(null), null);
  assert.equal(formatPlaybookLabel(undefined), null);
  assert.equal(formatPlaybookLabel(''), null);
  assert.equal(formatPlaybookLabel('unknown_tag'), null);
});

test('★ ai_native 模式谓词、默认本金与 MODE_BADGE 穷尽性', () => {
  assert.ok(TRADER_MODES.includes('ai_native'));
  assert.equal(isAiNative('ai_native'), true);
  assert.equal(isAiNative('ai_managed'), false);
  assert.equal(usesModelPicker('ai_native'), true);
  assert.equal(usesModelPicker('strategy'), true);
  assert.equal(usesModelPicker('ai_managed'), false);
  assert.equal(usesModelPicker('quant'), false);
  assert.equal(usesManagedRiskProfile('ai_native'), false);
  assert.equal(usesManagedRadar('ai_native'), false);
  assert.equal(AI_NATIVE_DEFAULT_PAPER_BALANCE, 100);

  for (const mode of TRADER_MODES) {
    assert.ok(MODE_BADGE[mode]?.text, `MODE_BADGE 缺少 ${mode}`);
  }
  assert.equal(MODE_BADGE.ai_native.text, 'AI 原生');
  assert.equal(MODE_BADGE.ai_native.experimental, true);
});

test('★★★ experimentalLiveAck 门控：仅 ai_native + 真实主网账户强制勾选，绝不误发 true', () => {
  // 纯模拟盘 / 测试网 / 其它模式：均不强制确认
  assert.equal(needsExperimentalLiveAck({ mode: 'ai_native', exchangeAccountId: null }), false);
  assert.equal(
    needsExperimentalLiveAck({ mode: 'ai_native', exchangeAccountId: 3, accountTestnet: true }),
    false,
  );
  assert.equal(
    needsExperimentalLiveAck({ mode: 'ai_managed', exchangeAccountId: 3, accountTestnet: false }),
    false,
  );
  assert.equal(
    needsExperimentalLiveAck({ mode: 'quant', exchangeAccountId: 3, accountTestnet: false }),
    false,
  );
  assert.equal(
    needsExperimentalLiveAck({ mode: 'strategy', exchangeAccountId: 3, accountTestnet: false }),
    false,
  );

  // ai_native + 真实交易所主网账户：强制确认
  assert.equal(
    needsExperimentalLiveAck({ mode: 'ai_native', exchangeAccountId: 7, accountTestnet: false }),
    true,
  );
  assert.equal(needsExperimentalLiveAck({ mode: 'ai_native', exchangeAccountId: 7 }), true);

  // Gate 输出
  assert.deepEqual(resolveExperimentalLiveAckGate(false, false), {
    canSubmit: true,
    payloadField: {},
  });
  assert.deepEqual(resolveExperimentalLiveAckGate(false, true), {
    canSubmit: true,
    payloadField: {},
  });
  assert.deepEqual(resolveExperimentalLiveAckGate(true, false), {
    canSubmit: false,
    payloadField: {},
  });
  assert.deepEqual(resolveExperimentalLiveAckGate(true, true), {
    canSubmit: true,
    payloadField: { experimentalLiveAck: true },
  });

  // PATCH 模拟盘 -> 实盘切换门控
  assert.equal(
    needsPatchExperimentalLiveAck({
      mode: 'ai_native',
      wasLive: false,
      nextDryRun: false,
      nextExchangeAccountId: 9,
      accountTestnet: false,
    }),
    true,
  );
  assert.equal(
    needsPatchExperimentalLiveAck({
      mode: 'ai_native',
      wasLive: false,
      nextDryRun: true,
      nextExchangeAccountId: 9,
      accountTestnet: false,
    }),
    false,
  );
  assert.equal(
    needsPatchExperimentalLiveAck({
      mode: 'ai_native',
      wasLive: true,
      nextDryRun: false,
      nextExchangeAccountId: 9,
      accountTestnet: false,
    }),
    false,
  );
  assert.equal(
    needsPatchExperimentalLiveAck({
      mode: 'ai_native',
      wasLive: false,
      nextDryRun: false,
      nextExchangeAccountId: 9,
      accountTestnet: true,
    }),
    false,
  );
});

test('★★ parseAiNativeEditableBounds 与 validateAiNativeEditableBounds 严守物理安全带', () => {
  const defaults = parseAiNativeEditableBounds(null);
  assert.equal(defaults.maxPositions, AI_NATIVE_SAFETY_BOUNDS.maxPositions);
  assert.equal(defaults.maxLeverage, AI_NATIVE_SAFETY_BOUNDS.maxLeverage);
  assert.equal(defaults.maxSingleTradeRiskPct, AI_NATIVE_SAFETY_BOUNDS.maxSingleTradeRiskPct);
  assert.equal(defaults.minQuoteVolume24hUsd, AI_NATIVE_SAFETY_BOUNDS.minQuoteVolume24hUsd);
  assert.equal(defaults.maxDailyLossPercent, AI_NATIVE_SAFETY_BOUNDS.defaultDailyLossPct);
  assert.equal(defaults.maxTotalDrawdownPercent, AI_NATIVE_SAFETY_BOUNDS.defaultTotalDrawdownPct);
  assert.equal(validateAiNativeEditableBounds(defaults), null);

  // 畸形 JSON 回落安全默认值
  assert.deepEqual(parseAiNativeEditableBounds('{broken json'), defaults);

  // 越界落库 JSON 自动钳制到安全带内
  const clamped = parseAiNativeEditableBounds(
    JSON.stringify({
      coinSource: { minQuoteVolume24h: 100 },
      riskControl: { maxPositions: 99, btcEthMaxLeverage: 50, altcoinMaxLeverage: 50, riskPerTradePercent: 18 },
      circuitBreaker: { maxDailyLossPercent: 0, maxTotalDrawdownPercent: 80 },
    }),
  );
  assert.equal(clamped.maxPositions, 6);
  assert.equal(clamped.maxLeverage, 20);
  assert.equal(clamped.maxSingleTradeRiskPct, 5);
  assert.equal(clamped.minQuoteVolume24hUsd, 3_000_000);
  assert.equal(clamped.maxDailyLossPercent, 20);
  assert.equal(clamped.maxTotalDrawdownPercent, 40);

  // 表单校验拦截所有越界值
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxPositions: 0 }));
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxPositions: 7 }));
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxLeverage: 21 }));
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxSingleTradeRiskPct: 0.4 }));
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxSingleTradeRiskPct: 5.1 }));
  assert.ok(validateAiNativeEditableBounds({ ...defaults, minQuoteVolume24hUsd: 2_999_999 }));
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxDailyLossPercent: 0 }));
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxDailyLossPercent: 0.5 }));
  assert.equal(validateAiNativeEditableBounds({ ...defaults, maxDailyLossPercent: 1 }), null);
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxDailyLossPercent: 21 }));
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxTotalDrawdownPercent: 0 }));
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxTotalDrawdownPercent: 0.5 }));
  assert.equal(validateAiNativeEditableBounds({ ...defaults, maxTotalDrawdownPercent: 1 }), null);
  assert.ok(validateAiNativeEditableBounds({ ...defaults, maxTotalDrawdownPercent: 41 }));

  // 历史库值若为 0.5% 也会被 parse 抬升到 >= 1% 与服务端 schema 对齐
  const raisedMin = parseAiNativeEditableBounds(
    JSON.stringify({ circuitBreaker: { maxDailyLossPercent: 0.5, maxTotalDrawdownPercent: 0.5 } }),
  );
  assert.equal(raisedMin.maxDailyLossPercent, 1);
  assert.equal(raisedMin.maxTotalDrawdownPercent, 1);
});

test('★★★ P1 #4 ai_native 预设模型初始值与全部切换路径（含占位同 ID 与切回 null）', () => {
  // 初始化下拉框：preset 即使库里有占位 aiModelId 也必须显示空串（系统默认预设模型）
  assert.equal(
    initialAiNativeModelSelection({ mode: 'ai_native', aiModelId: 5, aiNativeUsePresetModel: true }),
    '',
  );
  assert.equal(
    initialAiNativeModelSelection({ mode: 'ai_native', aiModelId: null, aiNativeUsePresetModel: false }),
    '',
  );
  assert.equal(
    initialAiNativeModelSelection({ mode: 'ai_native', aiModelId: 5, aiNativeUsePresetModel: false }),
    5,
  );
  assert.equal(
    initialAiNativeModelSelection({ mode: 'strategy', aiModelId: 5, aiNativeUsePresetModel: true }),
    5,
  );

  // 1) preset → preset：省略 aiModelId
  const p2p = resolveAiNativeModelPatch({
    wasPreset: true,
    currentAiModelId: 5,
    selectedAiModelId: '',
  });
  assert.deepEqual(p2p, {});
  assert.equal('aiModelId' in p2p, false);

  // 2) preset → 与占位 FK 同 ID 的显式模型：必须显式下发数字 ID 以解除 preset 标记
  assert.deepEqual(
    resolveAiNativeModelPatch({
      wasPreset: true,
      currentAiModelId: 5,
      selectedAiModelId: 5,
    }),
    { aiModelId: 5 },
  );

  // 3) preset → 其它显式模型：下发数字 ID
  assert.deepEqual(
    resolveAiNativeModelPatch({
      wasPreset: true,
      currentAiModelId: 5,
      selectedAiModelId: 9,
    }),
    { aiModelId: 9 },
  );

  // 4) explicit → preset：必须显式下发 aiModelId: null
  const e2p = resolveAiNativeModelPatch({
    wasPreset: false,
    currentAiModelId: 5,
    selectedAiModelId: '',
  });
  assert.deepEqual(e2p, { aiModelId: null });
  assert.equal('aiModelId' in e2p, true);

  // 5) explicit → 同一个显式模型：省略
  assert.deepEqual(
    resolveAiNativeModelPatch({
      wasPreset: false,
      currentAiModelId: 5,
      selectedAiModelId: 5,
    }),
    {},
  );

  // 6) explicit → 另一个显式模型：下发新数字 ID
  assert.deepEqual(
    resolveAiNativeModelPatch({
      wasPreset: false,
      currentAiModelId: 5,
      selectedAiModelId: 9,
    }),
    { aiModelId: 9 },
  );
});

test('★ 胜率双口径兼容、RSS 行解析与 15 工具中文名', () => {
  assert.equal(formatPlaybookWinRate(0.625, 5, 8), '62.50%');
  assert.equal(formatPlaybookWinRate(62.5, 5, 8), '62.50%');
  assert.equal(formatPlaybookWinRate(0, 0, 0), '0.00%');

  assert.deepEqual(
    parseCustomRssLines('  https://example.com/a.xml \n\nhttps://example.com/b.xml\r\nhttps://example.com/a.xml  '),
    ['https://example.com/a.xml', 'https://example.com/b.xml'],
  );

  for (const tool of [
    'scan_market',
    'inspect_symbol',
    'get_klines',
    'get_orderbook_depth',
    'get_derivatives_flow',
    'get_sector_breadth',
    'calc_trade_plan',
    'simulate_portfolio',
    'get_intel_brief',
    'query_track_record',
    'update_notes',
    'update_thesis',
    'update_playbook',
    'schedule_next_check',
    'finalize',
  ]) {
    assert.notEqual(toolLabelOf(tool), tool, `工具 ${tool} 应有中文短标签`);
  }
});

test('★★ api.exportAiNativeTrajectories 保留鉴权头、same-origin 凭据并解析文件名', async () => {
  const originalFetch = globalThis.fetch;
  const originalStorage = globalThis.localStorage;
  const mem = new Map<string, string>();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => mem.get(k) ?? null,
      setItem: (k: string, v: string) => {
        mem.set(k, v);
      },
      removeItem: (k: string) => {
        mem.delete(k);
      },
    },
  });

  setToken('demo-session-token');
  let capturedUrl = '';
  let capturedAuth = '';
  let capturedCreds: RequestCredentials | undefined;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    capturedUrl = String(input);
    const headers = (init?.headers ?? {}) as Record<string, string>;
    capturedAuth = headers.Authorization ?? '';
    capturedCreds = init?.credentials;
    return new Response('{"messages":[]}\n', {
      status: 200,
      headers: {
        'content-type': 'application/x-ndjson',
        'content-disposition': 'attachment; filename="trader-23-sft.jsonl"',
      },
    });
  }) as typeof fetch;

  try {
    const res = await api.exportAiNativeTrajectories(23, { format: 'openai_sft', limit: 500 });
    assert.equal(capturedUrl, '/api/traders/23/ai-native/trajectories/export?format=openai_sft&limit=500');
    assert.equal(capturedAuth, 'Bearer demo-session-token');
    assert.equal(capturedCreds, 'same-origin');
    assert.equal(res.filename, 'trader-23-sft.jsonl');
    assert.equal(await res.blob.text(), '{"messages":[]}\n');

    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ error: '暂无轨迹可导出' }), {
        status: 404,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;

    await assert.rejects(
      () => api.exportAiNativeTrajectories(23, { format: 'rl_reward' }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 404);
        assert.equal(err.message, '暂无轨迹可导出');
        return true;
      },
    );
  } finally {
    clearToken();
    globalThis.fetch = originalFetch;
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: originalStorage,
    });
  }
});

test('★★★ DecisionFeed 轨迹拉取键稳定、abort/失败不锁死且新周期缺失仅补拉 1 次', () => {
  // 1) 不同数组引用但相同 (id, cycleNumber) 产出严格相等的 primitive key，过滤 pending id <= 0
  const k1 = buildVisibleRecordKey([
    { id: 6668, cycleNumber: 1 },
    { id: 0, cycleNumber: 2 },
    { id: -1, cycleNumber: 0 },
  ]);
  const k2 = buildVisibleRecordKey([{ id: 6668, cycleNumber: 1 }]);
  assert.equal(k1, '6668:1');
  assert.equal(k1, k2);
  assert.deepEqual(parseVisibleRecordKey(k1), [{ id: 6668, cycleNumber: 1 }]);
  assert.deepEqual(parseVisibleRecordKey(''), []);

  // 2) 未提交前（例如 StrictMode abort 或 5xx 失败）：重算计划仍会发起 head batch，绝不永久跳过
  const committedIds = new Set<number>();
  const firstPlan = planAiNativeTrajectoryFetch({
    traderId: 23,
    visible: [{ id: 6668, cycleNumber: 1 }],
    committedBatchKey: null,
    committedRecordIds: committedIds,
    pageSize: 20,
  });
  assert.deepEqual(firstPlan, {
    batchKey: '23:6668',
    headId: 6668,
    headCycle: 1,
    needHeadBatch: true,
    headIds: [6668],
    singleIds: [],
  });

  // 模拟请求被 abort（不写 committedBatchKey / committedIds），再次规划仍命中 head batch
  const retryAfterAbort = planAiNativeTrajectoryFetch({
    traderId: 23,
    visible: parseVisibleRecordKey(k1),
    committedBatchKey: null,
    committedRecordIds: committedIds,
    pageSize: 20,
  });
  assert.equal(retryAfterAbort?.needHeadBatch, true);

  // 3) 仅在 fulfilled 后提交：同列表不再重复请求
  committedIds.add(6668);
  assert.equal(
    planAiNativeTrajectoryFetch({
      traderId: 23,
      visible: [{ id: 6668, cycleNumber: 1 }],
      committedBatchKey: '23:6668',
      committedRecordIds: committedIds,
      pageSize: 20,
    }),
    null,
  );

  // 4) 翻页追加更早记录：仅拉取未提交 ID（不重拉 head batch）
  const page2Plan = planAiNativeTrajectoryFetch({
    traderId: 23,
    visible: [
      { id: 6668, cycleNumber: 1 },
      { id: 6667, cycleNumber: 0 },
      { id: 6666, cycleNumber: 0 },
    ],
    committedBatchKey: '23:6668',
    committedRecordIds: committedIds,
    pageSize: 20,
  });
  assert.deepEqual(page2Plan, {
    batchKey: '23:6668',
    headId: 6668,
    headCycle: 1,
    needHeadBatch: false,
    headIds: [],
    singleIds: [6667, 6666],
  });

  // 5) 新周期到达头部：触发新一轮 head batch，超出 pageSize 的未提交项走 singleIds
  const newHeadPlan = planAiNativeTrajectoryFetch({
    traderId: 23,
    visible: [
      { id: 6669, cycleNumber: 2 },
      { id: 6668, cycleNumber: 1 },
      { id: 6660, cycleNumber: 0 },
    ],
    committedBatchKey: '23:6668',
    committedRecordIds: committedIds,
    pageSize: 2,
  });
  assert.deepEqual(newHeadPlan, {
    batchKey: '23:6669',
    headId: 6669,
    headCycle: 2,
    needHeadBatch: true,
    headIds: [6669, 6668],
    singleIds: [6660],
  });

  // 6) 新周期落库竞态：decisionRecordId 或 cycleNumber 任一命中即不重试；未命中仅重试 1 次
  assert.equal(hasTrajectoryMatch([{ decisionRecordId: 6668, cycleNumber: 1 }], 6668, 1), true);
  assert.equal(hasTrajectoryMatch([{ decisionRecordId: null, cycleNumber: 1 }], 6668, 1), true);
  assert.equal(hasTrajectoryMatch([{ decisionRecordId: 6667, cycleNumber: 0 }], 6668, 1), false);
  assert.equal(shouldScheduleTrajectoryHeadRetry({ matchedHead: false, alreadyRetried: false }), true);
  assert.equal(shouldScheduleTrajectoryHeadRetry({ matchedHead: false, alreadyRetried: true }), false);
  assert.equal(shouldScheduleTrajectoryHeadRetry({ matchedHead: true, alreadyRetried: false }), false);
  assert.equal(AI_NATIVE_HEAD_RETRY_DELAY_MS, 1_500);
});
