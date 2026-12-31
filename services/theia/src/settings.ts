import { parseBotConfig } from '@gaasify/contracts/bot';
import type { BotConfig } from '@gaasify/contracts/bot';
import type { Change } from '../../bot/src/changes.js';

export type Settings = Pick<BotConfig, 'weightKg' | 'defense' | 'monthlyBudgetUsd' | 'warningIntervalHours' |
  'monitoringEnabled' | 'aiEnabled' | 'notificationsEnabled' | 'shortcutEnabled' | 'notificationFields'> & {
  meal: Pick<BotConfig['meal'], 'kcal' | 'cutoff'>;
};

export function settingsOf(config: BotConfig): Settings {
  const { weightKg, defense, monthlyBudgetUsd, warningIntervalHours, monitoringEnabled, aiEnabled,
    notificationsEnabled, shortcutEnabled, notificationFields, meal } = config;
  return { weightKg, defense, monthlyBudgetUsd, warningIntervalHours, monitoringEnabled, aiEnabled,
    notificationsEnabled, shortcutEnabled, notificationFields, meal: { kcal: meal.kcal, cutoff: meal.cutoff } };
}

export function ruleChange(config: BotConfig, raw: unknown): Change[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('rule');
  const { action, ...rule } = raw as Record<string, unknown>;
  const old = config.rules.find(item => item.id === rule.id);
  if (action === 'remove' && old && Object.keys(rule).length === 1) return [{ action: 'rule-remove', id: old.id }];
  if (action !== (old ? 'edit' : 'add') || typeof rule.condition !== 'string' || !rule.condition.trim()) {
    throw new Error('rule');
  }
  const rules = old ? config.rules.map(item => item === old ? rule : item) : [...config.rules, rule];
  const next = parseBotConfig({ ...config, rules }).rules.find(item => item.id === rule.id)!;
  if (!old) {
    if (!next.enabled) throw new Error('rule_disabled');
    return [{ action: 'rule-add', id: next.id, category: next.category, condition: next.condition }];
  }
  if (old.condition === next.condition && old.category === next.category && old.enabled === next.enabled) return [];
  return [{ action: 'rule-edit', rule: next }];
}

export function settingsChanges(config: BotConfig, raw: unknown): Change[] {
  const before = settingsOf(config);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).length !== Object.keys(before).length ||
      !Object.keys(before).every(key => Object.hasOwn(raw, key))) throw new Error('settings_fields');
  const update = raw as Settings;
  if (Object.keys(update.meal).length !== 2 || !Object.hasOwn(update.meal, 'cutoff') || !Object.hasOwn(update.meal, 'kcal')) {
    throw new Error('meal_fields');
  }
  const next = parseBotConfig({ ...config, ...update, meal: { ...update.meal, since: config.meal.since } });
  const changes: Change[] = [];
  if (next.weightKg !== before.weightKg) changes.push({ action: 'weight', kg: next.weightKg });
  if (next.meal.kcal !== before.meal.kcal || next.meal.cutoff !== before.meal.cutoff) {
    if (next.meal.kcal === null) {
      if (next.meal.cutoff !== before.meal.cutoff) throw new Error('meal_cutoff');
      changes.push({ action: 'meal-stop' });
    } else changes.push({ action: 'meal-settings', kcal: next.meal.kcal, cutoff: next.meal.cutoff });
  }
  if (next.monthlyBudgetUsd !== before.monthlyBudgetUsd) changes.push({ action: 'budget', usd: next.monthlyBudgetUsd });
  if (next.warningIntervalHours !== before.warningIntervalHours) changes.push({ action: 'warning-interval', hours: next.warningIntervalHours });
  if (next.monitoringEnabled !== before.monitoringEnabled) changes.push({ action: next.monitoringEnabled ? 'resume' : 'pause' });
  if (next.aiEnabled !== before.aiEnabled) changes.push({ action: 'ai', enabled: next.aiEnabled });
  if (next.notificationsEnabled !== before.notificationsEnabled) changes.push({ action: 'notifications', enabled: next.notificationsEnabled });
  if (next.shortcutEnabled !== before.shortcutEnabled) changes.push({ action: 'shortcut', enabled: next.shortcutEnabled });
  if (next.notificationFields.join() !== before.notificationFields.join()) {
    changes.push({ action: 'fields', value: next.notificationFields.length === 2 ? 'both' :
      next.notificationFields[0] === 'category' ? 'category' : 'amount' });
  }
  if (Object.keys(before.defense).some(key => next.defense[key as keyof typeof next.defense] !== before.defense[key as keyof typeof before.defense])) {
    changes.push({ action: 'defense', settings: next.defense });
  }
  return changes;
}
