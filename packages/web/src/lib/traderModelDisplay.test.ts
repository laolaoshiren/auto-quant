import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { AI_MANAGED_PRESET_MODEL } from '@aq/shared';
import { resolveTraderModelDisplay, type AiModelSummaryRef } from './traderModelDisplay';

const SAMPLE_MODELS: AiModelSummaryRef[] = [
  { id: 13, label: 'magpie', model: 'workbuddy/deepseek-v4.1-flash', provider: 'custom' },
  { id: 14, label: 'MiniMax M4', model: 'workbuddy/minimax-m4', provider: 'custom' },
  { id: 15, label: 'GPT-6.2 Sol', model: 'workbuddy-ai/gpt-6.2-sol', provider: 'custom' },
  { id: 16, label: 'DeepSeek 直连', model: 'deepseek-reasoner', provider: 'deepseek' },
];

describe('resolveTraderModelDisplay', () => {
  it('returns 0 Token label for quant traders without waiting for models query', () => {
    const out = resolveTraderModelDisplay({ mode: 'quant', aiModelId: 13 }, undefined);
    assert.equal(out.kind, 'none');
    assert.equal(out.name, '0 Token');
    assert.equal(out.sub, '纯量化引擎');
  });

  it('returns preset model leaf for ai_managed traders by default and custom leaf when overridden', () => {
    const out = resolveTraderModelDisplay({ mode: 'ai_managed', aiModelId: 14 }, SAMPLE_MODELS);
    assert.equal(out.kind, 'preset');
    assert.ok(AI_MANAGED_PRESET_MODEL.endsWith(out.name));
    assert.equal(out.sub, 'magpie 预设');

    const custom = resolveTraderModelDisplay(
      { mode: 'ai_managed', aiModelId: 14, aiManagedUsePresetModel: false },
      SAMPLE_MODELS,
    );
    assert.equal(custom.kind, 'custom');
    assert.equal(custom.name, 'minimax-m4');
    assert.equal(custom.sub, 'workbuddy');
    assert.equal(custom.title, 'MiniMax M4 · workbuddy/minimax-m4');

    const missingFallback = resolveTraderModelDisplay(
      { mode: 'ai_managed', aiModelId: 999, aiManagedUsePresetModel: false },
      SAMPLE_MODELS,
    );
    assert.equal(missingFallback.kind, 'preset');
    assert.equal(missingFallback.sub, 'magpie 预设');
  });

  it('ignores placeholder aiModelId when ai_native uses preset model', () => {
    const out = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 14, aiNativeUsePresetModel: true },
      SAMPLE_MODELS,
    );
    assert.equal(out.kind, 'preset');
    assert.equal(out.sub, '系统预设');
    assert.ok(AI_MANAGED_PRESET_MODEL.endsWith(out.name));
    assert.ok(out.title.includes(AI_MANAGED_PRESET_MODEL));
  });

  it('shows short leaf and channel for ai_native custom gateway models', () => {
    const m4 = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 14, aiNativeUsePresetModel: false },
      SAMPLE_MODELS,
    );
    assert.equal(m4.kind, 'custom');
    assert.equal(m4.name, 'minimax-m4');
    assert.equal(m4.sub, 'workbuddy');
    assert.equal(m4.title, 'MiniMax M4 · workbuddy/minimax-m4');
    assert.ok(m4.searchText.includes('minimax-m4'));

    const gpt = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 15, aiNativeUsePresetModel: false },
      SAMPLE_MODELS,
    );
    assert.equal(gpt.name, 'gpt-6.2-sol');
    assert.equal(gpt.sub, 'workbuddy-ai');

    const dupLabel = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 17, aiNativeUsePresetModel: false },
      [{ id: 17, label: '自定义端点 · workbuddy/minimax-m4', model: 'workbuddy/minimax-m4', provider: 'custom' }],
    );
    assert.equal(dupLabel.title, 'workbuddy/minimax-m4');
  });

  it('shows label as sub when model id has no slash prefix', () => {
    const out = resolveTraderModelDisplay({ mode: 'strategy', aiModelId: 16 }, SAMPLE_MODELS);
    assert.equal(out.kind, 'custom');
    assert.equal(out.name, 'deepseek-reasoner');
    assert.equal(out.sub, 'DeepSeek 直连');
  });

  it('handles loading and missing model states gracefully', () => {
    const loading = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 14, aiNativeUsePresetModel: false },
      undefined,
    );
    assert.equal(loading.kind, 'loading');
    assert.equal(loading.name, '—');

    const fallbackNative = resolveTraderModelDisplay(
      { mode: 'ai_native', aiModelId: 999, aiNativeUsePresetModel: false },
      SAMPLE_MODELS,
    );
    assert.equal(fallbackNative.kind, 'preset');
    assert.equal(fallbackNative.sub, '系统预设');

    const missingStrategy = resolveTraderModelDisplay({ mode: 'strategy', aiModelId: 999 }, SAMPLE_MODELS);
    assert.equal(missingStrategy.kind, 'missing');
    assert.equal(missingStrategy.name, '未绑定');
  });
});
