/**
 * **把机器码工具名翻成中文语义**（用户 2026-11-10：「页面上不要出现类似英文，
 * 默认都要显示正常语义中文」）。
 *
 * 背景：决策流里会显示「模型主动取数：screen_symbols → 20 个」——`screen_symbols`
 * 是模型的工具名（机器契约），但对看页面的人是噪音。
 *
 * ## 为什么前端还要做一次映射
 *
 * 服务端从 2026-11-10 起新写的摘要已经是中文（`decisionTools.ts` 的 `summary`），
 * 但**历史决策记录**里存的仍是旧英文摘要（已经落库，不可能为了显示去改库）。
 * 所以渲染时再做一层替换，新老记录都能显示中文。
 */
const TOOL_ZH: Record<string, string> = {
  screen_symbols: '筛选标的',
  get_klines: '读取K线',
  list_candidates: '读取候选池',
  set_params: '修改参数',
  request_deep_analysis: '请求深挖分析',
  get_performance: '读取绩效',
  get_equity_curve: '读取权益曲线',
  get_experiments: '读取历史实验',
  get_lessons: '读取经验教训',
  get_recent_decisions: '读取最近决策',
  get_market_overview: '读取行情概览',
  get_skipped_outcomes: '读取跳过结果',
  get_current_params: '读取当前参数',
  set_cycle_interval: '修改周期',
  finish: '结束',
  /* AI 原生（ai_native）15 工具 */
  scan_market: '全市场筛币',
  inspect_symbol: '深挖标的指标',
  get_orderbook_depth: '盘口深度与滑点',
  get_derivatives_flow: '衍生品资金流',
  get_sector_breadth: '板块轮动宽度',
  calc_trade_plan: '下单计划计算',
  simulate_portfolio: '组合压测',
  get_intel_brief: '读取情报简报',
  query_track_record: '查询历史战绩',
  update_notes: '更新观察笔记',
  update_thesis: '更新持仓论点',
  update_playbook: '修订策略手册',
  schedule_next_check: '预约下次复查',
  finalize: '提交最终决策',
};

/** 单个工具名 → 中文短标签（未知工具原样返回）。 */
export function toolLabelOf(toolName: string): string {
  return TOOL_ZH[toolName] ?? toolName;
}

const TOOL_PATTERN = new RegExp(`\\b(${Object.keys(TOOL_ZH).join('|')})\\b`, 'g');

/** 把一段文本里出现的工具名替换成中文（没有工具名时原样返回）。 */
export function humanizeToolNames(text: string): string {
  return text.replace(TOOL_PATTERN, (name) => TOOL_ZH[name] ?? name);
}
