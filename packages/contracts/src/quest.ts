export const levels = ['goal', 'project', 'quest'] as const;
export type Level = typeof levels[number];
export type Phase = 'todo' | 'active' | 'done' | 'postponed' | 'cancelled';
export type Repeat = 'none' | 'daily' | 'weekly' | 'monthly';
export type Origin = 'manual' | 'ai' | 'repeat';
export interface Proposal { title: string; description: string }
export interface Draft extends Proposal {
  kind: Level;
  parentId: string | null;
  due: string | null;
  phase: Exclude<Phase, 'done'>;
  visibility: 'public' | 'private';
  repeat: Repeat;
  xp: number;
}
export interface QuestNode extends Omit<Draft, 'phase'> {
  id: string;
  phase: Phase;
  createdAt: number;
  completedAt: number | null;
  report: string;
  origin: Origin;
  successor: string | null;
  completion: string | null;
  edited: boolean;
  anchorDay: number | null;
}
export type Change =
  | { action: 'save'; id: string | null; draft: Draft; origin: 'manual' | 'ai' }
  | { action: 'complete'; id: string; report: string }
  | { action: 'reopen' | 'delete'; id: string }
  | { action: 'settings'; notifications: boolean; morning: boolean };
export type QuestRequest = Change & { schemaVersion: '2.0'; operation: string; epoch: number; revision: number };
export interface QuestBoard {
  epoch: number;
  revision: number;
  nodes: QuestNode[];
  today: string;
  timezone: string;
  wake: string;
  notifications: boolean;
  morning: boolean;
  xp: number;
  level: number;
}
export const xpPerLevel = 100;

export type QuestCommand =
  | { action: 'quest-add'; title: string; private: boolean; projectId?: string }
  | { action: 'quest-done'; id: string; report: string }
  | { action: 'quest-list' };
