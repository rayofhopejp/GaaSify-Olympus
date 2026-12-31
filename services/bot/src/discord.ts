import { InteractionError, verifyDiscordRequest } from '@gaasify/adapters';
import type { BotCommand, BotIdentity } from '@gaasify/ports/bot';
import { isDiscordImage } from './image-url.js';
const activityCommands = { '食事を記録': 'meal', '運動を記録': 'exercise', '体重を記録': 'weigh-in' } as const;
export const discordCommands = [{ name: 'gaasify', description: 'GaaSify Apolloの使い方・稼働状況・全削除',
  default_member_permissions: '0', dm_permission: false, options: [
    { type: 1, name: 'help', description: 'Theiaの設定方法・使い方と説明書' },
    { type: 1, name: 'status', description: '観測・予算・保留件数' },
    { type: 1, name: 'quest-add', description: '願いを叶える試練（クエスト）を追加', options: [
      { type: 3, name: 'title', description: 'やりたいこと', required: true, max_length: 100 },
      { type: 3, name: 'project', description: '既存のプロジェクトを検索して選択（省略可）', autocomplete: true },
      { type: 5, name: 'private', description: '本人だけに公開する（既定は全公開）' },
    ] },
    { type: 1, name: 'quest-done', description: '試練の達成を奉告する', options: [
      { type: 3, name: 'id', description: 'quest-listで確認したID', required: true, min_length: 32, max_length: 32 },
      { type: 3, name: 'report', description: '完了報告（公開試練では家族にも公開）', required: true, max_length: 1000 },
    ] },
    { type: 1, name: 'quest-list', description: '未完了の試練とIDを本人だけに表示' },
    { type: 1, name: 'clear', description: '全記録を削除し初期設定に戻す（本人確認あり）' },
  ] }, { name: 'help', description: 'GaaSify Apolloの使い方とTheiaの設定方法',
    default_member_permissions: '0', dm_permission: false },
  ...Object.keys(activityCommands).map(name => ({ name, type: 3, default_member_permissions: '0', dm_permission: false }))] as const;

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new InteractionError(400);
  return value as Record<string, unknown>;
}
export function parseSlashCommand(data: unknown): BotCommand {
  const root = record(data);
  if (root.name === 'help') {
    if (root.options !== undefined && (!Array.isArray(root.options) || root.options.length !== 0)) throw new InteractionError(400);
    return { action: 'help' };
  }
  if (root.name !== 'gaasify' || !Array.isArray(root.options) || root.options.length !== 1) throw new InteractionError(400);
  const sub = record(root.options[0]);
  if (sub.type !== 1 || typeof sub.name !== 'string') throw new InteractionError(400);
  if (sub.name === 'quest-add' || sub.name === 'quest-done') {
    if (!Array.isArray(sub.options) || sub.options.length < 1 || sub.options.length > (sub.name === 'quest-add' ? 3 : 2)) throw new InteractionError(400);
    const fields = new Map<string, unknown>();
    for (const value of sub.options) {
      const item = record(value);
      if (typeof item.name !== 'string' || fields.has(item.name) || item.type !== (item.name === 'private' ? 5 : 3)) throw new InteractionError(400);
      fields.set(item.name, item.value);
    }
    const title = fields.get('title');
    const hidden = fields.get('private');
    const projectId = fields.get('project');
    if (sub.name === 'quest-add' && typeof title === 'string' && title.trim() && title.length <= 100 &&
        [...fields.keys()].every(key => ['title', 'private', 'project'].includes(key)) &&
        (!fields.has('private') || typeof hidden === 'boolean') &&
        (!fields.has('project') || typeof projectId === 'string' && /^[a-f0-9]{32}$/.test(projectId))) {
      return { action: 'quest-add', title: title.trim(), private: hidden === true,
        ...(typeof projectId === 'string' ? { projectId } : {}) };
    }
    const id = fields.get('id');
    const report = fields.get('report');
    if (sub.name === 'quest-done' && typeof id === 'string' && /^[a-f0-9]{32}$/.test(id) &&
        typeof report === 'string' && report.trim() && report.length <= 1000) {
      return { action: 'quest-done', id, report: report.trim() };
    }
    throw new InteractionError(400);
  }
  if (sub.options !== undefined && (!Array.isArray(sub.options) || sub.options.length)) throw new InteractionError(400);
  if (sub.name === 'quest-list') return { action: 'quest-list' };
  if (sub.name === 'help' || sub.name === 'status') return { action: sub.name };
  throw new InteractionError(400);
}

export function deferredCommandResponse(): { type: 5; data: { flags: 64 } } {
  return { type: 5, data: { flags: 64 } };
}

function clearConfirmed(components: unknown): boolean {
  if (!Array.isArray(components) || components.length !== 1) return false;
  const label = record(components[0]);
  const input = label.type === 18 ? record(label.component) :
    label.type === 1 && Array.isArray(label.components) && label.components.length === 1 ? record(label.components[0]) : null;
  return input?.type === 4 && input.custom_id === 'confirm' && input.value === '全削除';
}

export function receiveInteraction(request: { body: string; signature: string; timestamp: string },
  publicKey: string, identity: BotIdentity, now: number): { type: 'ping' } |
  { type: 'notice'; content: string } | { type: 'project-search'; query: string } |
  { type: 'clear'; requestedAt: number } | { type: 'modal'; caseId: string } | { type: 'command'; id: string; token: string; command: BotCommand } {
  const data = verifyDiscordRequest(request, publicKey, now);
  if (data.type === 1) return { type: 'ping' };
  const member = record(data.member);
  const user = record(member.user);
  if (data.application_id !== identity.applicationId || data.guild_id !== identity.guildId ||
    data.channel_id !== identity.channelId || user.id !== identity.ownerId) throw new InteractionError(403);
  if (typeof data.id !== 'string' || !/^\d{1,24}$/.test(data.id) ||
    typeof data.token !== 'string' || data.token.length > 1024 || !data.token) throw new InteractionError(400);
  if (data.type === 4) {
    const root = record(data.data);
    if (root.name !== 'gaasify' || !Array.isArray(root.options) || root.options.length !== 1) throw new InteractionError(400);
    const sub = record(root.options[0]);
    if (sub.name !== 'quest-add' || sub.type !== 1 || !Array.isArray(sub.options)) throw new InteractionError(400);
    const focused = sub.options.map(record).filter(item => item.focused === true);
    const option = focused[0];
    if (focused.length !== 1 || option?.name !== 'project' || option.type !== 3 ||
        typeof option.value !== 'string' || option.value.length > 100) throw new InteractionError(400);
    return { type: 'project-search', query: option.value };
  }
  if (data.type === 2) {
    const root = record(data.data);
    if (root.type === 3 && typeof root.name === 'string' && Object.hasOwn(activityCommands, root.name)) {
      const messageId = root.target_id;
      if (typeof messageId !== 'string' || !/^\d{1,24}$/.test(messageId)) throw new InteractionError(400);
      const message = record(record(record(root.resolved).messages)[messageId]);
      if (record(message.author).id !== identity.ownerId || message.channel_id !== identity.channelId) throw new InteractionError(403);
      const text = typeof message.content === 'string' ? message.content.trim() : '';
      const attachments = message.attachments ?? [];
      if (!Array.isArray(attachments) || attachments.length > 10 || text.length > 4000) throw new InteractionError(400);
      const images: string[] = [];
      for (const attachment of attachments) {
        const file = record(attachment);
        if (!String(file.content_type).startsWith('image/') && !/\.(?:jpe?g|png|gif|webp|avif|heic|heif|tiff?|bmp|svg)$/i.test(String(file.filename))) continue;
        if (typeof file.url !== 'string' || !isDiscordImage(file.url)) throw new InteractionError(400);
        images.push(file.url);
      }
      if (!images.length && !text) throw new InteractionError(400);
      const action = activityCommands[root.name as keyof typeof activityCommands];
      return { type: 'command', id: data.id, token: data.token, command: { action, messageId, submittedAt: now, images, text } };
    }
    if (root.name === 'gaasify' && Array.isArray(root.options) && root.options.length === 1) {
      const sub = record(root.options[0]);
      if (sub.name === 'clear' && sub.type === 1 && (sub.options === undefined || (Array.isArray(sub.options) && !sub.options.length))) {
        return { type: 'clear', requestedAt: now };
      }
    }
  }
  if (data.type === 2) return { type: 'command', id: data.id, token: data.token, command: parseSlashCommand(data.data) };
  const interaction = record(data.data);
  if (data.type === 5 && typeof interaction.custom_id === 'string' && /^clear:\d{13}$/.test(interaction.custom_id)) {
    const requestedAt = Number(interaction.custom_id.slice(6));
    if (requestedAt > now || now - requestedAt > 300000) {
      return { type: 'notice', content: '確認期限が切れた。もう一度 /gaasify clear を実行してね。' };
    }
    if (!clearConfirmed(interaction.components)) {
      return { type: 'notice', content: '削除は実行していない。/gaasify clear の確認欄に「全削除」と入力してね。' };
    }
    return { type: 'command', id: data.id, token: data.token, command: { action: 'clear-confirm', requestedAt } };
  }
  const id = typeof interaction.custom_id === 'string' && /^defense:([a-f0-9]{24})$/.exec(interaction.custom_id);
  if (!id) throw new InteractionError(400);
  const caseId = id[1]!;
  if (data.type === 3 && interaction.component_type === 2) return { type: 'modal', caseId };
  if (data.type !== 5 || !Array.isArray(interaction.components) || interaction.components.length !== 1) throw new InteractionError(400);
  const label = record(interaction.components[0]);
  const input = record(label.component);
  if (label.type !== 18 || input.type !== 4 || input.custom_id !== 'explanation' ||
      typeof input.value !== 'string' || !input.value.trim() || input.value.length > 1000) throw new InteractionError(400);
  return { type: 'command', id: data.id, token: data.token,
    command: { action: 'explain', caseId, submittedAt: now, explanation: input.value.trim() } };
}

export function defenseModal(caseId: string) {
  return { type: 9, data: { custom_id: `defense:${caseId}`, title: '事情の説明・告解',
    components: [{ type: 18, label: 'どんな事情や願いがあった？',
      description: '申し開きや告解の本文は家族に公開し保存します。期限内はAIが裁定し、期限後は記録のみです。',
      component: { type: 4, custom_id: 'explanation', style: 2, required: true, min_length: 1, max_length: 1000 } }] } };
}

export function clearModal(requestedAt: number) {
  return { type: 9, data: { custom_id: `clear:${requestedAt}`, title: '全記録の削除と設定の初期化',
    components: [{ type: 18, label: '実行する場合は「全削除」と入力',
      description: '支出・食事・運動・申し開き・裁定・試練・XP・設定・利用記録を消去し、AIを停止します。取り消せません。完了は公開されます。',
      component: { type: 4, custom_id: 'confirm', style: 1, required: true, min_length: 3, max_length: 3 } }] } };
}
