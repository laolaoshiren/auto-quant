/**
 * AutoQuant V4 组合状态持久化（`packages/server/src/v4/stateStore.ts`）
 *
 * 复用现有 SQLite `settings` 表（零 schema 破坏性迁移），按 `traderId` 隔离持久化：
 *   - 引擎 A（72h 资金费套利）的迟滞持仓名单（`heldCarryLongs` / `heldCarryShorts`）与上次重算时刻；
 *   - 引擎 B（24h 宏观趋势）的缓存权重与上次重算时刻；
 *   - 最近一次双引擎诊断摘要（供前端与审计日志直接读取）。
 */

import type { ManagedRiskProfileId } from '@aq/shared';
import { settings } from '../store/repositories.js';

const KEY_PREFIX = 'v4_portfolio_state:';

export interface PersistedV4PortfolioState {
  version: 1;
  lastTrendRebalanceMs: number;
  lastCarryRebalanceMs: number;
  lastAppliedProfile: ManagedRiskProfileId | null;
  heldCarryLongs: string[];
  heldCarryShorts: string[];
  cachedTrendWeights: Record<string, number>;
  cachedCarryWeights: Record<string, number>;
  lastUpdatedAt: string;
}

export function emptyV4PortfolioState(): PersistedV4PortfolioState {
  return {
    version: 1,
    lastTrendRebalanceMs: 0,
    lastCarryRebalanceMs: 0,
    lastAppliedProfile: null,
    heldCarryLongs: [],
    heldCarryShorts: [],
    cachedTrendWeights: {},
    cachedCarryWeights: {},
    lastUpdatedAt: '',
  };
}

function toStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === 'string' && x.trim().length > 0);
}

function toWeightRecord(raw: unknown): Record<string, number> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) > 1e-8) {
      out[k] = v;
    }
  }
  return out;
}

export function readV4PortfolioState(traderId: number): PersistedV4PortfolioState {
  const raw = settings.get(`${KEY_PREFIX}${traderId}`);
  if (!raw) return emptyV4PortfolioState();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      version: 1,
      lastTrendRebalanceMs:
        typeof parsed.lastTrendRebalanceMs === 'number' && Number.isFinite(parsed.lastTrendRebalanceMs)
          ? parsed.lastTrendRebalanceMs
          : 0,
      lastCarryRebalanceMs:
        typeof parsed.lastCarryRebalanceMs === 'number' && Number.isFinite(parsed.lastCarryRebalanceMs)
          ? parsed.lastCarryRebalanceMs
          : 0,
      lastAppliedProfile:
        parsed.lastAppliedProfile === 'conservative' ||
        parsed.lastAppliedProfile === 'balanced' ||
        parsed.lastAppliedProfile === 'aggressive'
          ? parsed.lastAppliedProfile
          : null,
      heldCarryLongs: toStringArray(parsed.heldCarryLongs),
      heldCarryShorts: toStringArray(parsed.heldCarryShorts),
      cachedTrendWeights: toWeightRecord(parsed.cachedTrendWeights),
      cachedCarryWeights: toWeightRecord(parsed.cachedCarryWeights),
      lastUpdatedAt: typeof parsed.lastUpdatedAt === 'string' ? parsed.lastUpdatedAt : '',
    };
  } catch {
    return emptyV4PortfolioState();
  }
}

export function writeV4PortfolioState(traderId: number, state: PersistedV4PortfolioState): void {
  settings.set(`${KEY_PREFIX}${traderId}`, JSON.stringify(state));
}

export function clearV4PortfolioState(traderId: number): void {
  settings.set(`${KEY_PREFIX}${traderId}`, '');
}

export function recordToWeightMap(record: Readonly<Record<string, number>>): Map<string, number> {
  const m = new Map<string, number>();
  for (const [k, v] of Object.entries(record)) {
    if (Number.isFinite(v) && Math.abs(v) > 1e-8) m.set(k, v);
  }
  return m;
}

export function weightMapToRecord(map: ReadonlyMap<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [k, v] of map.entries()) {
    if (Number.isFinite(v) && Math.abs(v) > 1e-8) out[k] = v;
  }
  return out;
}
