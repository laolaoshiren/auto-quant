import {
  STRATEGY_PRESETS,
  StrategyConfigSchema,
  presetOfConfig,
  type StrategyConfig,
  type StrategyPreset,
} from '@aq/shared';

/** 按 id 取预设（控制台的 `<select>` 只拿得到 id）。 */
export function presetById(id: string | null): StrategyPreset | undefined {
  if (!id) return undefined;
  return STRATEGY_PRESETS.find((preset) => preset.id === id);
}

/**
 * ⚠️ **这里曾经导出一个 `applyPreset(current, preset)`，已删除。**
 *
 * 它是本缺陷的载体：签名逼调用方交出一份"当前配置"，而那正是"以草稿为底叠 patch"
 * 的语义 —— 未在 `patch` 里声明的字段于是继承上一份预设（`indicators` /
 * `drawdownGuard` 三套预设声明得不一样），而提示词与徽章都按新预设渲染。
 * `safeParse` 失败时它还静默 `return current`，调用方照样弹「已应用到草稿」。
 *
 * 现在两个入口（编辑器、策略列表的"从预设新建"）都直接调共享包的
 * `resolvePreset(preset)`：**它根本不接受"当前配置"** ——
 * 这是"上游缺陷不可能再犯"的那种修法，比"记得不要传"可靠。
 *
 * ⇒ **本文件不再 import / 引用 `resolvePreset`**（它只属于两个调用点）。
 * 这里保留这段文字是因为 `presetWiring.test.ts` 的守卫要求"不得再导出 applyPreset"，
 * 而那句断言的前提是守卫确实盯在 lib/strategy.ts 上 —— 见那个测试里的注记。
 */

/**
 * 当前草稿**还等于**哪一份预设（不等于任何一份时返回 `null`）。
 *
 * 界面用它决定徽章敢不敢写「预设：稳健」—— 判据是**配置本身**，不是那个会过期的
 * `presetId` 字段（`strategies.preset_id` 只记录"从哪份模板克隆来的"，
 * 而 `PATCH /api/strategies/:id` 根本不收它：`api/server.ts:1662-1667`）。
 */
export function activePreset(config: StrategyConfig): StrategyPreset | null {
  return presetOfConfig(config);
}

export interface ValidationResult {
  ok: boolean;
  config: StrategyConfig | null;
  /** `path.to.field` → first message. */
  errors: Record<string, string>;
}

/** 字段路径 → 面向用户的中文名称（校验汇总与字段跳转用，严禁暴露原始英文键名）。 */
const FIELD_LABELS: Record<string, string> = {
  name: '标识 · 策略名称',
  description: '标识 · 描述',
  tradingMode: '标识 · 交易模式',
  'coinSource.sourceType': '币种来源 · 币种池模式',
  'coinSource.staticCoins': '币种来源 · 静态币种列表',
  'coinSource.coinPoolLimit': '币种来源 · 币种池数量',
  'coinSource.funnelUniverseLimit': '币种来源 · 漏斗入口宽度',
  'coinSource.coinPoolRank': '币种来源 · 币种池排名依据',
  'coinSource.minQuoteVolume24h': '币种来源 · 最小 24h 成交额',
  'coinSource.minOpenInterestUsd': '币种来源 · 最小持仓量',
  'coinSource.oiTopLimit': '币种来源 · 持仓量领先数量',
  'coinSource.oiTopWindowHours': '币种来源 · 持仓量窗口',
  'coinSource.minScore': '币种来源 · 候选评分门槛',
  'indicators.kline.primaryTimeframe': '指标 · 主周期',
  'indicators.kline.selectedTimeframes': '指标 · 已选 K 线周期',
  'indicators.kline.primaryCount': '指标 · 每周期 K 线数',
  'indicators.kline.promptPoints': '指标 · 提示词渲染点数',
  'indicators.emaPeriods': '指标 · EMA 周期',
  'indicators.macdFast': '指标 · MACD 快线',
  'indicators.macdSlow': '指标 · MACD 慢线',
  'indicators.macdSignal': '指标 · MACD 信号线',
  'indicators.rsiPeriods': '指标 · RSI 周期',
  'indicators.atrPeriods': '指标 · ATR 周期',
  'riskControl.maxPositions': '核心风控 · 同时持仓上限',
  'riskControl.btcEthMaxLeverage': '核心风控 · BTC/ETH 杠杆上限',
  'riskControl.altcoinMaxLeverage': '核心风控 · 山寨币杠杆上限',
  'riskControl.defaultLeverage': '核心风控 · 默认杠杆',
  'riskControl.btcEthMaxPositionValueRatio': '核心风控 · BTC/ETH 仓位上限',
  'riskControl.altcoinMaxPositionValueRatio': '核心风控 · 山寨币仓位上限',
  'riskControl.maxMarginUsage': '核心风控 · 保证金占用上限',
  'riskControl.minPositionSize': '核心风控 · 最小仓位规模',
  'riskControl.minRiskRewardRatio': '核心风控 · 最小盈亏比',
  'riskControl.minConfidence': '核心风控 · 最小置信度',
  'riskControl.riskPerTradePercent': '核心风控 · 单笔风险预算',
  'riskControl.fallbackStopLossPercent': '核心风控 · 兜底止损',
  'riskControl.fallbackTakeProfitPercent': '核心风控 · 兜底止盈',
  'drawdownGuard.activationPercent': '保护与限流 · 回撤触发阈值',
  'drawdownGuard.givebackRatio': '保护与限流 · 回吐比例',
  'throttle.minHoldMinutes': '保护与限流 · 最短持仓时间',
  'throttle.reentryCooldownMinutes': '保护与限流 · 再次开仓冷却',
  'throttle.maxEntriesPerCycle': '保护与限流 · 每周期最大开仓数',
  'throttle.maxEntriesPerHour': '保护与限流 · 每小时最大开仓数',
  'circuitBreaker.maxDailyLossPercent': '保护与限流 · 单日最大亏损',
  'circuitBreaker.maxTotalDrawdownPercent': '保护与限流 · 最大总回撤',
  'circuitBreaker.safeModeAfterFailures': '保护与限流 · 连续失败进入安全模式次数',
  'circuitBreaker.safeModeProbeCycles': '保护与限流 · 安全模式探测间隔',
  'promptSections.roleDefinition': '提示词 · 角色定义',
  'promptSections.tradingFrequency': '提示词 · 交易频率',
  'promptSections.entryStandards': '提示词 · 入场标准',
  'promptSections.decisionProcess': '提示词 · 决策流程',
  customPrompt: '提示词 · 自定义提示词',
};

/** 将 schema 路径转为可读的中文分区与字段名。 */
export function fieldLabelForPath(path: string): string {
  const normalized = path.replace(/\.\d+$/, '');
  return FIELD_LABELS[normalized] ?? FIELD_LABELS[path] ?? (path || '策略配置');
}

function formatZodIssue(issue: {
  code: string;
  message: string;
  origin?: string;
  minimum?: number | bigint;
  maximum?: number | bigint;
  inclusive?: boolean;
  expected?: string;
  format?: string;
}): string {
  const msg = issue.message;
  // 若已经是中文自定义文案（如 schema refine 消息），直接返回。
  if (/[\u4e00-\u9fa5]/.test(msg)) return msg;

  const isIntCheck = /int/i.test(issue.format ?? '') || /expected int/i.test(msg);
  if (isIntCheck) return '请输入整数。';

  if (issue.code === 'too_small' && issue.minimum !== undefined) {
    const min = String(issue.minimum);
    if (issue.origin === 'string') {
      return min === '1' ? '该项不能为空。' : `至少需要 ${min} 个字符。`;
    }
    if (issue.origin === 'array') {
      return `至少需要选择或填写 ${min} 项。`;
    }
    return issue.inclusive === false ? `数值必须大于 ${min}。` : `数值不能小于 ${min}。`;
  }

  if (issue.code === 'too_big' && issue.maximum !== undefined) {
    const max = String(issue.maximum);
    if (issue.origin === 'string') return `最多允许 ${max} 个字符。`;
    if (issue.origin === 'array') return `最多允许 ${max} 项。`;
    return issue.inclusive === false ? `数值必须小于 ${max}。` : `数值不能大于 ${max}。`;
  }

  if (issue.code === 'invalid_type') {
    if (issue.expected === 'number') return '请输入有效数字。';
    if (issue.expected === 'string') return '请输入文本内容。';
    if (issue.expected === 'boolean') return '请选择开启或关闭。';
    return '输入格式不正确，请重新填写。';
  }

  if (issue.code === 'invalid_value' || issue.code === 'invalid_enum_value') {
    return '请选择有效的选项。';
  }

  // 兜底翻译常见英文 Zod v4 文案片段
  const minMatch = /expected (?:number|int) to be (>?=)\s*([0-9.+-]+)/i.exec(msg);
  if (minMatch) {
    return minMatch[1] === '>' ? `数值必须大于 ${minMatch[2]}。` : `数值不能小于 ${minMatch[2]}。`;
  }
  const maxMatch = /expected (?:number|int) to be (<?=)\s*([0-9.+-]+)/i.exec(msg);
  if (maxMatch) {
    return maxMatch[1] === '<' ? `数值必须小于 ${maxMatch[2]}。` : `数值不能大于 ${maxMatch[2]}。`;
  }
  const strMinMatch = /expected string to have >=(\d+) characters/i.exec(msg);
  if (strMinMatch) {
    return strMinMatch[1] === '1' ? '该项不能为空。' : `至少需要 ${strMinMatch[1]} 个字符。`;
  }
  const strMaxMatch = /expected string to have <=(\d+) characters/i.exec(msg);
  if (strMaxMatch) return `最多允许 ${strMaxMatch[1]} 个字符。`;
  const arrMinMatch = /expected array to have >=(\d+) items/i.exec(msg);
  if (arrMinMatch) return `至少需要 ${arrMinMatch[1]} 项。`;

  return '字段取值超出有效范围，请检查后重试。';
}

/**
 * Validate a draft against the shared schema before it is sent to the server.
 * Errors are flattened to dotted paths so each field can render its own message.
 */
export function validateStrategy(draft: unknown): ValidationResult {
  const parsed = StrategyConfigSchema.safeParse(draft);
  if (parsed.success) return { ok: true, config: parsed.data, errors: {} };

  const errors: Record<string, string> = {};
  for (const issue of parsed.error.issues) {
    const rawPath = issue.path.join('.');
    const itemMatch = /^(.*)\.(\d+)$/.exec(rawPath);
    const fieldPath = itemMatch ? itemMatch[1]! : rawPath;
    const baseText = formatZodIssue(issue as Parameters<typeof formatZodIssue>[0]);
    const text = itemMatch ? `第 ${Number(itemMatch[2]) + 1} 项：${baseText}` : baseText;
    if (!(fieldPath in errors)) errors[fieldPath] = text;
  }
  return { ok: false, config: null, errors };
}

/** Deep clone that keeps the draft independent from the loaded record. */
export function cloneConfig(config: StrategyConfig): StrategyConfig {
  return JSON.parse(JSON.stringify(config)) as StrategyConfig;
}
