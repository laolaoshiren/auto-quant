import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildCascadeGroups,
  findDefaultCascadeModel,
  findProviderKeyForModel,
  formatCascadeModelOption,
  isFreeModelId,
  pickDefaultModelInGroup,
  resolveRequiredModelId,
  splitModelLeaf,
  type CascadeModelItem,
  type CascadeProviderItem,
} from './modelCascade';

const PROVIDERS: CascadeProviderItem[] = [
  {
    id: 1,
    name: 'Magpie 网关',
    presetId: 'custom',
    protocol: 'openai',
    baseUrl: 'http://127.0.0.1:3425/v1',
    hasKey: true,
    models: [
      { id: 13, providerId: 1, providerName: 'Magpie 网关', provider: 'custom', protocol: 'openai', label: 'deepseek-v4.1-flash', model: 'workbuddy/deepseek-v4.1-flash', isDefault: true },
      { id: 14, providerId: 1, providerName: 'Magpie 网关', provider: 'custom', protocol: 'openai', label: 'minimax-m4', model: 'workbuddy/minimax-m4' },
      { id: 15, providerId: 1, providerName: 'Magpie 网关', provider: 'custom', protocol: 'openai', label: 'hy4flash-free', model: 'workbuddy-ai/hy4flash-free' },
    ],
  },
  {
    id: 2,
    name: 'Anthropic 备用',
    presetId: 'custom',
    protocol: 'anthropic',
    baseUrl: 'https://relay.example.com/v1',
    hasKey: true,
    models: [
      { id: 20, providerId: 2, providerName: 'Anthropic 备用', provider: 'custom', protocol: 'anthropic', label: 'claude-sonnet-4', model: 'claude-sonnet-4' },
    ],
  },
  {
    id: 3,
    name: '空厂商',
    presetId: 'openai',
    protocol: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    hasKey: false,
    models: [],
  },
];

describe('modelCascade helpers', () => {
  it('builds groups from AiProviderRow[] and skips empty providers', () => {
    const groups = buildCascadeGroups({ providers: PROVIDERS });
    assert.equal(groups.length, 2);
    assert.equal(groups[0]!.key, 'p:1');
    assert.equal(groups[0]!.name, 'Magpie 网关');
    assert.equal(groups[0]!.protocolText, 'OpenAI 兼容');
    assert.equal(groups[0]!.models.length, 3);
    assert.equal(groups[1]!.protocolText, 'Anthropic 原生');
  });

  it('groups flat legacy AiModelRow[] by providerId or (provider, baseUrl)', () => {
    const flat: CascadeModelItem[] = [
      { id: 1, provider: 'custom', label: 'm1', model: 'a/b', baseUrl: 'http://127.0.0.1:3425/v1/' },
      { id: 2, provider: 'custom', label: 'm2', model: 'a/c', baseUrl: 'http://127.0.0.1:3425/v1' },
      { id: 3, provider: 'gemini', label: 'g', model: 'gemini-2.5-pro', baseUrl: 'https://generativelanguage.googleapis.com/v1beta' },
    ];
    const groups = buildCascadeGroups({ models: flat });
    assert.equal(groups.length, 2);
    assert.equal(groups[0]!.name, 'Magpie 网关');
    assert.equal(groups[0]!.models.length, 2);
    assert.equal(groups[1]!.protocol, 'gemini');
  });

  it('resolves provider key, default model, and auto-preselects default when switching provider', () => {
    const groups = buildCascadeGroups({ providers: PROVIDERS });
    assert.equal(findProviderKeyForModel(groups, 20), 'p:2');
    assert.equal(findProviderKeyForModel(groups, 999), '');
    assert.equal(findProviderKeyForModel(groups, ''), '');

    assert.equal(pickDefaultModelInGroup(groups[0], 14), 14);
    assert.equal(pickDefaultModelInGroup(groups[0], 20), 13);
    assert.equal(pickDefaultModelInGroup(groups[1], 13), 20);

    assert.equal(findDefaultCascadeModel(groups, 20)?.model.id, 20);
    assert.equal(findDefaultCascadeModel(groups, null)?.model.id, 13);
    assert.equal(resolveRequiredModelId(groups, 14), 14);
  });

  it('formats cascade model option labels with leaf, channel, free, and default markers', () => {
    assert.deepEqual(splitModelLeaf('workbuddy-ai/hy4flash-free'), {
      channel: 'workbuddy-ai',
      leaf: 'hy4flash-free',
    });
    assert.equal(isFreeModelId('workbuddy-ai/hy4flash-free'), true);
    assert.equal(isFreeModelId('workbuddy/minimax-m4'), false);

    assert.equal(
      formatCascadeModelOption(PROVIDERS[0]!.models[0]!, 13),
      'deepseek-v4.1-flash (workbuddy) · 默认',
    );
    assert.equal(
      formatCascadeModelOption(PROVIDERS[0]!.models[2]!, 13),
      'hy4flash-free (workbuddy-ai) · 免费',
    );
    assert.equal(
      formatCascadeModelOption(PROVIDERS[1]!.models[0]!, 13),
      'claude-sonnet-4',
    );
  });
});
