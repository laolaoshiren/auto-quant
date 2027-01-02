/**
 * 动量狙击（`momentum_sniper` · v2.0）持久化项目目录文件仓储（`packages/server/src/sniper/workspaceFiles.ts`）
 *
 * 1:1 复刻原版 Antigravity Solo Commander 将交易记忆落盘到项目目录（`journal.md` / `AGENTS.md` / `trades.json`）的持久运行范式：
 *   每个机器人独占 `<DATA_DIR>/sniper/trader-<id>/` 目录（删机自动清理），维护 5 个原子落盘文件：
 *     1. `journal.md`            — 全量追加式中文交易台账日记（不受 SQLite 40 条窗口限制；超 2MB 自动轮转 `journal.prev.md`）
 *     2. `lessons.md`            — AI 指挥官自进化操作守则与垃圾币排雷黑名单（类似 `AGENTS.md` Periodic Self-Sync，跨压缩/重启永不丢）
 *     3. `context-summary.md`    — 最新一版滚动压缩 `<CONTEXT_SUMMARY>`（原子覆盖，随时可读审计）
 *     4. `context-archive.jsonl` — 每次压缩被折叠的原始轮次无损归档（超 5MB 自动轮转 `.prev.jsonl`，7×24 绝不撑爆磁盘）
 *     5. `state.json`            — 实时持仓计划 / 限价单 / 热力冷却 / 统计快照（原子覆盖，进程崩溃零损坏）
 *
 * 安全与稳定性底线：
 *   - 所有写操作全部使用「同目录临时文件 + `renameSync`」原子替换或受控追加，且包裹 `try/catch` 绝不抛穿主交易热路径；
 *   - 单测可通过环境变量 `AQ_SNIPER_DIR` 重定向到临时目录，零污染生产与仓库目录。
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { ChatMessage } from '../llm/types.js';
import { env } from '../env.js';

const JOURNAL_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const ARCHIVE_MAX_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * 按绝对文件路径记录最近一次落盘的内容签名，内容未变时跳过同步 `writeFileSync + renameSync`：
 * 路径包含 `AQ_SNIPER_DIR` 与 `trader-<id>`，天然隔离不同机器人及测试临时目录。
 */
const lastWrittenSigByPath = new Map<string, string>();

/** 单测辅助：清空内存落盘签名缓存。 */
export function clearSniperWorkspaceMemoForTest(): void {
  lastWrittenSigByPath.clear();
}

function fmtUtc8Full(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  const d = new Date(safe + 8 * 3_600_000);
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC+8`;
}

/** 解析单台动量狙击机器人的持久化目录路径。 */
export function resolveSniperTraderDir(traderId: number): string {
  const rootOverride = process.env.AQ_SNIPER_DIR?.trim();
  const baseDir = rootOverride && rootOverride.length > 0 ? rootOverride : path.join(env.dataDir, 'sniper');
  return path.join(baseDir, `trader-${Math.trunc(traderId)}`);
}

function ensureTraderDir(traderId: number): string {
  const dir = resolveSniperTraderDir(traderId);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function writeFileAtomic(filePath: string, content: string): void {
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, content, 'utf8');
  renameSync(tmpPath, filePath);
}

function rotateIfOversized(filePath: string, maxBytes: number): void {
  if (!existsSync(filePath)) return;
  const st = statSync(filePath);
  if (st.size < maxBytes) return;
  const ext = path.extname(filePath);
  const base = filePath.slice(0, filePath.length - ext.length);
  const prevPath = `${base}.prev${ext}`;
  try {
    if (existsSync(prevPath)) rmSync(prevPath, { force: true });
    renameSync(filePath, prevPath);
  } catch {
    /* 轮转失败忽略，不影响后续追加 */
  }
}

/** 向 `journal.md` 追加一条永久 Markdown 交易记录（跨 7×24 完整留存，超 2MB 自动轮转）。 */
export function appendSniperJournalFile(
  traderId: number,
  entry: { atMs: number; kind: string; symbol: string | null; summary: string },
): void {
  try {
    const dir = ensureTraderDir(traderId);
    const filePath = path.join(dir, 'journal.md');
    rotateIfOversized(filePath, JOURNAL_MAX_BYTES);
    if (!existsSync(filePath)) {
      writeFileSync(
        filePath,
        `# Solo Commander V2 持久化交易日记（Trader #${traderId}）\n\n| 时间 (UTC+8) | 类型 | 标的 | 摘要 |\n| :--- | :--- | :--- | :--- |\n`,
        'utf8',
      );
    }
    const cleanSummary = entry.summary.replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim().slice(0, 640);
    const line = `| ${fmtUtc8Full(entry.atMs)} | ${entry.kind.toUpperCase()} | ${entry.symbol ?? '—'} | ${cleanSummary} |\n`;
    appendFileSync(filePath, line, 'utf8');
  } catch {
    /* 磁盘镜像写入失败绝不阻断交易主链路 */
  }
}

/** 读取 `journal.md` 最近 N 条记录（供 AI 突破 SQLite 40 条窗口查阅更早历史）。 */
export function readSniperJournalFileTail(traderId: number, maxLines = 25): string[] {
  try {
    const filePath = path.join(resolveSniperTraderDir(traderId), 'journal.md');
    if (!existsSync(filePath)) return [];
    const content = readFileSync(filePath, 'utf8');
    const dataLines = content
      .split(/\r?\n/)
      .filter((line) => line.startsWith('| 20'));
    return dataLines.slice(-Math.max(1, Math.min(60, maxLines)));
  } catch {
    return [];
  }
}

/** 原子同步 `lessons.md`（AI 自进化守则 + 垃圾币永久排雷名单，复刻原版 Periodic Self-Sync）。 */
export function syncSniperLessonsFile(
  traderId: number,
  input: { lessons: readonly string[]; excludedSymbols: readonly string[]; updatedAtMs: number },
): void {
  try {
    const dir = resolveSniperTraderDir(traderId);
    const filePath = path.join(dir, 'lessons.md');
    const sig = JSON.stringify([input.excludedSymbols, input.lessons]);
    if (lastWrittenSigByPath.get(filePath) === sig) return;
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const lines: string[] = [
      `# Solo Commander V2 自进化守则与排雷名单（Trader #${traderId}）`,
      '',
      `> 更新时间：${fmtUtc8Full(input.updatedAtMs)}`,
      '',
      '## 1. AI 自主排雷黑名单（0-Token 雷达自动跳过）',
      input.excludedSymbols.length > 0
        ? `- ${input.excludedSymbols.join(', ')}`
        : '- （除默认 RIVERUSDT / VVVUSDT / INITUSDT / BTWUSDT 外暂无新增）',
      '',
      '## 2. 已验证实盘经验与操作守则（跨压缩永久生效）',
      ...(input.lessons.length > 0
        ? input.lessons.map((rule, idx) => `${idx + 1}. ${rule}`)
        : ['- （暂未沉淀新守则，随实盘复盘由 AI 自主沉淀）']),
      '',
    ];
    writeFileAtomic(filePath, lines.join('\n'));
    lastWrittenSigByPath.set(filePath, sig);
  } catch {
    /* 容错 */
  }
}

/** 原子同步最新压缩摘要 `context-summary.md`。 */
export function syncSniperContextSummaryFile(
  traderId: number,
  input: {
    compactedSummary: string;
    compactedTurnCount: number;
    totalWakeups: number;
    activeMessageCount: number;
    updatedAtMs: number;
  },
): void {
  try {
    const dir = resolveSniperTraderDir(traderId);
    const filePath = path.join(dir, 'context-summary.md');
    const sig = JSON.stringify([
      input.compactedSummary,
      input.compactedTurnCount,
      input.totalWakeups,
      input.activeMessageCount,
    ]);
    if (lastWrittenSigByPath.get(filePath) === sig) return;
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    const body = [
      `# Solo Commander V2 连续上下文压缩快照（Trader #${traderId}）`,
      '',
      `- 更新时间：${fmtUtc8Full(input.updatedAtMs)}`,
      `- 累计唤醒：${input.totalWakeups} 次 · 已滚动压缩：${input.compactedTurnCount} 轮 · 当前活跃原话：${input.activeMessageCount} 条`,
      '',
      '---',
      '',
      input.compactedSummary.trim() || '（尚未触发滚动压缩，当前全部对话原话仍在活跃窗口内）',
      '',
    ].join('\n');
    writeFileAtomic(filePath, body);
    lastWrittenSigByPath.set(filePath, sig);
  } catch {
    /* 容错 */
  }
}

/** 在滚动压缩前，将即将被折叠的旧对话无损归档至 `context-archive.jsonl`（超 5MB 自动轮转）。 */
export function archiveCompactedSniperTurns(
  traderId: number,
  dropped: readonly ChatMessage[],
  compactedAtMs: number,
): void {
  if (dropped.length === 0) return;
  try {
    const dir = ensureTraderDir(traderId);
    const filePath = path.join(dir, 'context-archive.jsonl');
    rotateIfOversized(filePath, ARCHIVE_MAX_BYTES);
    const record = JSON.stringify({
      archivedAt: fmtUtc8Full(compactedAtMs),
      archivedAtMs: compactedAtMs,
      count: dropped.length,
      messages: dropped.map((m) => ({ role: m.role, content: m.content })),
    });
    appendFileSync(filePath, `${record}\n`, 'utf8');
  } catch {
    /* 容错 */
  }
}

/** 原子同步 `state.json`（完整状态快照，便于离线检查与崩溃审计）。 */
export function syncSniperStateFile(traderId: number, state: unknown): void {
  try {
    const dir = resolveSniperTraderDir(traderId);
    const filePath = path.join(dir, 'state.json');
    const body = JSON.stringify(state, null, 2);
    if (lastWrittenSigByPath.get(filePath) === body) return;
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    writeFileAtomic(filePath, body);
    lastWrittenSigByPath.set(filePath, body);
  } catch {
    /* 容错 */
  }
}

/** 删除机器人时连带清理磁盘持久化目录，杜绝残留垃圾文件。 */
export function removeSniperTraderWorkspace(traderId: number): void {
  try {
    const dir = resolveSniperTraderDir(traderId);
    const prefix = `${dir}${path.sep}`;
    for (const key of lastWrittenSigByPath.keys()) {
      if (key.startsWith(prefix)) lastWrittenSigByPath.delete(key);
    }
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  } catch {
    /* 忽略清理异常 */
  }
}
