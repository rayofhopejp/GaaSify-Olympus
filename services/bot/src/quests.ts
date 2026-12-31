import { commitEvent } from './muse-events.js';
import type { JournalEvent } from './muse-events.js';
import { randomBytes, createHash } from 'node:crypto';
import { Ajv2020 } from 'ajv/dist/2020.js';
import schema from '../../../packages/contracts/schemas/v2/quest.schema.json' with { type: 'json' };
import { levels, xpPerLevel } from '@gaasify/contracts/quest';
import type { Change, Draft, QuestBoard, QuestCommand, QuestNode, QuestRequest } from '@gaasify/contracts/quest';
import type { Condition, StoreChange, Write } from '@gaasify/ports/bot';
import type { MailBot } from './core.js';
import { lines } from '@gaasify/contracts/persona';
import { minutes, offset } from './defense.js';

const valid = new Ajv2020({ strict: true }).compile<QuestRequest>(schema);
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const id = () => randomBytes(16).toString('hex');
const nodeKey = (id: string) => 'QUEST#' + id;
const settingsKey = 'QUESTMETA';
const defaults = { notifications: true, morning: false, epoch: 0, lastMorning: '' };
type Settings = typeof defaults;
type Result = { id: string; blessing?: string; xp?: number };
type Receipt = { hash: string; result: Result };
type Plan = { writes: Write[]; result: Result };
export class QuestConflict extends Error {}
export class InvalidQuest extends Error {}
const blessing = lines.happy + ' 我もうれしいぞ！';
const date = (time: number) => new Date(time).toISOString().slice(0, 10);
const todayAt = (now: number, zone: number) => date(now + zone);
const clean = (value: string) => value.replace(/[\r\n\u0000-\u001f]/g, ' ').replace(/[@<>]/g, ' ').trim();

function nextDate(node: QuestNode, today: string) {
  const start = node.due ?? today;
  const time = Date.parse(start + 'T00:00:00Z');
  if (node.repeat !== 'monthly') return date(time + (node.repeat === 'daily' ? 1 : 7) * 86400000);
  const next = new Date(time);
  next.setUTCDate(1);
  next.setUTCMonth(next.getUTCMonth() + 1);
  const end = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, 0)).getUTCDate();
  next.setUTCDate(Math.min(node.anchorDay ?? new Date(time).getUTCDate(), end));
  return date(next.getTime());
}

function visible(node: QuestNode, byId: Map<string, QuestNode>): boolean {
  if (node.visibility !== 'public') return false;
  if (!node.parentId) return true;
  const parent = byId.get(node.parentId);
  return !!parent && visible(parent, byId);
}

type LedgerNode = QuestNode & { archived?: true };

function board(ledger: LedgerNode[], revision: number, settings: Settings, now: number, config: Awaited<ReturnType<MailBot['config']>>): QuestBoard {
  const xp = ledger.reduce((total, n) => total + (n.phase === 'done' ? n.xp : 0), 0);
  const nodes = ledger.filter(n => !n.archived);
  return { nodes, revision, epoch: config.clearedAt ?? 0, timezone: config.defense.timezone,
    today: todayAt(now, offset(config.defense)), wake: config.defense.start, notifications: settings.notifications,
    morning: settings.morning, xp, level: 1 + Math.floor(xp / xpPerLevel) };
}

export function validateQuestParent(draft: Draft, parent?: QuestNode) {
  if (draft.parentId && (!parent || levels.indexOf(parent.kind) !== levels.indexOf(draft.kind) - 1)) throw new InvalidQuest();
  if (draft.due && (!Number.isFinite(Date.parse(draft.due)) || date(Date.parse(draft.due)) !== draft.due ||
      draft.due < '1970-01-01' || draft.due > '9998-12-31')) throw new InvalidQuest();
  if (draft.kind !== 'quest' && draft.repeat !== 'none') throw new InvalidQuest();
}

function saveNode(change: Extract<Change, { action: 'save' }>, current: QuestNode | undefined,
  byId: Map<string, QuestNode>, now: number): QuestNode {
  const { draft } = change;
  const parent = draft.parentId && byId.get(draft.parentId);
  validateQuestParent(draft, parent || undefined);
  if (draft.kind !== 'quest' && change.origin === 'ai') throw new InvalidQuest();
  if (current && current.kind !== draft.kind) throw new QuestConflict();
  if (current?.phase === 'done') {
    if (draft.xp !== current.xp || draft.repeat !== current.repeat || draft.phase !== 'active') throw new QuestConflict();
    return { ...current, title: draft.title.trim(), description: draft.description.trim(), due: draft.due,
      parentId: draft.parentId, visibility: draft.visibility, edited: true };
  }
  const title = draft.title.trim();
  if (!title) throw new InvalidQuest();
  const anchorDay = draft.repeat === 'monthly' && draft.due
    ? current?.due === draft.due && current.anchorDay ? current.anchorDay : Number(draft.due.slice(-2)) : null;
  return { ...draft, title, description: draft.description.trim(), id: current?.id ?? id(), createdAt: current?.createdAt ?? now,
    completedAt: null, report: '', origin: current?.origin ?? change.origin, successor: null, completion: null, edited: !!current, anchorDay };
}

type StoredQuest = LedgerNode | (Omit<QuestNode, 'kind'> & { kind: 'milestone' });

// Project the former hierarchy on read. A subsequent edit stores the direct project link.
function currentHierarchy(stored: (StoredQuest | { deleted: true })[]): LedgerNode[] {
  const remaining = stored.filter((node): node is StoredQuest => !('deleted' in node));
  const byId = new Map(remaining.map(node => [node.id, node]));
  const nodes: LedgerNode[] = [];
  for (const node of remaining) {
    if (node.kind === 'milestone') continue;
    const parent = node.parentId && byId.get(node.parentId);
    if (parent && parent.kind === 'milestone') {
      const project = parent.parentId && byId.get(parent.parentId);
      nodes.push({ ...node, parentId: project && project.kind === 'project' ? project.id : null,
        visibility: parent.visibility === 'private' ? 'private' : node.visibility });
    } else nodes.push(node);
  }
  return nodes;
}

export class Quests {
  constructor(private readonly bot: MailBot) {}

  private async snapshot() {
    const store = this.bot.store;
    const [config, meta, items] = await Promise.all([
      this.bot.configRecord(), store.get<Settings>(settingsKey), store.query<StoredQuest | { deleted: true }>('QUEST#'),
    ]);
    if ((await store.get(settingsKey))?.revision !== meta?.revision) throw new QuestConflict();
    const nodes = currentHierarchy(items.map(item => item.value)).sort((a, b) => b.createdAt - a.createdAt);
    const settings = meta?.value ?? defaults;
    const revision = meta?.revision ?? 0;
    const now = this.bot.clock.now();
    const current = board(nodes, revision, settings, now, config.value);
    const byId = new Map(current.nodes.map(n => [n.id, n]));
    return { config, settings, revision, now, byId, current, ledger: nodes };
  }

  private publicLedger(ledger: LedgerNode[]) {
    const byId = new Map(ledger.map(node => [node.id, node]));
    return ledger.filter(node => visible(node, byId)).map(node => {
      const successor = node.successor && byId.get(node.successor);
      return successor && visible(successor, byId) ? node : { ...node, successor: null };
    });
  }

  async read(owner = true) {
    const { current, ledger, settings, now, config } = await this.snapshot();
    if (owner) return current;
    return board(this.publicLedger(ledger), current.revision, settings, now, config.value);
  }

  async publicCompletedIds() {
    const { ledger } = await this.snapshot();
    return new Set(this.publicLedger(ledger).filter(n => n.phase === 'done').map(n => n.id));
  }

  async publicDeletion(id: string) {
    const { current, byId } = await this.snapshot();
    const node = byId.get(id);
    if (!node || !visible(node, byId)) return;
    const children = current.nodes.filter(n => n.parentId === id);
    const successor = node.successor && byId.get(node.successor);
    if (children.some(n => !visible(n, byId)) || (successor && !visible(successor, byId))) return;
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    return { node, parent, hasChildren: children.length > 0, successor, revision: current.revision, epoch: current.epoch };
  }

  async change(raw: unknown, approve?: (result: Result) => StoreChange): Promise<Result> {
    if (!valid(raw)) throw new InvalidQuest();
    const { operation, epoch, revision, ...change } = raw;
    const store = this.bot.store;
    const key = 'QUESTOP#' + operation;
    const hash = digest(JSON.stringify([epoch, change]));
    const existing = await store.get<Receipt>(key);
    if (existing) {
      if (existing.value.hash !== hash) throw new QuestConflict();
      return { id: existing.value.result.id };
    }
    const snap = await this.snapshot();
    if (snap.current.epoch !== epoch || snap.revision !== revision) throw new QuestConflict();
    const { byId, now, config, settings } = snap;
    const conditions: Condition[] = [{ key: 'CONFIG', revision: config.revision },
      { key: settingsKey, revision: revision || null }, { key, revision: null }];
    const plan: Plan = { writes: [], result: { id: '' } };
    let next = settings;
    let event: JournalEvent | undefined;
    if (change.action === 'settings') {
      const describe = (s: Settings) => '通知 ' + (s.notifications ? 'ON' : 'OFF') + ' / 朝の提案 ' + (s.morning ? 'ON' : 'OFF');
      next = { ...settings, notifications: change.notifications, morning: change.morning,
        epoch: settings.epoch + Number(settings.notifications && !change.notifications) };
      if (describe(next) !== describe(settings)) {
        plan.writes.push({ key: 'QUESTAUDIT#' + operation, value: { at: now, before: settings, after: next } });
      }
    } else {
      const current = change.id ? byId.get(change.id) : undefined;
      if (change.id && !current) throw new QuestConflict();
      const node = change.action === 'save' ? saveNode(change, current, byId, now) : current!;
      plan.result.id = node.id;
      const wasDone = current?.phase === 'done';
      if (change.action === 'complete') {
        if (node.kind !== 'quest' || node.phase === 'done' || node.phase === 'cancelled') throw new QuestConflict();
        node.phase = 'done';
        node.completion = operation;
        node.completedAt = now;
        node.report = change.report.trim();
        plan.result = { id: node.id, blessing, xp: node.xp };
        if (node.repeat !== 'none') {
          if (node.repeat === 'monthly' && !node.anchorDay) node.anchorDay = Number(snap.current.today.slice(-2));
          const successor: QuestNode = { ...node, id: id(), createdAt: now, completedAt: null, phase: 'todo',
            report: '', origin: 'repeat', due: nextDate(node, snap.current.today), successor: null, completion: null, edited: false };
          node.successor = successor.id;
          plan.writes.push({ key: nodeKey(successor.id), value: successor });
        }
        const published = visible(node, byId);
        if (published) event = { type: 'quest_completed', title: '試練の達成', questId: node.id, pose: 'happy' };
        if (settings.notifications && config.value.notificationsEnabled && published) {
          const content = `**試練の達成 · 祝福**\n${clean(node.title)} · +${node.xp} XP\n${clean(node.report)}\n${blessing}`;
          plan.writes.push(this.bot.questNotice(content, config.value, node.id, settings.epoch, blessing, operation));
        }
      } else if (change.action === 'reopen' || change.action === 'delete') {
        if (change.action === 'reopen' && node.phase !== 'done') throw new QuestConflict();
        if (node.successor) {
          const nextNode = byId.get(node.successor);
          if (!nextNode || nextNode.phase !== 'todo' || nextNode.origin !== 'repeat' || nextNode.edited) throw new QuestConflict();
          plan.writes.push({ key: nodeKey(nextNode.id), value: { deleted: true } });
          node.successor = null;
        }
        if (change.action === 'reopen') {
          node.completedAt = null;
          node.completion = null;
          node.report = '';
          node.phase = 'active';
        }
        if (change.action === 'delete') {
          if (snap.current.nodes.some(n => n.parentId === node.id)) throw new QuestConflict();
          const predecessor = snap.current.nodes.find(n => n.successor === node.id);
          if (predecessor) plan.writes.push({ key: nodeKey(predecessor.id), value: { ...predecessor, successor: null } });
          // Keep historical completions and the ancestors that govern their visibility.
          const preserve = wasDone || snap.ledger.some(n => n.archived && n.parentId === node.id);
          plan.writes.push({ key: nodeKey(node.id), value: preserve ? { ...node, archived: true } : { deleted: true } });
        }
      }
      if (change.action !== 'delete') plan.writes.push({ key: nodeKey(node.id), value: node });
      const delta = change.action === 'complete' ? node.xp : change.action === 'reopen' ? -node.xp : 0;
      if (delta) plan.writes.push({ key: 'QUESTXP#' + operation, value: { id: node.id, at: now, delta } });
      for (const { key: item } of plan.writes) {
        if (!item.startsWith('QUEST#')) continue;
        conditions.push({ key: item, revision: (await store.get(item))?.revision ?? null });
      }
    }
    plan.writes.push({ key: settingsKey, value: next }, { key, value: { hash, result: plan.result } });
    if (!await commitEvent(store, () => this.bot.clock.now(), conditions, plan.writes, event, [],
      approve ? [approve(plan.result)] : [])) {
      const replay = await store.get<Receipt>(key);
      if (replay?.value.hash === hash) return { id: replay.value.result.id };
      throw new QuestConflict();
    }
    return plan.result;
  }

  async discord(command: QuestCommand, interactionId: string, submittedAt: number) {
    const current = await this.read();
    if (submittedAt <= current.epoch) throw new QuestConflict();
    if (command.action === 'quest-list') {
      const open = current.nodes.filter(n => n.kind === 'quest' && n.phase !== 'done' && n.phase !== 'cancelled');
      const list = open.slice(0, 10).map(n => `${n.id} · ${n.title}`).join('\n');
      return (list || '未完了の試練はないぞ。') + (open.length > 10 ? '\n残りはTheiaにあるぞ。' : '');
    }
    if (command.action === 'quest-add' && command.projectId &&
        !current.nodes.some(n => n.kind === 'project' && n.id === command.projectId && n.phase !== 'cancelled')) {
      throw new InvalidQuest();
    }
    const change: Change = command.action === 'quest-add'
      ? { action: 'save', origin: 'manual', id: null, draft: { kind: 'quest', title: command.title, description: '',
        parentId: command.projectId ?? null, due: null, phase: 'todo', visibility: command.private ? 'private' : 'public', repeat: 'none', xp: 10 } }
      : { action: 'complete', id: command.id, report: command.report };
    const result = await this.change({ ...change, schemaVersion: '2.0', operation: digest('discord:' + interactionId).slice(0, 32),
      epoch: current.epoch, revision: current.revision });
    return result.blessing ? `${result.blessing} +${result.xp} XP` : `試練を登録したぞ。ID ${result.id}`;
  }

  async morning() {
    const meta = await this.bot.store.get<Settings>(settingsKey);
    if (!meta?.value.morning || !meta.value.notifications) return;
    const { config, current, byId, settings, now, revision } = await this.snapshot();
    if (!config.value.notificationsEnabled || !settings.notifications || !settings.morning || settings.lastMorning === current.today) return;
    const local = new Date(now + offset(config.value.defense)).toISOString().slice(11, 16);
    const sinceWake = (minutes(local) - minutes(current.wake) + 1440) % 1440;
    if (sinceWake >= 60) return;
    const candidate = current.nodes.filter(n => n.kind === 'quest' && ['todo', 'active'].includes(n.phase) &&
      visible(n, byId) && (!n.due || n.due <= current.today)).sort((a, b) =>
      (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.createdAt - b.createdAt)[0];
    if (!candidate) return;
    const text = 'ふふん！ 今日の一歩はどうだ？ 休むのもよいぞ。';
    const notice = this.bot.questNotice(`**朝の神託 · 試練の提案**\n${clean(candidate.title)}\n${text}`,
      config.value, candidate.id, settings.epoch, text, null);
    await this.bot.store.commit([{ key: 'CONFIG', revision: config.revision }, { key: settingsKey, revision }],
      [{ key: settingsKey, value: { ...settings, lastMorning: current.today } }, notice]);
  }

  async deliverable(id: string, epoch: number, completion: string | null) {
    const { settings, byId } = await this.snapshot();
    const node = byId.get(id);
    return settings.notifications && settings.epoch === epoch && !!node && visible(node, byId) &&
      (completion === null ? settings.morning && ['active', 'todo'].includes(node.phase) : node.phase === 'done' && node.completion === completion);
  }
}
