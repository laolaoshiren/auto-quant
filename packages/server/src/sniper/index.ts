export {
  SNIPER_EXCLUDED_SYMBOLS,
  buildSniperBtcContext,
  clearSniperRadarCacheForTest,
  evaluateSniperStage1,
  evaluateSniperStage2,
  radarThresholdsFromProfile,
  scanSniperRadarShared,
  sniperAtrPct,
  sniperBias,
  sniperEfficiency,
  sniperEma,
  sniperRsi,
  type SniperBias,
  type SniperBtcContext,
  type SniperRadarHit,
  type SniperRadarScanResult,
  type SniperRadarThresholds,
  type SniperStage1Hit,
} from './radar.js';

export {
  SNIPER_MAX_SPREAD_BPS,
  SNIPER_MIN_TOP20_DEPTH_USD,
  countOpposing1hRejectionWicks,
  evaluateSniperMicrostructure,
  evaluateSniperMicrostructurePure,
  type SniperMicrostructureCheck,
  type SniperMicrostructureVerdict,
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
  clearSniperState,
  computeSniperPositionActiveHeatUsd,
  createEmptySniperState,
  readSniperState,
  reconcileSniperCooldownFromTrades,
  writeSniperState,
  type PersistedSniperBtcSnapshot,
  type PersistedSniperPositionPlan,
  type PersistedSniperState,
  type PersistedSniperStats,
} from './stateStore.js';

export { evaluateSniperAiGate, type SniperAiGateResult } from './aiGate.js';
