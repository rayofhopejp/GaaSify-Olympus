import { poses } from '../../../packages/animation/src/motion.js';
import type { Pose } from '../../../packages/animation/src/motion.js';
import { uuid } from '@gaasify/contracts/chronicle';

export type Kind = 'blessing' | 'quest_completed';
export type VoiceOptions = {
  enabled: boolean;
  blessing: boolean;
  quest_completed: boolean;
  overflow: 'display' | 'reject';
};
export const defaults: VoiceOptions = {
  enabled: false, blessing: true, quest_completed: true, overflow: 'display',
};

export function validOptions(value: unknown): value is VoiceOptions {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(k => !Object.hasOwn(defaults, k) && k !== 'quietStart' && k !== 'quietEnd')) return false;
  const data = value as VoiceOptions;
  return [data.enabled, data.blessing, data.quest_completed].every(v => typeof v === 'boolean') &&
    (data.overflow === 'display' || data.overflow === 'reject');
}

// A closed vocabulary keeps names, amounts and private details out of a public room.
// A sentence can be composed freely from these tokens, but cannot contain a free-form noun.
const words = [
  'ふふん', 'おおっ', 'おお', 'むむっ', 'なぬっ', 'うむ', 'やったな', 'やったぞ', 'よくやったぞ',
  'よくやった', 'よく頑張ったぞ', 'よく頑張った', 'よくできたぞ', 'よくできた', '見事だぞ', '見事だ',
  '見事なのだ', 'さすがだぞ', 'さすがだ', 'すごいぞ', '素晴らしいぞ', '素晴らしい', 'おめでとう',
  'おめでとうなのだ', '我が祝福を受け取るがよい', '我の祝福を受け取るがよい', '祝福を受け取るがよい',
  '我が祝福だ', '我が祝福を授けよう', '我が祝福を授けるぞ', '我が祝福を', '祝福だぞ', '祝福だ',
  '祝福するぞ', '祝福するのだ', '我も嬉しいぞ', '我もうれしいぞ', '我も嬉しいのだ', '我もうれしいのだ',
  '我は嬉しいぞ', '我はうれしいぞ', '我はおぬしを誇りに思うぞ', '我も喜んでおるぞ', '我も喜んでいるぞ',
  'また一歩', '一歩', '願いに近づいたな', '願いに近づいたぞ', '願いが叶ったな', '願いが叶ったぞ',
  'おぬしの願いに近づいたぞ', 'おぬしの願いに近づいたな', 'おぬし', 'うさねこ',
  '試練を成し遂げたか', '試練を成し遂げたな', '試練を成し遂げたぞ', '試練を達成したな',
  '試練を達成したぞ', '試練を達成したか', '試練を完了したな', '試練を完了したぞ',
  '試練達成だぞ', '試練達成だ', '試練達成', '試練完了', '達成したな', '成し遂げたな',
  'おぬしの頑張りに祝福を', 'おぬしの頑張りに我が祝福を', 'その頑張りに祝福を', 'よくぞやった', 'よくぞ成し遂げた',
  'よくぞ成し遂げたな', '試練を乗り越えたな', '試練を乗り越えたぞ', '試練をやり遂げたな', '試練をやり遂げたぞ',
  'おぬしの努力に祝福を', 'おぬしに祝福を', 'おぬしに我が祝福を', 'よくやったのだ', 'やるではないか',
  '祝福を授けるぞ', '祝福を授けよう', '我が祝福を受け取れ', '祝福を', 'おぬしの努力は見事だぞ',
  '我が力で祝おう', '我と一緒に祝おう', 'これからも応援するぞ', 'その調子だぞ', 'その調子だ',
  '今日はゆっくり休むがよい', 'ゆっくり休むがよい', 'おぬしのペースで進むがよい',
].sort((a, b) => b.length - a.length);

function allowed(text: string) {
  if (!text.trim() || Array.from(text).length > 80 || /[^\p{Script=Han}\p{Script=Hiragana}！？、，。!? \u3000]/u.test(text)) return false;
  let rest = text;
  let celebration = false;
  while (rest) {
    const separator = /^[！？、，。!? \u3000]+/u.exec(rest);
    if (separator) {
      rest = rest.slice(separator[0].length);
      continue;
    }
    const word = words.find(v => rest.startsWith(v));
    if (!word) return false;
    if (/祝|達成|完了|成し遂げ|やり遂げ|乗り越え|頑張|やった|できた|近づいた|叶った|見事|すごい|素晴らしい|おめでとう|さすが|誇り|やるではないか/.test(word)) celebration = true;
    rest = rest.slice(word.length);
  }
  return celebration;
}

export function parseLine(raw: unknown) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      Object.keys(raw).some(k => !['clientSpeechId', 'kind', 'text', 'pose', 'expiresInSeconds'].includes(k))) return;
  const { clientSpeechId, kind, text, pose = 'happy', expiresInSeconds = 600 } = raw as Record<string, unknown>;
  if (typeof clientSpeechId !== 'string' || !uuid.test(clientSpeechId) ||
      (kind !== 'blessing' && kind !== 'quest_completed') || typeof text !== 'string' || !allowed(text) ||
      !poses.includes(pose as Pose) || typeof expiresInSeconds !== 'number' || !Number.isInteger(expiresInSeconds) ||
      expiresInSeconds < 60 || expiresInSeconds > 3600) return;
  return { clientSpeechId: clientSpeechId.toLowerCase(), kind: kind as Kind, text, pose: pose as Pose, expiresInSeconds };
}
