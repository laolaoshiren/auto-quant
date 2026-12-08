import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Star } from 'lucide-react';
import {
  buildCascadeGroups,
  findDefaultCascadeModel,
  findProviderKeyForModel,
  formatCascadeModelOption,
  pickDefaultModelInGroup,
  splitModelLeaf,
  type CascadeModelItem,
  type CascadeProviderItem,
} from '../lib/modelCascade';
import { Badge, Button, Field, Select, TextInput, cn } from './ui';

/**
 * 统一的「① 选择已添加厂商 → ② 选择已勾选模型」两级联动选择器。
 *
 * 复用于新建机器人、编辑机器人配置与策略体检弹窗：
 * - `allowDefault = true`（`ai_managed` / `ai_native`）：支持留空 `''` 跟随全局默认 ⭐ 模型；
 * - `allowDefault = false`（`strategy` / 策略体检）：必填，自动选中全局默认或首个可用模型；
 * - 切换厂商时自动预选该厂商下的默认或首个模型（单模型厂商 1 次点击完成）。
 */
export function ModelCascadePicker({
  value,
  onChange,
  providers,
  models,
  defaultAiModelId,
  allowDefault = false,
  disabled = false,
  disabledHint,
  helperText,
  onNavigateModels,
  compact = false,
  className,
}: {
  value: number | '';
  onChange: (nextModelId: number | '') => void;
  providers?: ReadonlyArray<CascadeProviderItem> | null;
  models?: ReadonlyArray<CascadeModelItem> | null;
  defaultAiModelId?: number | null;
  allowDefault?: boolean;
  disabled?: boolean;
  disabledHint?: string;
  helperText?: string;
  onNavigateModels?: () => void;
  compact?: boolean;
  className?: string;
}) {
  const [manualProviderKey, setManualProviderKey] = useState<string>('');
  const [search, setSearch] = useState('');

  const groups = useMemo(
    () => buildCascadeGroups({ providers, models }),
    [providers, models],
  );
  const defaultEntry = useMemo(
    () => findDefaultCascadeModel(groups, defaultAiModelId),
    [groups, defaultAiModelId],
  );

  const selectedProviderKey = useMemo(() => {
    if (value !== '') {
      const owner = findProviderKeyForModel(groups, value);
      if (owner) return owner;
    }
    if (allowDefault && value === '') return '';
    if (manualProviderKey && groups.some((g) => g.key === manualProviderKey)) {
      return manualProviderKey;
    }
    return groups[0]?.key ?? '';
  }, [value, groups, allowDefault, manualProviderKey]);

  const activeGroup = useMemo(
    () => groups.find((g) => g.key === selectedProviderKey),
    [groups, selectedProviderKey],
  );

  const visibleModels = useMemo(() => {
    const list = activeGroup?.models ?? [];
    const term = search.trim().toLowerCase();
    if (!term) return list;
    return list.filter(
      (m) =>
        m.model.toLowerCase().includes(term) ||
        m.label.toLowerCase().includes(term),
    );
  }, [activeGroup, search]);

  const defaultSummary = defaultEntry
    ? `${splitModelLeaf(defaultEntry.model.model).leaf} · ${defaultEntry.group.name}`
    : '未设置默认模型';

  if (groups.length === 0) {
    return (
      <div
        className={cn(
          'rounded-md border border-warn/45 bg-warn/10 px-3 py-2 text-xs leading-relaxed text-warn',
          className,
        )}
      >
        还没有添加任何 AI 厂商与模型。请先前往{' '}
        <Link
          to="/models"
          onClick={onNavigateModels}
          className="font-semibold underline underline-offset-2 hover:opacity-85"
        >
          AI 模型设置
        </Link>{' '}
        添加厂商并勾选要使用的模型。
      </div>
    );
  }

  return (
    <div className={cn('space-y-2', className)}>
      <div className={cn('grid grid-cols-1 items-end gap-2.5 sm:grid-cols-2', compact && 'gap-2')}>
        <Field label="① 模型厂商">
          <Select
            aria-label="选择模型厂商"
            value={selectedProviderKey}
            disabled={disabled}
            onChange={(event) => {
              const nextKey = event.target.value;
              setSearch('');
              setManualProviderKey(nextKey);
              if (nextKey === '') {
                onChange('');
                return;
              }
              const nextGroup = groups.find((g) => g.key === nextKey);
              onChange(pickDefaultModelInGroup(nextGroup, defaultAiModelId));
            }}
          >
            {allowDefault && (
              <option value="">
                跟随全局默认{defaultEntry ? `（${defaultSummary}）` : ''}
              </option>
            )}
            {groups.map((group) => (
              <option key={group.key} value={group.key}>
                {group.name}（{group.models.length} 个模型）
              </option>
            ))}
          </Select>
        </Field>

        <Field label="② 选用模型">
          <Select
            aria-label="选择模型"
            value={
              value !== '' && activeGroup?.models.some((m) => m.id === value)
                ? value
                : ''
            }
            disabled={disabled || !activeGroup}
            onChange={(event) => {
              const raw = event.target.value;
              onChange(raw === '' ? '' : Number(raw));
            }}
          >
            {!activeGroup ? (
              <option value="">
                {allowDefault
                  ? defaultEntry
                    ? `默认 · ${splitModelLeaf(defaultEntry.model.model).leaf}`
                    : '未指定模型'
                  : '请先选择厂商'}
              </option>
            ) : (
              <>
                {allowDefault && (
                  <option value="">改回跟随全局默认</option>
                )}
                {visibleModels.map((item) => (
                  <option key={item.id} value={item.id}>
                    {formatCascadeModelOption(item, defaultAiModelId)}
                  </option>
                ))}
                {visibleModels.length === 0 && (
                  <option value="" disabled>
                    无匹配模型，请清空筛选
                  </option>
                )}
              </>
            )}
          </Select>
        </Field>
      </div>

      {activeGroup && activeGroup.models.length > 10 && !disabled && (
        <div className="flex items-center gap-1.5">
          <TextInput
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder={`在「${activeGroup.name}」的 ${activeGroup.models.length} 个已选模型中筛选…`}
            aria-label="筛选当前厂商模型"
            className="h-7 text-xs"
          />
          {search && (
            <Button size="sm" onClick={() => setSearch('')}>
              清空
            </Button>
          )}
        </div>
      )}

      {(disabled && disabledHint) ? (
        <p className="text-[11px] text-ink-faint">{disabledHint}</p>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px] text-ink-faint">
          <span className="inline-flex items-center gap-1">
            {allowDefault && value === '' && defaultEntry ? (
              <>
                <Star aria-hidden className="h-3 w-3 text-accent" />
                <span>
                  当前跟随全局默认：
                  <span className="num font-medium text-ink-mid">{defaultSummary}</span>
                </span>
              </>
            ) : (
              <span>
                {helperText ?? '只展示你在「AI 模型」中勾选启用的模型。'}
              </span>
            )}
          </span>
          <span className="inline-flex items-center gap-1.5">
            {activeGroup && (
              <Badge tone="muted" className="text-[10px]">
                {activeGroup.protocolText}
              </Badge>
            )}
            <Link
              to="/models"
              onClick={onNavigateModels}
              className="text-accent hover:underline"
            >
              管理厂商与模型 →
            </Link>
          </span>
        </div>
      )}
    </div>
  );
}
