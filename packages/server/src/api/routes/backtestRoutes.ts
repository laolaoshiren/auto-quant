import { z } from 'zod';
import { getWfoPresetCatalog } from '../../backtest/wfoService.js';
import { AppError, type RouteContext } from './context.js';

const WfoVariantParamsSchema = z
  .object({
    riskPerTradePercent: z.number().min(0.5).max(8).optional(),
    maxPositions: z.number().int().min(1).max(6).optional(),
    minScoreThreshold: z.number().int().min(55).max(90).optional(),
    stopLossAtrMultiple: z.number().min(1.25).max(4.0).optional(),
    takeProfitRMultiple: z.number().min(2.0).max(8.0).optional(),
    breakevenTriggerR: z.number().min(0.8).max(3.0).optional(),
    trailingStartR: z.number().min(1.2).max(4.5).optional(),
    timeStopHours: z.number().int().min(0).max(72).optional(),
    enableDynamicDrawdownThrottle: z.boolean().optional(),
    btcMacroRegimeMode: z.enum(['block_counter', 'half_risk', 'off']).optional(),
  })
  .strict();

const WfoBacktestRequestSchema = z.object({
  compareMode: z.enum(['baseline_vs_variant', 'three_profiles']).default('baseline_vs_variant'),
  baseProfile: z.enum(['conservative', 'balanced', 'aggressive']).default('aggressive'),
  universePreset: z.enum(['core_majors', 'set_a_12', 'set_b_12', 'custom']).default('core_majors'),
  customSymbols: z.array(z.string().min(3).max(24)).max(16).optional(),
  days: z.number().int().min(14).max(90).default(30),
  folds: z.number().int().min(2).max(5).default(3),
  initialEquity: z.number().min(50).max(1_000_000).default(100),
  variant: WfoVariantParamsSchema.optional(),
});

export function registerBacktestRoutes(ctx: RouteContext): void {
  const { app, authed, wfoBacktest } = ctx;

  app.get('/api/backtest/presets', authed, async () => {
    return getWfoPresetCatalog();
  });

  app.get('/api/backtest/jobs', authed, async () => {
    return {
      running: wfoBacktest.isRunning(),
      jobs: wfoBacktest.listJobs(),
    };
  });

  app.get('/api/backtest/jobs/:id', authed, async (request, reply) => {
    const rawId = (request.params as { id?: string }).id ?? '';
    if (!/^wfo_[a-zA-Z0-9_-]{4,32}$/.test(rawId)) {
      return reply.code(400).send({ error: '无效的回测任务 ID。' });
    }
    const job = wfoBacktest.getJob(rawId);
    if (!job) {
      return reply.code(404).send({ error: '找不到该回测任务（服务重启后内存任务会被清空）。' });
    }
    return job;
  });

  app.post('/api/backtest/wfo', authed, async (request, reply) => {
    const parsed = WfoBacktestRequestSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      throw new AppError(`回测参数不合法：${first?.path.join('.') || 'body'} ${first?.message ?? ''}`.trim(), 400);
    }
    const d = parsed.data;
    const reqPayload = {
      compareMode: d.compareMode,
      baseProfile: d.baseProfile,
      universePreset: d.universePreset,
      days: d.days,
      folds: d.folds,
      initialEquity: d.initialEquity,
      ...(d.customSymbols ? { customSymbols: d.customSymbols } : {}),
      ...(d.variant
        ? {
            variant: Object.fromEntries(
              Object.entries(d.variant).filter(([, v]) => v !== undefined),
            ),
          }
        : {}),
    };
    try {
      const snapshot = wfoBacktest.startJob(reqPayload);
      return reply.code(202).send(snapshot);
    } catch (error) {
      const err = error as Error & { statusCode?: number };
      if (err.statusCode === 409) {
        return reply.code(409).send({ error: err.message });
      }
      throw new AppError(err.message || '启动回测失败', 400);
    }
  });
}
