import type { BotCommand, BotConfig, BotRule } from '@gaasify/contracts/bot';
import { quote } from './defense.js';

export type Change = { action: 'rule-edit'; rule: BotRule } | Exclude<BotCommand, import('@gaasify/contracts/quest').QuestCommand | { action: 'explain' | 'clear-confirm' | 'meal' | 'exercise' | 'weigh-in' } | { action: 'help' | 'status' | 'settings' }>;

export function describeMeal({ meal }: BotConfig): string {
  return meal.kcal === null ? 'OFF' : `1日 ${meal.kcal} kcal・切替 ${meal.cutoff}・1日3回以上`;
}

export const describeRule = (rule: BotRule) => `${rule.id}（${rule.category}・${rule.enabled ? 'ON' : 'OFF'}）\n${quote(rule.condition)}`;

export function changeDetails(command: Change, before: BotConfig, after: BotConfig): string {
  const toggle = (value: boolean) => value ? 'ON' : 'OFF';
  const fields = (config: BotConfig) => config.notificationFields.map(field =>
    field === 'category' ? '分類・出前の店名' : '金額').join('、');
  const defense = (config: BotConfig) => {
    const { hours, start, end, timezone } = config.defense;
    return `${hours}時間、起床 ${start}〜${end}（${timezone}）`;
  };
  const change = (label: string, old: string, next: string) =>
    `${label}（v${after.version}）\n変更前 ${old}\n変更後 ${next}`;
  switch (command.action) {
    case 'weight': return change('測定記録がない場合の計算用体重', before.weightKg + ' kg', after.weightKg + ' kg');
    case 'meal-settings': case 'meal-stop': return change('食事記録', describeMeal(before), describeMeal(after));
    case 'rule-edit': return change('戒律の変更', describeRule(before.rules.find(r => r.id === command.rule.id)!), describeRule(command.rule));
    case 'rule-add': return `戒律の追加（v${after.version}）\n${describeRule(after.rules.find(r => r.id === command.id)!)}`;
    case 'rule-remove': return `戒律の解除（v${after.version}）\n${describeRule(before.rules.find(r => r.id === command.id)!)}`;
    case 'pause': case 'resume': return change('観測（メール監視）', toggle(before.monitoringEnabled), toggle(after.monitoringEnabled));
    case 'notifications': return change('戒律・裁定・警告の通知', toggle(before.notificationsEnabled), toggle(after.notificationsEnabled));
    case 'ai': return change('AI判定', toggle(before.aiEnabled), toggle(after.aiEnabled));
    case 'shortcut': return change('ショートカット連携', toggle(before.shortcutEnabled), toggle(after.shortcutEnabled));
    case 'budget': return change('AI予算', `$${before.monthlyBudgetUsd}/月`, `$${after.monthlyBudgetUsd}/月`);
    case 'warning-interval': return change('Warning間隔', `${before.warningIntervalHours}時間`, `${after.warningIntervalHours}時間`);
    case 'fields': return change('通知項目', fields(before), fields(after));
    case 'defense': return change('申し開き', defense(before), defense(after));
  }
}
