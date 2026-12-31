import { dailyCalories, localDate, localTime, range, totals } from './model.js';
import type { Entry, History, Score } from './model.js';
import { publicRecord } from './muse-records.js';

export const hospitalTarget = 2000;
const day = 86400000;

function byDate(history: History, entries: Entry[]) {
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    if (entry.excluded || entry.visibility === 'private') continue;
    const date = localDate(entry, history);
    const group = groups.get(date) ?? [];
    group.push(entry);
    groups.set(date, group);
  }
  return groups;
}

export function mealStatistics(history: History, entries: Entry[], scores: Score[]) {
  const meals = entries.filter(e => e.category === 'meal' && e.visibility !== 'private');
  const daily = dailyCalories(meals, 'kcal', history);
  let targetDays = 0;
  for (const records of byDate(history, meals).values()) {
    const { value, missing } = totals(records, 'kcal');
    if (value !== null && !missing && value <= hospitalTarget) targetDays++;
  }
  return { recordedDays: daily.recordedDays, averageKcal: daily.value, targetDays,
    achievedDays: scores.filter(s => !s.excluded && s.source === 'day' && s.outcome === 'reward').length };
}

function reportDay(date: string, entries: Entry[], history: History) {
  const meals = [];
  const exercise = [];
  const weights = [];
  const ordered = [...entries].sort((a, b) => (a.occurredAt ?? a.recordedAt) - (b.occurredAt ?? b.recordedAt));
  for (const entry of ordered) {
    const record = publicRecord(entry);
    const stamp = localTime(entry.occurredAt ?? entry.recordedAt, history.timezone);
    const time = (stamp.slice(0, 10) === date ? '' : '翌') + stamp.slice(11, 16);
    if (entry.category === 'meal') {
      meals.push({ time, title: record?.type === 'meal' ? record.summary : '', kcal: entry.value });
    } else if (entry.category === 'exercise') {
      exercise.push({ time, title: record?.type === 'exercise' ? record.summary : '', minutes: entry.exercise?.minutes ?? null, kcal: entry.value });
    } else if (record?.type === 'weight') {
      weights.push({ time, kg: record.weightKg });
    }
  }
  const total = totals(entries, 'kcal');
  return { date, meals, exercise, weights, kcal: total.value, partial: total.missing > 0,
    difference: total.value === null || total.missing ? null : total.value - hospitalTarget };
}

export type ReportDay = ReturnType<typeof reportDay>;
export function reportPages(history: History, entries: Entry[], from: string, to: string) {
  const groups = byDate(history, entries);
  const pages: ReportDay[][] = [];
  const split = range('custom', from, to).days > 7;
  for (let at = Date.parse(from); at <= Date.parse(to); at += day) {
    const date = new Date(at).toISOString().slice(0, 10);
    if (!pages.length || (split && new Date(at).getUTCDay() === 1)) pages.push([]);
    pages.at(-1)!.push(reportDay(date, groups.get(date) ?? [], history));
  }
  return pages;
}
