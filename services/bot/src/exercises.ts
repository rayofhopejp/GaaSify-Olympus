import { commitEvent, exerciseEvent } from './muse-events.js';
import { createHash, randomUUID } from 'node:crypto';
import { parseExerciseEstimate, exerciseReward } from '@gaasify/contracts/bot';
import type { BotCommand, BotConfig, ExerciseEstimate } from '@gaasify/contracts/bot';
import type { ExerciseAI, ExerciseRecord, Write } from '@gaasify/ports/bot';
import type { MailBot } from './core.js';
import { quote } from './defense.js';
import { latestWeight } from './weight.js';
import { markActivity } from './measurements.js';
import { occurrence } from './occurrence.js';

type Submission = Extract<BotCommand, { action: 'exercise' }>;
interface Claim {
  id: string;
  token: string;
  expires: number;
  submittedAt: number;
  occurredAt?: number;
  weightKg: number;
  notificationEpoch: number;
}

function active(config: BotConfig, submittedAt: number) {
  return config.monitoringEnabled && config.notificationsEnabled && config.aiEnabled && submittedAt >= config.monitoringSince;
}

export function exerciseCalories(minutes: number, mets: number, weightKg: number) {
  return Math.round(1.05 * mets * weightKg * minutes / 60);
}

export class Exercises {
  constructor(private readonly bot: MailBot) {}

  async submit(command: Submission, ai: ExerciseAI, load: (urls: string[]) => Promise<string[]>): Promise<string> {
    const { store, clock } = this.bot;
    const id = createHash('sha256').update(command.messageId).digest('hex');
    const key = 'EXERCISE#' + id;
    const pending = 'EXERCISEPENDING#' + id;
    const { value: config, revision } = await this.bot.configRecord();
    if (!active(config, command.submittedAt)) return '運動記録は停止中だ。観測・AI・通知の設定を確認してね。';
    const claim: Claim = { id, token: randomUUID(), expires: clock.now() + 120000, submittedAt: command.submittedAt,
      notificationEpoch: config.notificationEpoch, weightKg: await latestWeight(store, command.submittedAt, config.weightKg) };
    const explicit = /^運動日時[:：]\s*([^\r\n]+)/m.exec(command.text);
    const at = explicit && occurrence(explicit[1]!, config.defense, command.submittedAt);
    if (at != null) claim.occurredAt = at;
    const saved = await store.commit([{ key: 'CONFIG', revision }, { key, revision: null }], [
      { key, value: { state: 'pending' } }, { key: pending, value: claim },
    ]);
    if (!saved) return await store.get(key) ? 'この投稿は既に受け付けた。' : '設定が更新された。もう一度試してね。';
    let estimate: ExerciseEstimate | undefined;
    try {
      const images = command.images.length ? await load(command.images) : [];
      if (images.length !== command.images.length) throw new Error('missing_image');
      const input = { text: command.text, images, weightKg: claim.weightKg };
      estimate = await this.bot.evaluate(config, ai.estimateMicros(input), () => ai.exercise(input), parseExerciseEstimate) ?? undefined;
    } catch { /* Retain neither the images nor the provider error. */ }
    return this.finish(claim, estimate);
  }

  private async finish(claim: Claim, estimate?: ExerciseEstimate): Promise<string> {
    const key = 'EXERCISE#' + claim.id;
    const pending = 'EXERCISEPENDING#' + claim.id;
    const { store } = this.bot;
    for (let attempt = 0; attempt < 8; attempt++) {
      const marker = await store.get<Claim>(pending);
      if (!marker || marker.value.token !== claim.token) return 'この投稿の処理は終了した。';
      const { value: config, revision } = await this.bot.configRecord();
      const enabled = active(config, claim.submittedAt) && claim.notificationEpoch === config.notificationEpoch;
      const writes: Write[] = [];
      let event;
      let reply = '運動を記録できなかった。';
      if (enabled && estimate && estimate.minutes !== null && estimate.mets !== null && estimate.score !== null) {
        const kcal = exerciseCalories(estimate.minutes, estimate.mets, claim.weightKg);
        const record: ExerciseRecord = { state: 'done', submittedAt: claim.submittedAt, weightKg: claim.weightKg,
          ...(claim.occurredAt !== undefined ? { occurredAt: claim.occurredAt } : {}),
          minutes: estimate.minutes, mets: estimate.mets, kcal, score: exerciseReward(estimate.minutes, estimate.mets),
          summary: estimate.summary.trim(), message: estimate.message.trim() };
        event = this.record(key, record, config, writes);
        reply = 'おおっ！ 運動の奉告を受け取ったぞ。祝福はチャンネルで確認できる。';
      } else {
        writes.push({ key, value: { state: 'failed', submittedAt: claim.submittedAt } });
        if (enabled) {
          reply = estimate ? '種目と時間や回数が分かる新しい投稿で試してね。' : '運動を推定できなかった。画像・文章とAI予算を確認してね。';
          writes.push(this.bot.exerciseNotice('⚠️ ' + reply, config, { actionRequired: true }));
        }
      }
      const conditions = [{ key: 'CONFIG', revision }, { key, revision: 1 }, { key: pending, revision: marker.revision }];
      if (event) await markActivity(store, this.bot.clock.now(), conditions, writes);
      if (await commitEvent(store, () => this.bot.clock.now(), conditions, writes, event, [pending])) return reply;
    }
    throw new Error('exercise_conflict');
  }

  record(key: string, record: ExerciseRecord, config: BotConfig, writes: Write[]) {
    writes.push({ key, value: { schemaVersion: '2.0', ...record } });
    writes.push(this.bot.exerciseNotice(`**運動の奉告** ${record.summary}・${record.minutes}分・${record.mets} METs\n推定消費 ${record.kcal} kcal\n✨ **神の祝福 ${record.score}/100**\n${quote(record.message)}`,
      config, { score: record.score, text: record.message }));
    return exerciseEvent(key, record.score);
  }

  async recover() {
    for (const { value } of await this.bot.store.query<Claim>('EXERCISEPENDING#')) {
      if (value.expires <= this.bot.clock.now()) await this.finish(value);
    }
  }
}
