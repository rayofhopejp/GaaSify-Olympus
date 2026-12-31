import { createHash, randomUUID } from 'node:crypto';
import type { ChatAddition, ChatEdit, ChatPreview, ChatTarget } from '@gaasify/contracts/chat-edit';
import type { QuestBoard, QuestNode, QuestRequest } from '@gaasify/contracts/quest';
import type { BotStore, Condition } from '@gaasify/ports/bot';
import { amount, categories, group, localTime, scale, zoneOffset } from './model.js';
import type { Edit, Entry, History, Registration } from './model.js';
import { verifiedAmount } from '../../bot/src/amount.js';
import { exerciseCalories } from '../../bot/src/exercises.js';
import { exerciseReward } from '@gaasify/contracts/bot';
import type { Records } from './history.js';

export interface Actor {
  store: BotStore;
  session: string;
  guard: Condition;
}
type Operation = { kind: 'register'; data: Registration; configRevision: number } | { kind: 'record'; data: Edit } | { kind: 'quest'; data: QuestRequest };
type Plan = { id: string; text: string; operation: Operation; expires: number; actorRevision: number };
const keyFor = (actor: Actor) => 'CHATEDIT#' + createHash('sha256').update(actor.session).digest('hex');
const format = (value: string | null) => value || '未設定';
export class EditConflict extends Error {}

export function wantsAddition(question: string) {
  const text = question.normalize('NFKC').trim();
  const request = /(?:記録|登録|追加|入力|保存)(?:を)?(?:して|しといて|お願い|したい|よろしく|$)|(?:記録|家計簿|食事|運動|支出)(?:を|に)?(?:つけて|付けて|つけといて|入れて|残して)/;
  return request.test(text) &&
    !/修正|訂正|変更|編集|直して|更新|取り消|削除|しない|しなくて|しないで|できる[？?]|方法|どうやって|例えば|たとえば|クエスト|試練/.test(text);
}

// Only the current, explicit request can expose bounded candidates to the model.
export async function candidates(records: Records, history: History, question: string) {
  if (/できなかった|できない|失敗|未達成|未完了|できていない|完了していない|しないで|やめたい/.test(question)) return;
  if (!/修正|訂正|変更|編集|直し|変えて|完了|達成|終わ[っり]|済み|終え|更新|にして|にする/.test(question)) return;
  const quest = /試練|クエスト|タスク|完了|達成|終わ[っり]|終え|期限|済み/.test(question);
  const board = quest ? await records.quests.read() : undefined;
  const nodes = board?.nodes.filter(n => n.kind === 'quest' && n.phase !== 'cancelled' && n.phase !== 'done').slice(0, 30) ?? [];
  const kind = /食事|朝食|昼食|夕食|晩ご飯/.test(question) ? 'meal' : /運動|消費カロリー/.test(question) ? 'exercise' :
    /支出|買い物|円|ドル|出前|金額/.test(question) ? 'spend' : undefined;
  const entries = quest ? [] : history.entries.filter(e => !e.excluded && group(e.category) !== 'weight' &&
    (!kind || group(e.category) === kind)).slice(0, 30);
  const targets: ChatTarget[] = board ? nodes.map((n, index) => ({
    target: index + 1, kind: '試練', title: n.title, date: n.due,
    project: board.nodes.find(parent => parent.id === n.parentId)?.title ?? '',
  })) : entries.map((e, index) => ({
    target: index + 1, kind: categories[e.category], title: e.title,
    date: localTime(e.occurredAt ?? e.recordedAt, history.timezone), currency: e.currency,
    value: e.value === null ? null : e.value / scale(e.currency),
  }));
  return { board, nodes, entries, targets };
}

function timestamp(date: string, history: History, now: number) {
  const time = Date.parse(date + 'Z') - zoneOffset(history.timezone);
  if (Number.isFinite(time) && time >= 0 && time <= now && localTime(time, history.timezone) === date) return time;
}

function storedValue(value: number, currency: string) {
  const number = Math.round(value * scale(currency));
  if (number > 100000000000 || (currency === 'kcal' && number > 100000) ||
      Math.abs(number / scale(currency) - value) > 0.000001) return;
  return number;
}

function addRecord(addition: ChatAddition, history: History, id: string, now: number,
  context: { question: string; weightKg: number; configRevision: number }) {
  const { category, currency, date, minutes, mets } = addition;
  const title = addition.title.trim();
  const explanation = addition.explanation?.trim() ?? '';
  const calories = category === 'meal' || category === 'exercise';
  if (!title || /[\r\n]/.test(title) || calories !== (currency === 'kcal') || (calories && title.length > 60) ||
      (explanation && !context.question.includes(explanation))) return;
  const occurredAt = date === null ? now : timestamp(date, history, now);
  if (occurredAt === undefined) return;
  let value = addition.value === null ? undefined : storedValue(addition.value, currency);
  let exercise: Registration['exercise'];
  if (category === 'exercise') {
    if (minutes === null || mets === null || addition.value !== null || explanation) return;
    exercise = { minutes, mets };
    value = exerciseCalories(minutes, mets, context.weightKg);
  } else if (minutes !== null || mets !== null) return;
  if (value === undefined || (calories && value > 100000)) return;
  if (!calories) {
    const amount = currency === 'JPY' ? { amountJPY: value } : { amountJPY: null, foreignAmount: { currency, minorUnits: value } };
    if (!value || !explanation || !verifiedAmount(context.question, amount)) return;
  }
  const record: Edit = { schemaVersion: '2.0', operation: id, id: '', revision: 0, epoch: history.epoch,
    category, currency, excluded: null, occurredAt, title, value, note: '' };
  const details = exercise ? `${exercise.minutes}分 · ${exercise.mets} METs · ${context.weightKg} kg · 祝福 ${exerciseReward(exercise.minutes, exercise.mets)}点` : '';
  const text = ['新規登録 · ' + categories[category], localTime(occurredAt, history.timezone), title, amount(value, currency), details,
    explanation && '申し開き（公開） ' + explanation, '確定すると公開通知・裁定の対象になります。'].filter(Boolean).join('\n');
  const data: Registration = { record, explanation, ...(exercise ? { exercise } : {}) };
  return { text, operation: { kind: 'register', data, configRevision: context.configRevision } as const };
}

function editRecord(entry: Entry, history: History, edit: ChatEdit, id: string, now: number) {
  const { title, value, note, date, report } = edit;
  if (report !== null || title !== null && !title.trim()) return;
  const { category, currency, excluded, occurredAt } = entry;
  const time = date === null ? occurredAt : timestamp(date, history, now);
  const number = value === null ? entry.value : storedValue(value, currency);
  if (time === undefined || number === undefined) return;
  const data: Edit = { schemaVersion: '2.0', operation: id, id: entry.id, revision: entry.revision, epoch: history.epoch,
    category, currency, excluded, occurredAt: time, value: number, title: title?.trim() ?? entry.title, note: note ?? entry.note };
  const changes: string[] = [];
  if (entry.title !== data.title) changes.push('内容 ' + format(entry.title) + ' → ' + data.title);
  if (entry.value !== number) changes.push(amount(entry.value, currency) + ' → ' + amount(number, currency));
  if (entry.note !== data.note) changes.push('メモ ' + format(entry.note) + ' → ' + format(data.note));
  if (time !== occurredAt) changes.push('日時 ' + (occurredAt === null ? '不明' : localTime(occurredAt, history.timezone)) + ' → ' + date);
  if (!changes.length) return;
  const text = [categories[category] + ' · ' + localTime(occurredAt ?? entry.recordedAt, history.timezone) + ' · ' + entry.title, ...changes].join('\n');
  return { text, operation: { kind: 'record', data } as const };
}

function editQuest(node: QuestNode, board: QuestBoard, edit: ChatEdit, id: string) {
  const { title, note, value, date, report } = edit;
  const base = { schemaVersion: '2.0' as const, id: node.id, operation: id.replaceAll('-', ''), epoch: board.epoch, revision: board.revision };
  if (node.phase === 'done' || node.phase === 'cancelled' || value !== null || title !== null && !title.trim()) return;
  const project = board.nodes.find(n => n.id === node.parentId);
  const goal = board.nodes.find(n => n.id === project?.parentId);
  const heading = [goal?.title, project?.title, node.title].filter(Boolean).join(' / ');
  if (edit.type === 'complete') {
    if (!report?.trim() || title !== null || note !== null || date !== null) return;
    const shared = [node, project, goal].every(n => !n || n.visibility === 'public');
    const data: QuestRequest = { ...base, action: 'complete', report: report.trim() };
    const text = [heading, '完了報告 · +' + node.xp + ' XP · ' + (shared ? '家族に公開' : '本人のみ'), data.report].join('\n');
    return { text, operation: { kind: 'quest', data } as const };
  }
  if (report !== null || date !== null && (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date)) return;
  const draft = { kind: node.kind, parentId: node.parentId, due: date ?? node.due, phase: node.phase,
    visibility: node.visibility, repeat: node.repeat, xp: node.xp, title: title?.trim() ?? node.title, description: note ?? node.description };
  const changes: string[] = [];
  if (draft.title !== node.title) changes.push('タイトル ' + node.title + ' → ' + draft.title);
  if (draft.description !== node.description) changes.push('説明 ' + format(node.description) + ' → ' + format(draft.description));
  if (draft.due !== node.due) changes.push('期限 ' + format(node.due) + ' → ' + draft.due);
  if (!changes.length) return;
  const data: QuestRequest = { ...base, action: 'save', draft, origin: 'manual' };
  return { text: [heading, ...changes].join('\n'), operation: { kind: 'quest', data } as const };
}

export async function discard(actor: Actor, id?: unknown) {
  const key = keyFor(actor);
  const row = await actor.store.get<Plan>(key);
  if (!row || id !== undefined && row.value.id !== id) return;
  if (!await actor.store.commit([actor.guard, { key, revision: row.revision }], [], [key])) throw new EditConflict();
}

function editPlan(choices: NonNullable<Awaited<ReturnType<typeof candidates>>>, edit: ChatEdit, history: History, id: string, now: number) {
  const entry = choices.entries[edit.target - 1];
  const node = choices.nodes[edit.target - 1];
  if (edit.type === 'record' && entry) return editRecord(entry, history, edit, id, now);
  if (edit.type !== 'record' && node && choices.board) return editQuest(node, choices.board, edit, id);
}

export async function propose(actor: Actor, history: History, choices: Awaited<ReturnType<typeof candidates>>,
  change: ChatEdit | ChatAddition, now: number, context: { question: string; weightKg: number; configRevision: number }): Promise<ChatPreview | undefined> {
  const id = randomUUID();
  const plan = 'category' in change ? addRecord(change, history, id, now, context) :
    choices && editPlan(choices, change, history, id, now);
  if (!plan) return;
  const key = keyFor(actor);
  const previous = await actor.store.get(key);
  const expires = now + 120000;
  const saved = await actor.store.commit([actor.guard, { key, revision: previous?.revision ?? null }],
    [{ key, value: { ...plan, id, expires, actorRevision: actor.guard.revision }, ttl: Math.ceil(expires / 1000) }]);
  if (!saved) return;
  return { id, text: plan.text };
}

export async function confirmEdit(records: Records, actor: Actor, id: unknown, now: number) {
  const key = keyFor(actor);
  const row = await actor.store.get<Plan>(key);
  if (!row || row.value.id !== id || row.value.expires <= now || row.value.actorRevision !== actor.guard.revision) throw new EditConflict();
  const { operation } = row.value;
  if (!await actor.store.commit([actor.guard, { key, revision: row.revision }], [], [key])) throw new EditConflict();
  if (operation.kind === 'register') {
    await records.register(operation.data, operation.configRevision);
    return '年代記に残したぞ。通知はチャンネルで確認できる。';
  }
  if (operation.kind === 'record') {
    await records.save(operation.data);
    return '年代記を訂正したぞ。';
  }
  const result = await records.quests.change(operation.data);
  return result.blessing ? result.blessing + ' +' + result.xp + ' XP' : '試練を更新したぞ。';
}
