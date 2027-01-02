export {
  SNIPER_EXCLUDED_SYMBOLS,
  buildSniperBtcContext,
  clearSniperRadarCacheForTest,
  computeSniperMarketRegime,
  evaluateSniperStage1,
  evaluateSniperStage2,
  radarThresholdsFromProfile,
  scanSniperRadarShared,
  sniperAtrPct,
  sniperBias,
  sniperBodyToRangeRatio,
  sniperEfficiency,
  sniperEma,
  sniperFullRangeEfficiency,
  sniperRsi,
  type SniperBias,
  type SniperBtcContext,
  type SniperMarketRegimeSnapshot,
  type SniperRadarFeatureOptions,
  type SniperRadarHit,
  type SniperRadarScanResult,
  type SniperRadarThresholds,
  type SniperStage1Hit,
} from './radar.js';

export {
  SNIPER_MAX_SPREAD_BPS,
  SNIPER_MIN_TOP20_DEPTH_USD,
  SNIPER_STALE_SL_TIGHTEN_R,
  SNIPER_STALE_TIME_STOP_HOURS,
  SNIPER_STALE_TIME_STOP_MIN_MFE_R,
  analyzeSniperOrderbookMicrostructure,
  computeAlignedReturnCorrelation,
  computeHigherTfPivotHeadroomR,
  computeTakerBuyShareFromKlines,
  countOpposing1hRejectionWicks,
  evaluateSniperMicrostructure,
  evaluateSniperMicrostructurePure,
  evaluateSniperStalePositionDecay,
  maxOpposing1hWickRatio,
  type SniperMicrostructureCheck,
  type SniperMicrostructureGateOptions,
  type SniperMicrostructureVerdict,
  type SniperOrderbookMicrostructureAnalysis,
  type SniperStaleDecayInput,
  type SniperStaleDecayVerdict,
} from './microstructure.js';

export {
  auditSniperTicket,
  computeSniperStructuralLevels,
  conservativeMmrFor,
  isolatedLiqDistance,
  roundToStep,
  type SniperAuditInput,
  type SniperAuditResult,
  type SniperSymbolSpec,
  type SniperStructuralLevels,
} from './auditor.js';

export {
  buildSniperCommanderBriefing,
  fetchSniperBtcFullTape,
  type SniperBriefingPacket,
  type SniperBtcFullTape,
  type SniperOrderbookWall,
} from './briefing.js';

export {
  appendSniperJournal,
  clearSniperState,
  computeSniperPositionActiveHeatUsd,
  createEmptySniperState,
  readSniperState,
  reconcileSniperCooldownFromTrades,
  writeSniperState,
  type PersistedSniperBtcSnapshot,
  type PersistedSniperJournalEntry,
  type PersistedSniperPendingEvent,
  type PersistedSniperPendingPlan,
  type PersistedSniperPositionPlan,
  type PersistedSniperState,
  type PersistedSniperStats,
  type PersistedSniperWatchNote,
} from './stateStore.js';

export {
  SNIPER_CONTEXT_MAX_CHARS,
  SNIPER_CONTEXT_MAX_MESSAGES,
  appendAndCompactSniperContext,
  buildSniperConversationPrefix,
  buildSniperDynamicLessonsDelta,
  clearSniperContext,
  createEmptySniperContext,
  measureSniperContextChars,
  normalizeAlternatingTurns,
  readSniperContext,
  stripSyntheticToolTraceHeader,
  writeSniperContext,
  type PersistedSniperContext,
} from './contextStore.js';

export {
  appendSniperJournalFile,
  archiveCompactedSniperTurns,
  readSniperJournalFileTail,
  removeSniperTraderWorkspace,
  resolveSniperTraderDir,
  syncSniperContextSummaryFile,
  syncSniperLessonsFile,
  syncSniperStateFile,
} from './workspaceFiles.js';

export {
  SOLO_COMMANDER_V2_AGENT_SYSTEM_PROMPT,
  runSniperCommanderAgent,
  type SniperAgentToolTraceItem,
  type SniperCommanderAgentInput,
  type SniperCommanderAgentResult,
  type SniperWakeTriggerKind,
} from './commanderAgent.js';

/**
 * @deprecated 旧版单轮 JSON 终审与简报构建器（生产主链路已完全升级至 `commanderAgent.ts` 多工具引擎；
 * 仅保留供历史回归单测向后兼容，切勿在新功能中调用）。
 */
export {
  evaluateSniperAiGate,
  evaluateSniperCommander,
  type SniperAiGateResult,
  type SniperCommanderAction,
  type SniperCommanderDecision,
} from './aiGate.js';
