import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

const tablesDir = dirname(fileURLToPath(import.meta.url));
const componentsDir = resolve(tablesDir, '..');

function readSource(base: string, name: string): string {
  return readFileSync(resolve(base, name), 'utf8');
}

function assertBefore(haystack: string, first: string, second: string, message: string): void {
  const i1 = haystack.indexOf(first);
  const i2 = haystack.indexOf(second);
  assert.ok(i1 >= 0, `${message}（未找到 ${first}）`);
  assert.ok(i2 >= 0, `${message}（未找到 ${second}）`);
  assert.ok(i1 < i2, message);
}

describe('margin-first display static guard', () => {
  it('TradesTable renders margin before quantity in desktop and mobile views', () => {
    const src = readSource(tablesDir, 'TradesTable.tsx');
    assert.equal(src.includes('数量 / 保证金'), false, 'TradesTable 不得回退为「数量 / 保证金」');
    const headerMatches = src.match(/保证金 \/ 数量/g) ?? [];
    assert.equal(headerMatches.length >= 2, true, '桌面端表头与移动端卡片均须标注「保证金 / 数量」');

    const [desktop, mobile] = src.split('移动端（< md）：历史成交卡片列表');
    assert.ok(desktop && mobile, 'TradesTable 应包含桌面端与移动端两段渲染');
    const tbody = desktop.slice(desktop.indexOf('<tbody>'));
    assertBefore(
      tbody,
      '{fmtUsd(marginUsed, 2)}',
      '{fmtQty(trade.quantity)}',
      '桌面端历史成交应先展示保证金再展示数量',
    );
    assertBefore(
      mobile,
      '{fmtUsd(marginUsed, 2)}',
      '{fmtQty(trade.quantity)}',
      '移动端历史成交应先展示保证金再展示数量',
    );
  });

  it('OrdersTable places margin column ahead of quantity in desktop and mobile views', () => {
    const src = readSource(tablesDir, 'OrdersTable.tsx');
    assert.equal(src.includes('数量 / 保证金'), false, 'OrdersTable 不得回退为「数量 / 保证金」');

    const [desktop, mobile] = src.split('移动端（< md）：委托与订单卡片列表');
    assert.ok(desktop && mobile, 'OrdersTable 应包含桌面端与移动端两段渲染');
    const tbodyStart = desktop.indexOf('<tbody>');
    const thead = desktop.slice(desktop.indexOf('<thead'), tbodyStart);
    const tbody = desktop.slice(tbodyStart);
    assertBefore(
      thead,
      '{BALANCE_LABEL.marginUsed}',
      '<th className="th text-right">数量</th>',
      '桌面端委托表头应将「保证金占用」置于「数量」左侧',
    );
    assertBefore(
      tbody,
      '{fmtUsd(order.marginUsed, 2)}',
      '{fmtQty(order.quantity)}',
      '桌面端委托数据列应将保证金置于数量左侧',
    );
    assert.ok(mobile.includes('保证金 / 数量'), '移动端委托卡片应标注「保证金 / 数量」');
    assertBefore(
      mobile,
      '{fmtUsd(order.marginUsed, 2)}',
      '{fmtQty(order.quantity)}',
      '移动端委托卡片应先展示保证金再展示数量',
    );
  });

  it('PositionsTable places margin ahead of quantity including partial-close details', () => {
    const src = readSource(tablesDir, 'PositionsTable.tsx');
    const theadStart = src.indexOf('<thead');
    const tbodyStart = src.indexOf('<tbody>', theadStart);
    const thead = src.slice(theadStart, tbodyStart);
    assertBefore(
      thead,
      '占用保证金',
      '>数量</th>',
      '桌面端持仓表头应将「占用保证金」置于「数量」左侧',
    );

    const rowEnd = src.indexOf('{isExpanded && partialCloses.length > 0', tbodyStart);
    const rowBody = src.slice(tbodyStart, rowEnd);
    assertBefore(
      rowBody,
      '{fmtUsd(position.marginUsed, 2)}',
      '{fmtQty(position.quantity)}',
      '桌面端持仓行应将占用保证金置于数量左侧',
    );
    assert.ok(src.includes('平仓保证金 / 数量'), '部分平仓明细表应展示「平仓保证金 / 数量」');
  });

  it('StartConflictModal renders margin ahead of quantity for handoff positions', () => {
    const src = readSource(componentsDir, 'StartConflictModal.tsx');
    assert.ok(src.includes('保证金 / 数量'), '一键过户弹窗应展示「保证金 / 数量」');
    const tbody = src.slice(src.indexOf('<tbody'));
    assertBefore(
      tbody,
      '{fmtUsd(marginUsed, 2)}',
      '{fmtQty(pos.quantity)}',
      '一键过户弹窗行内应先展示保证金再展示数量',
    );
  });
});
