import { levels } from '@gaasify/contracts/quest';
import type { QuestBoard, QuestNode } from '@gaasify/contracts/quest';
export const tabs = ['すべて', '未達成', '進行中', '期限順'] as const;
export type Tab = typeof tabs[number];

export function questItems(board: QuestBoard, tab: Tab) {
  if (tab === 'すべて') return board.nodes;
  if (tab === '期限順') {
    return board.nodes.filter(n => n.due && n.phase !== 'cancelled' && n.phase !== 'done')
      .sort((a, b) => a.due!.localeCompare(b.due!));
  }
  return board.nodes.filter(n => n.kind === 'quest' && (tab === '進行中'
    ? n.phase === 'active' : n.phase !== 'done' && n.phase !== 'cancelled'));
}

export function questTree(nodes: QuestNode[]) {
  const byId = new Map(nodes.map(n => [n.id, n]));
  const children = new Map<string, QuestNode[]>();
  const roots: QuestNode[] = [];
  for (const node of nodes) {
    if (!node.parentId || !byId.has(node.parentId)) {
      roots.push(node);
      continue;
    }
    const group = children.get(node.parentId) ?? [];
    group.push(node);
    children.set(node.parentId, group);
  }
  roots.sort((a, b) => levels.indexOf(a.kind) - levels.indexOf(b.kind));
  function progress(node: QuestNode): { count: number; done: number } {
    if (node.kind === 'quest') return { count: 1, done: Number(node.phase === 'done') };
    const total = { count: 0, done: 0 };
    for (const child of children.get(node.id) ?? []) {
      if (child.phase === 'cancelled') continue;
      const part = progress(child);
      total.count += part.count;
      total.done += part.done;
    }
    return total;
  }
  return { byId, children, roots, progress };
}

// A list request is answered from the current board, independently of the previous ledger topic.
export function isQuestList(question: string) {
  const query = question.normalize('NFKC');
  return /クエスト|タスク|試練/.test(query) &&
    /残[りっる]|未完了|未達成|未着手|進行中|やること|一覧|リスト|何が|何か|どれ|どんな|いくつ|何件|何個|何本|何の|何だっけ|教えて|ある[？?]|期限|締め切り/.test(query) &&
    !/疲れ|休み|やめ|失敗|迷う|辛い|つらい|提案|作成|追加|登録|新しい|編集|変更|にして|にする|変えて|直して|更新|修正|訂正|削除|取消|完了報告|完了して|達成した|完了した|終わった|完了済み|[をに]完了|[をに]延期/.test(query);
}

export function questAnswer(board: QuestBoard, question: string) {
  const query = question.normalize('NFKC');
  const active = /進行中/.test(query);
  const unstarted = /未着手/.test(query);
  const dueToday = /今日|本日/.test(query) && /期限|締め切り/.test(query);
  const items = questItems(board, active ? '進行中' : '未達成')
    .filter(n => !unstarted || n.phase === 'todo')
    .filter(n => !dueToday || n.due === board.today)
    .sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999') || a.createdAt - b.createdAt);
  const label = (dueToday ? '今日が期限の' : '') + (active ? '進行中の' : unstarted ? '未着手の' : '未完了の') + '試練';
  if (!items.length) {
    const reply = label + 'はないぞ。';
    return { text: reply, reply, expression: 'normal' as const };
  }
  const titles = items.slice(0, 5).map(n => {
    const title = Array.from(n.title.replace(/\s+/g, ' '));
    return title.slice(0, 40).join('') + (title.length > 40 ? '…' : '');
  });
  const count = label + 'は' + items.length + '件だぞ。';
  const list = titles.length === items.length ? '「' + titles.join('」「') + '」だ。' :
    'まずは「' + titles.join('」「') + '」だ。残りはTheiaにあるぞ。';
  const reply = count + (/何件|何個|何本|いくつ/.test(query) ? '' : list);
  return { text: reply, reply, expression: 'normal' as const };
}
