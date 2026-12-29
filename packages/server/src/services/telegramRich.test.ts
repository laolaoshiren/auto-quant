import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildRichMessage,
  flattenRichMessageText,
  hasStyledInlineButtons,
  isTelegramNotModifiedError,
  isTelegramStyleError,
  isTelegramUneditableError,
  isWithinTelegramRichLimits,
  measureRichMessage,
  normalizeTelegramRichTheme,
  richButtonRow,
  richDataTable,
  richDetails,
  richDivider,
  richFooter,
  richHeading,
  richKvTable,
  richParagraph,
  rtBold,
  rtPill,
  rtThemedPnl,
  stripInlineButtonStyles,
  TELEGRAM_NOOP_CALLBACK,
  telegramRichThemeLabel,
  tgCompactCloseLabel,
  tgCompactModelTag,
  tgDisambiguatedBotNames,
  tgPnlButtonStyle,
  tgPortfolioQuantProfileLabel,
} from './telegramRich.js';

test('tgDisambiguatedBotNames 消除共享前缀碰撞且保留无碰撞机器人原短名', () => {
  const map = tgDisambiguatedBotNames(
    [
      { id: 21, name: '印钞机' },
      { id: 25, name: '纯量化对照 · 进取' },
      { id: 26, name: 'AI 原生 · DS4.1 Flash' },
      { id: 27, name: 'AI 原生 · MiniMax M4' },
      { id: 28, name: 'AI 原生 · Hy4 Flash' },
    ],
    11,
  );
  assert.equal(map.get(21), '印钞机');
  assert.equal(map.get(25), '纯量化对照');
  assert.equal(map.get(26), 'DS4.1 Flash');
  assert.equal(map.get(27), 'MiniMax M4');
  assert.equal(map.get(28), 'Hy4 Flash');
  assert.equal(new Set(map.values()).size, 5, '5 台机器人短名必须两两不同');

  // 完全同名的极端情况自动追加 #id 区分
  const dup = tgDisambiguatedBotNames(
    [
      { id: 1, name: '测试机 · A' },
      { id: 2, name: '测试机 · A' },
    ],
    10,
  );
  assert.equal(dup.get(1), 'A #1');
  assert.equal(dup.get(2), 'A #2');
});

test('tgCompactModelTag 与 tgCompactCloseLabel 准确映射常见模型与平仓短签', () => {
  assert.deepEqual(tgCompactModelTag({ mode: 'quant' }), {
    label: '0 Token',
    tiny: '0 Token',
    isFree: true,
  });
  assert.equal(
    tgCompactModelTag({ mode: 'ai_native', modelId: 'workbuddy/deepseek-v4.1-flash' }).label,
    'DS4.1 Flash',
  );
  assert.equal(
    tgCompactModelTag({ mode: 'ai_native', modelId: 'workbuddy/minimax-m4' }).tiny,
    'M4',
  );
  assert.deepEqual(
    tgCompactModelTag({ mode: 'ai_native', modelId: 'workbuddy-ai/hy4flash-free' }),
    { label: 'Hy4 Free', tiny: 'Hy4免费', isFree: true },
  );
  // ai_native 跟随全局默认时优先返回全局默认模型短签，未设默认时诚实展示「未设默认」
  assert.equal(
    tgCompactModelTag({
      mode: 'ai_native',
      modelId: 'workbuddy/minimax-m4',
      defaultModelId: 'workbuddy/deepseek-v4.1-flash',
      aiNativeUsePresetModel: true,
    }).label,
    'DS4.1 Flash',
  );
  assert.deepEqual(
    tgCompactModelTag({
      mode: 'ai_native',
      modelId: 'workbuddy/minimax-m4',
      aiNativeUsePresetModel: true,
    }),
    { label: '未设默认', tiny: '未设', isFree: false },
  );

  assert.equal(tgCompactCloseLabel('take_profit', 3.2), '止盈');
  assert.equal(tgCompactCloseLabel('stop_loss', 1.2), '锁盈');
  assert.equal(tgCompactCloseLabel('stop_loss', -0.05), '保本');
  assert.equal(tgCompactCloseLabel('stop_loss', -2.5), '止损');
  assert.equal(tgCompactCloseLabel('partial_tp', 0.8), '分批');
  assert.equal(tgCompactCloseLabel('liquidation', -10), '强平');
});

test('tgCompactModelTag 与 tgPortfolioQuantProfileLabel 准确支持 V4.5 四档与智能动态旗舰标签', () => {
  // 缺省无档位时展示 0 Token · V4 机构组合
  assert.deepEqual(tgCompactModelTag({ mode: 'portfolio_quant' }), {
    label: '0 Token · V4 机构组合',
    tiny: 'V4 机构',
    isFree: true,
  });

  // 旗舰 adaptive 档位显式呈现「智能动态 · 旗舰」与紧凑短签「V4·动态」
  assert.deepEqual(
    tgCompactModelTag({ mode: 'portfolio_quant', managedRiskProfile: 'adaptive' }),
    {
      label: '0 Token · V4 机构组合 · 智能动态 · 旗舰',
      tiny: 'V4·动态',
      isFree: true,
    },
  );
  assert.equal(
    tgCompactModelTag({ mode: 'portfolio_quant', managedRiskProfile: 'conservative' }).label,
    '0 Token · V4 机构组合 · 稳健 · 控波24%',
  );
  assert.equal(
    tgCompactModelTag({ mode: 'portfolio_quant', managedRiskProfile: 'balanced' }).tiny,
    'V4·平衡',
  );
  assert.equal(
    tgCompactModelTag({ mode: 'portfolio_quant', managedRiskProfile: 'aggressive' }).tiny,
    'V4·进取',
  );

  // 开启可选 AI 投委协同后，展示绑定模型而非 0 Token
  const v4AiTag = tgCompactModelTag({
    mode: 'portfolio_quant',
    managedRiskProfile: 'adaptive',
    portfolioAiAssistEnabled: true,
    modelId: 'workbuddy/deepseek-v4.1-flash',
  });
  assert.ok(v4AiTag.label.startsWith('V4+AI · '));
  assert.ok(v4AiTag.label.includes('DS4.1'));
  assert.ok(v4AiTag.tiny.startsWith('V4·'));

  // 未知、已废弃或空档位（含已否决的 turbo）安全回落 balanced，绝不把存量 V4 误标为 adaptive
  assert.equal(tgPortfolioQuantProfileLabel('adaptive').label, '智能动态 · 旗舰');
  assert.equal(tgPortfolioQuantProfileLabel('conservative').shortLabel, '稳健');
  assert.equal(tgPortfolioQuantProfileLabel('balanced').label, '平衡 · 控波32%');
  assert.equal(tgPortfolioQuantProfileLabel('aggressive').label, '进取 · 控波48%');
  assert.equal(tgPortfolioQuantProfileLabel(null).id, 'balanced');
  assert.equal(tgPortfolioQuantProfileLabel('unknown_profile').id, 'balanced');
  assert.equal(tgPortfolioQuantProfileLabel('turbo').id, 'balanced');
  assert.deepEqual(
    tgCompactModelTag({ mode: 'portfolio_quant', managedRiskProfile: 'turbo' }),
    { label: '0 Token · V4 机构组合', tiny: 'V4 机构', isFree: true },
  );
});

test('rich builder 结构、字符/块数限制校验与纯文本展平准确', () => {
  const msg = buildRichMessage([
    richHeading('📈 印钞机 · $52.85'),
    richParagraph('实盘 · 智能托管 · DS4.1 Flash'),
    richKvTable([
      ['净值', rtBold('$52.85')],
      null,
      ['浮盈', '+$0.90'],
    ]),
    richDivider(),
    richDetails('⏳ 限价挂单 (1)', [
      richDataTable(
        [
          { text: '标的', align: 'left' },
          { text: '价格', align: 'right' },
        ],
        [['▲ ETH', '1470']],
      ),
    ]),
    richFooter('保证金口径'),
  ]);

  assert.equal(msg.skip_entity_detection, true);
  assert.equal(isWithinTelegramRichLimits(msg), true);
  const measured = measureRichMessage(msg);
  assert.equal(measured.maxColumns, 2);
  assert.ok(measured.chars > 20 && measured.blocks >= 8);

  const flat = flattenRichMessageText(msg);
  assert.ok(flat.startsWith('📈 印钞机 · $52.85\n实盘 · 智能托管 · DS4.1 Flash'));
  assert.ok(flat.includes('$52.85') && flat.includes('ETH') && flat.includes('1470'));

  // 超过 30,000 字符触发安全限制守卫
  const huge = buildRichMessage([richParagraph('X'.repeat(30_500))]);
  assert.equal(isWithinTelegramRichLimits(huge), false);
});

test('style 剥离与 Telegram 错误分类器行为准确', () => {
  const styled = {
    inline_keyboard: [
      [
        { text: '取消', callback_data: 'cancel:1' },
        { text: '停止', callback_data: 'confirm:1', style: 'danger' as const },
      ],
    ],
  };
  assert.equal(hasStyledInlineButtons(styled), true);
  const stripped = stripInlineButtonStyles(styled);
  assert.equal(hasStyledInlineButtons(stripped), false);
  assert.deepEqual(stripped.inline_keyboard[0]![1], { text: '停止', callback_data: 'confirm:1' });

  assert.equal(isTelegramNotModifiedError('HTTP 400 · Bad Request: message is not modified'), true);
  assert.equal(isTelegramStyleError("HTTP 400 · Bad Request: can't parse inline keyboard button style"), true);
  assert.equal(isTelegramUneditableError('HTTP 400 · Bad Request: there is no text in the message to edit'), true);
  assert.equal(isTelegramUneditableError('HTTP 400 · Bad Request: invalid rich_message block'), false);
});

test('方案 A (pills) 与方案 D (bar) 主题辅助、按钮块展平与零值克制行为准确', () => {
  assert.equal(normalizeTelegramRichTheme(undefined), 'pills');
  assert.equal(normalizeTelegramRichTheme('unknown'), 'pills');
  assert.equal(normalizeTelegramRichTheme('bar'), 'bar');
  assert.ok(telegramRichThemeLabel('pills').includes('方案 A'));
  assert.ok(telegramRichThemeLabel('bar').includes('方案 D'));

  assert.equal(tgPnlButtonStyle(1.2), 'success');
  assert.equal(tgPnlButtonStyle(-0.8), 'danger');
  assert.equal(tgPnlButtonStyle(0), undefined);

  const posPill = rtThemedPnl('pills', '+$4.63', 4.63);
  assert.deepEqual(posPill, {
    type: 'button',
    button: { text: '+$4.63', style: 'success', callback_data: TELEGRAM_NOOP_CALLBACK },
  });
  // 零值保持干爽纯文本，不滥用彩色胶囊
  assert.equal(rtThemedPnl('pills', '$0.00', 0), '$0.00');
  // 方案 D 走干爽粗体 + 极简圆点
  assert.deepEqual(rtThemedPnl('bar', '-$0.45', -0.45), { type: 'bold', text: '🔴 -$0.45' });

  const msg = buildRichMessage([
    richHeading('测试'),
    richButtonRow([
      { text: '实盘', style: 'primary', callback_data: TELEGRAM_NOOP_CALLBACK },
      { text: '看持仓 →', style: 'link', callback_data: 'tab:positions' },
    ]),
    richKvTable([['盈亏', rtPill('+$4.63', 'success')]]),
  ]);
  const flat = flattenRichMessageText(msg);
  assert.ok(flat.includes('实盘 · 看持仓 →'));
  assert.ok(flat.includes('+$4.63'));
  assert.equal(isWithinTelegramRichLimits(msg), true);
});
