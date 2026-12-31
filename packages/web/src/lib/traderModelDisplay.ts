import {
  MOMENTUM_SNIPER_BRAND_NAME,
  MOMENTUM_SNIPER_ENGINE_VERSION,
  PORTFOLIO_QUANT_BRAND_NAME,
  PORTFOLIO_QUANT_ENGINE_VERSION,
  isAiNative,
  type TraderMode,
} from '@aq/shared';

export interface TraderModelRef {
  mode: TraderMode;
  aiModelId: number | null | undefined;
  aiNativeUsePresetModel?: boolean;
  aiManagedUsePresetModel?: boolean;
  portfolioAiAssistEnabled?: boolean;
  sniperAiConfirmEnabled?: boolean;
}

export interface AiModelSummaryRef {
  id: number;
  label: string;
  model: string;
  provider: string;
  providerName?: string;
}

export interface TraderModelDisplay {
  kind: 'none' | 'preset' | 'custom' | 'loading' | 'missing';
  /** 主展示名（如 `deepseek-v4.1-flash`、`minimax-m4`、`0 Token`）。 */
  name: string;
  /** 次级来源/提示（如 `Magpie 网关`、`OpenAI 主号 · 默认`、`纯量化引擎`）。 */
  sub: string;
  /** 悬停完整说明（含完整 `厂商 · model` 标识）。 */
  title: string;
  /** 用于列表搜索框匹配的小写拼接文本。 */
  searchText: string;
}

function splitModelId(raw: string): { channel: string; leaf: string } {
  const trimmed = raw.trim();
  const slashIdx = trimmed.lastIndexOf('/');
  if (slashIdx <= 0 || slashIdx >= trimmed.length - 1) {
    return { channel: '', leaf: trimmed };
  }
  return {
    channel: trimmed.slice(0, slashIdx),
    leaf: trimmed.slice(slashIdx + 1),
  };
}

function formatDefaultDisplay(
  models: ReadonlyArray<AiModelSummaryRef> | null | undefined,
  defaultAiModelId: number | null | undefined,
  fallbackReason?: string,
): TraderModelDisplay {
  const defModel =
    typeof defaultAiModelId === 'number' && Number.isFinite(defaultAiModelId) && models
      ? models.find((m) => m.id === defaultAiModelId)
      : undefined;
  if (defModel) {
    const parts = splitModelId(defModel.model);
    const via = defModel.providerName?.trim() || parts.channel || defModel.label.trim() || defModel.provider;
    const sub = via ? `${via} · 默认` : '全局默认';
    const title = `全局默认模型：${via ? `${via} · ` : ''}${defModel.model}${fallbackReason ?? '（可在配置中切换其他厂商模型）'}`;
    return {
      kind: 'preset',
      name: parts.leaf || defModel.label || defModel.provider,
      sub,
      title,
      searchText: `${defModel.model} ${parts.leaf} ${parts.channel} ${via} 全局默认 默认`.toLowerCase(),
    };
  }
  if (models == null) {
    return {
      kind: 'loading',
      name: '—',
      sub: '',
      title: '正在加载默认模型信息…',
      searchText: '',
    };
  }
  return {
    kind: 'preset',
    name: '未设默认模型',
    sub: '请先星标默认',
    title: `尚未设置全局默认模型${fallbackReason ?? '（请前往「AI 模型」中星标任意模型作为全局默认）'}`,
    searchText: '未设默认 未设默认模型 默认模型 全局默认',
  };
}

/**
 * 解析机器人列表页展示的模型名称与厂商提示，与详情页 `TraderPage` 保持同一口径：
 * - `quant`：纯量化零 LLM（`0 Token` / `纯量化引擎`）；
 * - `ai_managed` / `ai_native` 跟随默认：优先展示已星标的全局默认 ⭐ 模型及厂商名；
 * - 其余显式绑定模型：展示短模型名 + 自定义厂商名（悬停显示完整 `厂商 · model`）。
 */
export function resolveTraderModelDisplay(
  trader: TraderModelRef,
  models: ReadonlyArray<AiModelSummaryRef> | null | undefined,
  defaultAiModelId?: number | null,
): TraderModelDisplay {
  if (trader.mode === 'momentum_sniper') {
    if (trader.sniperAiConfirmEnabled === true) {
      if (models == null) {
        return {
          kind: 'loading',
          name: '—',
          sub: `${MOMENTUM_SNIPER_BRAND_NAME} · AI 指挥官`,
          title: `正在加载${MOMENTUM_SNIPER_BRAND_NAME} AI 指挥官操盘模型信息…`,
          searchText: `动量狙击 ${MOMENTUM_SNIPER_ENGINE_VERSION} momentum_sniper ai指挥官`,
        };
      }
      const matched =
        typeof trader.aiModelId === 'number' && Number.isFinite(trader.aiModelId)
          ? models.find((m) => m.id === trader.aiModelId)
          : undefined;
      if (matched) {
        const parts = splitModelId(matched.model);
        const via = matched.providerName?.trim() || parts.channel || matched.provider;
        return {
          kind: 'custom',
          name: parts.leaf || matched.label || matched.provider,
          sub: `${MOMENTUM_SNIPER_BRAND_NAME} · AI 指挥官${via ? ` · ${via}` : ''}`,
          title: `${MOMENTUM_SNIPER_BRAND_NAME}（${MOMENTUM_SNIPER_ENGINE_VERSION}）AI 指挥官操盘：${via ? `${via} · ` : ''}${matched.model}（平时 0-Token 扫雷达，命中 A+ 后看 1D–1m 全周期 K 线与盘口墙决策）`,
          searchText: `动量狙击 ${MOMENTUM_SNIPER_ENGINE_VERSION} ai指挥官 ${matched.model} ${parts.leaf} ${via}`.toLowerCase(),
        };
      }
      const def = formatDefaultDisplay(models, defaultAiModelId, `（${MOMENTUM_SNIPER_BRAND_NAME} AI 指挥官）`);
      return {
        ...def,
        sub: `${MOMENTUM_SNIPER_BRAND_NAME} · AI 指挥官 · ${def.sub}`,
        searchText: `动量狙击 ${MOMENTUM_SNIPER_ENGINE_VERSION} ai指挥官 ${def.searchText}`,
      };
    }
    return {
      kind: 'none',
      name: '0 Token',
      sub: `${MOMENTUM_SNIPER_BRAND_NAME} · ${MOMENTUM_SNIPER_ENGINE_VERSION}`,
      title: `${MOMENTUM_SNIPER_BRAND_NAME}（${MOMENTUM_SNIPER_ENGINE_VERSION} 纯算法对照：Top-60 三周期 A+ 雷达 + 6 点微观盘口过滤 + TP1 落袋转 BE+ / Shelf2 锁 TP1）零 LLM、零 Token 消耗`,
      searchText: `0 token 动量狙击 ${MOMENTUM_SNIPER_ENGINE_VERSION} sniper momentum_sniper 三周期 狙击 纯算法`,
    };
  }

  if (trader.mode === 'portfolio_quant') {
    if (trader.portfolioAiAssistEnabled === true) {
      if (models == null) {
        return {
          kind: 'loading',
          name: '—',
          sub: `${PORTFOLIO_QUANT_BRAND_NAME} · AI 协同`,
          title: `正在加载${PORTFOLIO_QUANT_BRAND_NAME} AI 投委协同模型信息…`,
          searchText: `量化组合 ${PORTFOLIO_QUANT_ENGINE_VERSION} 组合量化 四引擎 ai协同 投委`,
        };
      }
      const matched =
        typeof trader.aiModelId === 'number' && Number.isFinite(trader.aiModelId)
          ? models.find((m) => m.id === trader.aiModelId)
          : undefined;
      if (matched) {
        const parts = splitModelId(matched.model);
        const via = matched.providerName?.trim() || parts.channel || matched.provider;
        return {
          kind: 'custom',
          name: parts.leaf || matched.label || matched.provider,
          sub: `${PORTFOLIO_QUANT_BRAND_NAME} · AI 协同${via ? ` · ${via}` : ''}`,
          title: `${PORTFOLIO_QUANT_BRAND_NAME}（${PORTFOLIO_QUANT_ENGINE_VERSION} 四引擎）+ AI 投委协同：${via ? `${via} · ` : ''}${matched.model}（仅换仓与高危事件复核，异常自动降级纯量化）`,
          searchText: `量化组合 ${PORTFOLIO_QUANT_ENGINE_VERSION} 组合量化 四引擎 ai协同 投委 ${matched.model} ${parts.leaf} ${via}`.toLowerCase(),
        };
      }
      const def = formatDefaultDisplay(models, defaultAiModelId, `（${PORTFOLIO_QUANT_BRAND_NAME} AI 投委协同）`);
      return {
        ...def,
        sub: `${PORTFOLIO_QUANT_BRAND_NAME} · AI 协同 · ${def.sub}`,
        searchText: `量化组合 ${PORTFOLIO_QUANT_ENGINE_VERSION} 四引擎 ai协同 ${def.searchText}`,
      };
    }
    return {
      kind: 'none',
      name: '0 Token',
      sub: `${PORTFOLIO_QUANT_BRAND_NAME} · ${PORTFOLIO_QUANT_ENGINE_VERSION}`,
      title: `${PORTFOLIO_QUANT_BRAND_NAME}（${PORTFOLIO_QUANT_ENGINE_VERSION} 四引擎：资金费套利 3.0 + 宏观趋势 3.0 + 5日横截面动量 + 资金流突破 · Dual-Pod 分舱控波）零 LLM、零 Token 消耗`,
      searchText: `0 token 量化组合 ${PORTFOLIO_QUANT_ENGINE_VERSION} 组合量化 机构组合 四引擎 资金费 趋势 动量 资金流 智能动态 portfolio_quant`,
    };
  }

  if (trader.mode === 'quant') {
    return {
      kind: 'none',
      name: '0 Token',
      sub: '纯量化引擎',
      title: '纯量化模式不调用任何 AI 模型（0 Token 零延迟）',
      searchText: '0 token 纯量化 无模型 quant',
    };
  }

  if (trader.mode === 'ai_managed' && trader.aiManagedUsePresetModel !== false) {
    return formatDefaultDisplay(models, defaultAiModelId);
  }

  if (isAiNative(trader.mode) && trader.aiNativeUsePresetModel === true) {
    return formatDefaultDisplay(models, defaultAiModelId);
  }

  if (models == null) {
    return {
      kind: 'loading',
      name: '—',
      sub: '',
      title: '正在加载模型信息…',
      searchText: '',
    };
  }

  const matched =
    typeof trader.aiModelId === 'number' && Number.isFinite(trader.aiModelId)
      ? models.find((m) => m.id === trader.aiModelId)
      : undefined;

  if (matched) {
    const parts = splitModelId(matched.model);
    const label = matched.label.trim();
    const providerName = matched.providerName?.trim() || '';
    const sub = providerName || parts.channel || (label && label !== parts.leaf ? label : matched.provider);
    const title = providerName
      ? `${providerName} · ${matched.model}`
      : label && !label.includes(matched.model) && label !== matched.model
        ? `${label} · ${matched.model}`
        : matched.model;
    return {
      kind: 'custom',
      name: parts.leaf || label || matched.provider,
      sub,
      title,
      searchText: `${matched.model} ${parts.leaf} ${parts.channel} ${providerName} ${label} ${matched.provider}`.toLowerCase(),
    };
  }

  if (isAiNative(trader.mode) || trader.mode === 'ai_managed') {
    return formatDefaultDisplay(models, defaultAiModelId, '（未绑定指定模型，自动回落全局默认）');
  }

  return {
    kind: 'missing',
    name: '未绑定',
    sub: '',
    title: '未找到对应的 AI 模型配置',
    searchText: '',
  };
}
