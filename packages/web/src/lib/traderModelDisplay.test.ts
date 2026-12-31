import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { resolveTraderModelDisplay, type AiModelSummaryRef } from './traderModelDisplay';

const SAMPLE_MODELS: AiModelSummaryRef[] = [
  { id: 13, label: 'magpie', model: 'workbuddy/deepseek-v4.1-flash', provider: 'custom', providerName: 'Magpie 网关' },
  { id: 14, label: 'MiniMax M4', model: 'workbuddy/minimax-m4', provider: 'custom' },
  { id: 15, label: 'GPT-6.2 Sol', model: 'workbuddy-ai/gpt-6.2-sol', provider: 'custom', providerName: 'OpenAI 主号' },
  { id: 16, label: 'DeepSeek 直连', model: 'deepseek-reasoner', provider: 'deepseek' },
];

describe('resolveTraderModelDisplay', () => {
  it('returns 0 Token label for quant traders without waiting for models query', () => {
    const out = resolveTraderModelDisplay({ mode: 'quant', aiModelId: 13 }, undefined);
    assert.equal(out.kind, 'none');
    assert.equal(out.name, '0 Token');
    assert.equal(out.sub, '纯量化引擎');
  });

  it('resolves starred global default model + providerName for ai_managed when defaultAiModelId is provided', () => {
    const withDefault = resolveTraderModelDisplay(
      { mode: 'ai_managed', aiModelId: 14 },
      SAMPLE_MODELS,
      13,
    );
    assert.equal(withDefault.kind, 'preset');
    assert.equal(withDefault.name, 'deepseek-v4.1-flash');
    assert.equal(withDefault.sub, 'Magpie 网关 · 默认');
    assert.ok(withDefault.title.includes('Magpie 网关'));

    const noDefault = resolveTraderModelDisplay({ mode: 'ai_managed', aiModelId: 14 }, SAMPLE_MODELS);
    assert.equal(noDefault.kind, 'preset');
    assert.equal(noDefault.name, '未设默认模型');
    assert.equal(noDefault.sub, '请先星标默认');

    const custom = resolveTraderModelDisplay(
      { mode: 'ai_managed', aiModelId: 14, aiManagedUsePresetModel: false },
      SAMPLE_MODELS,
      13,
    );
    assert.equal(custom.kind, 'custom');
    assert.equal(custom.name, 'minimax-m4');
    assert.equal(custom.sub, 'workbuddy');
    assert.equal(custom.title, 'MiniMax M4 · workbuddy/minimax-m4');

    const missingFallback = resolveTraderModelDisplay(
      { mode: 'ai_managed', aiModelId: 999, aiManagedUsePresetModel: false },
      SAMPLE_MODELS,
      13,
    );
    assert.equal(missingFallback.kind, 'preset');
    assert.equal(missingFallback.sub, 'Magpie 网关 · 默认');
  });

  it('prefers custom providerName over channel prefix when present', () => {
    const gpt = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 15, aiNativeUsePresetModel: false },
      SAMPLE_MODELS,
    );
    assert.equal(gpt.kind, 'custom');
    assert.equal(gpt.name, 'gpt-6.2-sol');
    assert.equal(gpt.sub, 'OpenAI 主号');
    assert.equal(gpt.title, 'OpenAI 主号 · workbuddy-ai/gpt-6.2-sol');
    assert.ok(gpt.searchText.includes('openai 主号'));
  });

  it('ignores placeholder aiModelId when ai_native follows global default model', () => {
    const out = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 14, aiNativeUsePresetModel: true },
      SAMPLE_MODELS,
      15,
    );
    assert.equal(out.kind, 'preset');
    assert.equal(out.name, 'gpt-6.2-sol');
    assert.equal(out.sub, 'OpenAI 主号 · 默认');
  });

  it('falls back to channel or label when providerName is absent', () => {
    const m4 = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 14, aiNativeUsePresetModel: false },
      SAMPLE_MODELS,
    );
    assert.equal(m4.name, 'minimax-m4');
    assert.equal(m4.sub, 'workbuddy');

    const ds = resolveTraderModelDisplay({ mode: 'strategy', aiModelId: 16 }, SAMPLE_MODELS);
    assert.equal(ds.name, 'deepseek-reasoner');
    assert.equal(ds.sub, 'DeepSeek 直连');

    const dupLabel = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 17, aiNativeUsePresetModel: false },
      [{ id: 17, label: '自定义端点 · workbuddy/minimax-m4', model: 'workbuddy/minimax-m4', provider: 'custom' }],
    );
    assert.equal(dupLabel.title, 'workbuddy/minimax-m4');
  });

  it('handles loading and missing states gracefully', () => {
    const loading = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 14, aiNativeUsePresetModel: false },
      undefined,
    );
    assert.equal(loading.kind, 'loading');
    assert.equal(loading.name, '—');

    const missingStrategy = resolveTraderModelDisplay({ mode: 'strategy', aiModelId: 999 }, SAMPLE_MODELS);
    assert.equal(missingStrategy.kind, 'missing');
    assert.equal(missingStrategy.name, '未绑定');
  });

  it('uses unified 量化组合 naming with version suffix for portfolio_quant', () => {
    const pure = resolveTraderModelDisplay({ mode: 'portfolio_quant', aiModelId: null }, undefined);
    assert.equal(pure.kind, 'none');
    assert.equal(pure.name, '0 Token');
    assert.equal(pure.sub, '量化组合 · v5.1');
    assert.ok(pure.title.includes('量化组合（v5.1 四引擎'));
    assert.ok(pure.title.includes('资金流突破'));
    assert.equal(pure.title.includes('V4.5'), false);
    assert.equal(pure.title.includes('三引擎'), false);

    const withAi = resolveTraderModelDisplay(
      { mode: 'portfolio_quant', aiModelId: 13, portfolioAiAssistEnabled: true },
      SAMPLE_MODELS,
    );
    assert.equal(withAi.kind, 'custom');
    assert.equal(withAi.sub, '量化组合 · AI 协同 · Magpie 网关');
    assert.ok(withAi.title.includes('量化组合（v5.1 四引擎）+ AI 投委协同'));
    assert.equal(withAi.title.includes('V4.5'), false);
    assert.equal(withAi.title.includes('三引擎'), false);
  });

  it('uses unified 动量狙击 naming for momentum_sniper (AI Commander & 0 Token control)', () => {
    const pure = resolveTraderModelDisplay({ mode: 'momentum_sniper', aiModelId: null }, undefined);
    assert.equal(pure.kind, 'none');
    assert.equal(pure.name, '0 Token');
    assert.equal(pure.sub, '动量狙击 · v2.0');
    assert.ok(pure.title.includes('动量狙击'));

    const withAi = resolveTraderModelDisplay(
      { mode: 'momentum_sniper', aiModelId: 13, sniperAiConfirmEnabled: true },
      SAMPLE_MODELS,
    );
    assert.equal(withAi.kind, 'custom');
    assert.equal(withAi.sub, '动量狙击 · AI 指挥官 · Magpie 网关');
    assert.ok(withAi.title.includes('AI 指挥官操盘'));
  });
});
