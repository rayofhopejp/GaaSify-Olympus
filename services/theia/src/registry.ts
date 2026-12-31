import { randomUUID } from 'node:crypto';
import type { BotStore, Condition, RecordValue, StoreChange, Write } from '@gaasify/ports/bot';
import { MailBot } from '../../bot/src/core.js';
import { Conflict, InvalidEdit } from './history.js';
import { object, ProposalError } from './muse-validation.js';
import { aiKey, boxKey, check, chunks, code, description, digest, emptyDescription, field, flag, identifier, imageData,
  itemKey, marked, photo, photoKey, sequenceKey, visibility, workKey } from './registry-data.js';
import type { Container, Move, Photo, Thing } from './registry-data.js';
import symbols from './registry-icons.json' with { type: 'json' };

type Access = 'owner' | 'family' | 'muse';
type Actor = { store: BotStore; guard: Condition };
const emojis = Object.keys(symbols);
const colors = ['#9545df', '#207cca', '#e9a812', '#24925e', '#ef6738', '#5c59c5', '#11a1ac', '#d53368'];
const condition = (row: RecordValue<unknown>) => ({ key: row.key, revision: row.revision });
const membershipKey = (container: string) => 'BOXMEMBERS#' + container;
const norm = (text: string) => text.normalize('NFKC').toLowerCase().replace(/[ァ-ヶ]/g, c => String.fromCharCode(c.charCodeAt(0) - 96));
const synonyms = [['カード', 'クレカ', 'クレジット', 'キャッシュカード', '銀行カード'], ['封筒', '郵便', '手紙'], ['鍵', 'かぎ', 'キー']];
const searchTerms = (query: string) => norm(query)
  .replace(/(を探して|はどこ|どこにある|を見つけて|ですか|かな|[？?。])/g, '')
  .replace(/(銀色|青色|赤色|銀行|書類|封筒|カード|鍵)(?:の|を|が|は)/g, '$1 ')
  .split(/[\s、]+/).filter(Boolean);

function rank(thing: Thing, box: Container | undefined, query: string, feedback?: string) {
  const fields = [
    ['名前', thing.name, 10], ['タグ', thing.tags.join(' '), 8], ['検索語', thing.keywords.join(' '), 7],
    ['キャプション', thing.caption, 5], ['メモ', thing.memo, 3],
    ['保管場所', [thing.place, thing.position, box?.code, box?.emoji, box?.place, box?.nickname].join(' '), 6],
  ] as const;
  const reasons = new Set<string>();
  let score = 0;
  for (const term of searchTerms(query)) {
    const group = synonyms.find(words => words.some(word => norm(word) === term));
    for (const [label, value, weight] of fields) {
      const normalized = norm(value);
      if (normalized.includes(term)) {
        reasons.add(label);
        score += weight;
      } else if (group?.some(word => normalized.includes(norm(word)))) {
        reasons.add(label + 'の言い換え');
        score += weight / 2;
      }
    }
  }
  if (query && !score) return null;
  if (feedback === 'wrong') return null;
  if (feedback === 'correct') { score += 50; reasons.add('前回の一致'); }
  if (thing.missing) { score -= 100; reasons.add('前回は見つからず'); }
  return { score, reasons: [...reasons] };
}

export class Registry {
  constructor(readonly store: BotStore, readonly now = Date.now) {}
  async nextBox() {
    const count = await this.store.get<number>(sequenceKey);
    const number = (count?.value ?? 0) + 1;
    const index = number - 1;
    const box: Container = { code: 'C-' + String(number).padStart(2, '0'), emoji: emojis[index % emojis.length]!,
      color: colors[(index + Math.floor(index / emojis.length)) % colors.length]!, nickname: '', place: '', note: '',
      archived: false, confirmedAt: null, photo: null };
    return { box, number, revision: count?.revision ?? null };
  }
  feedbackKey(id: string, query: string) {
    return 'FIND#' + digest(norm(query)) + '#' + id;
  }
  async config() {
    return new MailBot(this.store, { now: this.now }).configRecord();
  }

  async search(params: URLSearchParams, access: Access, photos = false) {
    const query = field(params.get('q') ?? '', 120);
    const pending = params.get('pending');
    check(pending === null || pending === 'true' || pending === 'false');
    const offset = params.get('offset') ?? '0';
    check(/^\d{1,7}$/.test(offset));
    const [config, boxes, items, ai] = await Promise.all([this.config(), this.store.query<Container>('BOX#'),
      this.store.query<Thing>('THING#'), this.store.get<boolean>(aiKey)]);
    const byCode = new Map(boxes.map(b => [b.value.code, b.value]));
    const blockedBy = !ai?.value ? 'registry_ai' : !config.value.monitoringEnabled ? 'monitoring' :
      !config.value.aiEnabled ? 'ai' : null;
    const feedback = access === 'muse' && query ? await this.store.query<string>('FIND#' + digest(norm(query)) + '#') : [];
    const seen = new Map(feedback.map(f => [f.key, f.value]));
    const results = items.flatMap(({ value, revision }) => {
      if (access === 'family' && (!value.publicCaption || pending !== null)) return [];
      if (pending === 'true' && !value.pending) return [];
      const box = value.container ? byCode.get(value.container) : undefined;
      const location = box ? { code: box.code, emoji: box.emoji, color: box.color } : null;
      const thing = access === 'family' ? { ...value, memo: value.publicMemo ? value.memo : '', position: '', place: '', tags: [], keywords: [],
        photos: value.publicPhotos ? value.photos : [] } : value;
      const searchable = access === 'family' && box ? { ...box, nickname: '', place: '' } : box;
      const result = rank(thing, searchable, query, seen.get(this.feedbackKey(value.id, query)));
      if (!result) return [];
      const visible = { id: value.id, name: value.name, caption: value.caption, container: location,
        photos: access === 'muse' && !photos ? [] : thing.photos };
      const fields = access === 'owner' ? { ...thing, revision } : access === 'family' ? { memo: thing.memo } :
        { pending: value.pending, memo: value.memo, position: value.position, tags: value.tags, state: value.state };
      return [{ ...fields, ...visible, ...(access !== 'family' && value.state === 'queued' && blockedBy ? { blockedBy } : {}),
        confirmedAt: access === 'family' ? null : value.confirmedAt,
        missing: access !== 'family' && value.missing, place: access === 'family' ? '' : value.place || box?.place || '',
        ...(access === 'owner' ? { ownPlace: value.place } : {}),
        ...result }];
    }).sort((a, b) => b.score - a.score || (b.confirmedAt ?? 0) - (a.confirmedAt ?? 0) || a.id.localeCompare(b.id));
    const latest = await this.config();
    if (latest.revision !== config.revision) throw new Conflict();
    if (access === 'muse') {
      const start = Number(offset);
      return { candidates: results.slice(start, start + 20), nextOffset: results.length > start + 20 ? start + 20 : null };
    }
    const counts = new Map<string, number>();
    for (const { value } of items) if (value.container) counts.set(value.container, (counts.get(value.container) ?? 0) + 1);
    return { items: results, ...(access === 'owner' ? { boxes: boxes.map(b => ({ ...b.value, revision: b.revision, count: counts.get(b.value.code) ?? 0 })),
      ai: !!ai?.value, aiRevision: ai?.revision ?? 0, epoch: config.value.clearedAt ?? 0 } : {}) };
  }

  async image(id: string, target: string, access: Access, full: boolean) {
    const key = target.startsWith('C-') ? boxKey(code(target)) : itemKey(identifier(target));
    const allowed = async () => {
      const row = await this.store.get<Thing | Container>(key);
      if (!row) return false;
      const value = row.value;
      if ('photo' in value) return access === 'owner' && value.photo === id;
      return value.photos.includes(id) && (access !== 'family' || value.publicCaption && value.publicPhotos);
    };
    const config = await this.config();
    const photoId = identifier(id);
    if (!await allowed()) return null;
    const data = await imageData(this.store, photoId, full);
    if (!await allowed() || (await this.config()).revision !== config.revision) return null;
    return { data };
  }

  async box(raw: unknown) {
    const row = await this.store.get<Container>(boxKey(code(raw)));
    if (!row || row.value.archived) throw new Conflict();
    return row;
  }

  async item(raw: unknown) {
    const row = await this.store.get<Thing>(itemKey(identifier(raw)));
    if (!row) throw new Conflict();
    return row;
  }

  async deletion(raw: unknown) {
    const item = await this.store.get<Thing>(itemKey(identifier(raw)));
    if (!item) throw new ProposalError('registry_item_not_found', 404);
    const { id, name, caption, container, place, position, photos, pending } = item.value;
    const box = container ? await this.store.get<Container>(boxKey(container)) : null;
    const preview = { itemId: id, name, caption, container: box ? {
      code: box.value.code, emoji: box.value.emoji, nickname: box.value.nickname,
    } : null, place: place || box?.value.place || '', position, photoCount: photos.length, pending, action: 'delete' as const };
    return { preview, revision: item.revision, boxRevision: box?.revision ?? null };
  }

  async boxDeletion(raw: unknown) {
    const box = await this.store.get<Container>(boxKey(code(raw)));
    if (!box) throw new ProposalError('registry_container_not_found', 404);
    const membership = await this.store.get(membershipKey(box.value.code));
    const items = await this.store.query<Thing>('THING#');
    if (items.some(row => row.value.container === box.value.code)) throw new ProposalError('registry_container_not_empty', 409);
    const { code: container, emoji, nickname, place, photo, archived } = box.value;
    const preview = { container, emoji, nickname, place, photoCount: photo ? 1 : 0, archived, action: 'delete' as const };
    return { preview, revision: box.revision, membership };
  }

  private async addMembership(container: string, conditions: Condition[], writes: Write[]) {
    const key = membershipKey(container);
    const row = await this.store.get(key);
    conditions.push({ key, revision: row?.revision ?? null });
    writes.push({ key, value: this.now() });
  }

  async removeBox(raw: unknown, revision: number, config: Condition, approve: () => StoreChange) {
    const { preview, revision: current, membership } = await this.boxDeletion(raw);
    if (revision !== current) throw new Conflict();
    const { container } = preview;
    const key = boxKey(container);
    const box = await this.store.get<Container>(key);
    if (!box || box.revision !== current) throw new Conflict();
    const photos = box.value.photo ? await this.store.query(photoKey(box.value.photo), { keysOnly: true }) : [];
    const writes = [{ key: 'REGISTRYDELETED#' + container, value: { at: this.now(), container, deleted: true } }];
    const checks = [config, condition(box), { key: membershipKey(container), revision: membership?.revision ?? null }, ...photos.map(condition)];
    await this.save(checks, writes, approve(), [key, ...photos.map(p => p.key), ...(membership ? [membership.key] : [])]);
    return { container, deleted: true as const };
  }

  async remove(id: string, revision: number, boxRevision: number | null, config: Condition, approve: () => StoreChange) {
    const item = await this.store.get<Thing>(itemKey(id));
    if (!item) throw new ProposalError('registry_item_not_found', 404);
    if (item.revision !== revision) throw new Conflict();
    const checks: Condition[] = [config, condition(item)];
    if (item.value.container) checks.push({ key: boxKey(item.value.container), revision: boxRevision });
    const [job, hashes, history, feedback, ...photos] = await Promise.all([
      this.store.get(workKey(id)), this.store.query<string>('PHOTOHASH#'),
      this.store.query('MOVE#' + id + '#', { keysOnly: true }), this.store.query('FIND#', { keysOnly: true }),
      ...item.value.photos.map(photo => this.store.query(photoKey(photo), { keysOnly: true })),
    ]);
    const related = [...photos.flat(), ...hashes.filter(row => row.value === id), ...history,
      ...feedback.filter(row => row.key.endsWith('#' + id))];
    if (job) related.push(job);
    const writes: Write[] = [{ key: 'REGISTRYDELETED#' + id, value: { at: this.now(), itemId: id, deleted: true } }];
    const first = related.splice(0, 85);
    if (related.length) writes.push({ key: 'CAPTION#ERASE#' + id, value: related.map(condition) });
    await this.save([...checks, ...first.map(condition)], writes, approve(), [item.key, ...first.map(row => row.key)]);
    if (related.length) await finishErasure(this.store, id);
    return { itemId: id, deleted: true as const };
  }

  async save(conditions: Condition[], writes: Write[], change: StoreChange, deletes: string[] = []) {
    if (!await this.store.commit(conditions, writes, deletes, [change])) throw new Conflict();
  }

  async register(images: Photo[], box: RecordValue<Container> | null, pending: boolean, config: Condition,
    approve: (ids: string[]) => StoreChange, target?: RecordValue<Thing>) {
    const conditions = [config];
    if (box) conditions.push(condition(box));
    const writes: Write[] = [];
    const ids: string[] = [];
    const at = this.now();
    const seen = new Map<string, string>();
    for (const image of images) {
      const key = 'PHOTOHASH#' + image.hash;
      const repeated = seen.get(key);
      if (repeated) {
        ids.push(repeated);
        continue;
      }
      const previous = (await this.store.get<string>(key))?.value;
      if (previous) {
        if (target && previous !== target.value.id) throw new Conflict();
        const existing = await this.store.get<Thing>(itemKey(previous));
        if (!existing || (!target && existing.value.container !== (box?.value.code ?? null))) throw new Conflict();
        if (!target) conditions.push(condition(existing));
        ids.push(previous);
        continue;
      }
      const id = target?.value.id ?? randomUUID();
      seen.set(key, id);
      ids.push(id);
      writes.push({ key, value: id }, ...chunks(image));
      if (target) {
        check(target.value.photos.length < 30);
        conditions.push(condition(target));
        writes.push({ key: target.key, value: { ...target.value, photos: [...target.value.photos, image.id] } });
      } else {
        const thing: Thing = { ...emptyDescription, ...visibility, id, container: box?.value.code ?? null, place: '', position: '',
          memo: '', createdAt: at, confirmedAt: box ? at : null, missing: false, pending, photos: [image.id], state: 'queued' };
        writes.push({ key: itemKey(id), value: thing }, { key: workKey(id), value: id });
      }
    }
    // Guard the empty check without changing the container's metadata revision on every addition.
    if (box && seen.size) await this.addMembership(box.value.code, conditions, writes);
    await this.save(conditions, writes, approve(ids));
    return { ids };
  }

  async change(raw: unknown, actor: Actor) {
    const input = object(raw, ['action', 'epoch', 'id', 'revision', 'boxRevision', 'value', 'photo', 'container', 'pending', 'operation']);
    const config = await this.config();
    if (input.epoch !== (config.value.clearedAt ?? 0)) throw new Conflict();
    const auth = { store: actor.store, conditions: [actor.guard], writes: [] };
    const conditions: Condition[] = [condition(config)];
    const writes: Write[] = [];
    const deletes: string[] = [];
    const at = this.now();
    const { action, revision, value } = input;
    if (action === 'delete_box') {
      check(Number.isSafeInteger(revision));
      return this.removeBox(input.id, revision as number, condition(config), () => auth);
    }
    if (action === 'delete') {
      const id = identifier(input.id);
      check(Number.isSafeInteger(revision) && (input.boxRevision === null || Number.isSafeInteger(input.boxRevision)));
      return this.remove(id, revision as number, input.boxRevision as number | null, condition(config), () => auth);
    }
    if (action === 'photo' || action === 'append') {
      const image = await photo(input.photo);
      const target = action === 'append' ? await this.item(input.id) : undefined;
      if (target && target.revision !== revision) throw new Conflict();
      const box = !target && input.container ? await this.box(input.container) : null;
      return this.register([image], box, input.pending === undefined ? false : flag(input.pending), condition(config), () => auth, target);
    }
    if (action === 'ai') {
      const previous = await this.store.get<boolean>(aiKey);
      if (revision !== (previous?.revision ?? 0)) throw new Conflict();
      conditions.push({ key: aiKey, revision: previous?.revision ?? null });
      writes.push({ key: aiKey, value: flag(value) }, { key: 'REGISTRYAUDIT#' + randomUUID(), value: { at, enabled: value } });
    } else if (action === 'box') {
      const data = object(value, ['nickname', 'place', 'note', 'archived', 'confirmed']);
      const row = input.id ? await this.store.get<Container>(boxKey(code(input.id))) : null;
      if (input.id && (!row || revision !== row.revision)) throw new Conflict();
      const operation = input.operation ? 'BOXOP#' + identifier(input.operation) : undefined;
      if (!row && operation) {
        const previous = await this.store.get<string>(operation);
        if (previous) return { code: previous.value };
      }
      let box = row?.value;
      if (row) conditions.push(condition(row));
      if (!box) {
        const next = await this.nextBox();
        conditions.push({ key: sequenceKey, revision: next.revision });
        writes.push({ key: sequenceKey, value: next.number });
        box = next.box;
      }
      const next = { ...box, nickname: field(data.nickname ?? '', 80), place: field(data.place ?? '', 120),
        note: field(data.note ?? ''), archived: flag(data.archived ?? false), confirmedAt: flag(data.confirmed ?? false) ? at : box.confirmedAt };
      if (input.photo) {
        const image = await photo(input.photo);
        next.photo = image.id;
        writes.push(...chunks(image));
        if (box.photo) {
          const old = await this.store.query('PICTURE#' + box.photo + '#');
          conditions.push(...old.map(condition));
          deletes.push(...old.map(part => part.key));
        }
      }
      writes.push({ key: boxKey(box.code), value: next });
      if (!row && operation) writes.push({ key: operation, value: next.code });
      await this.save(conditions, writes, auth, deletes);
      return { code: box.code, label: marked(next) };
    } else if (action === 'manual' || action === 'edit') {
      const data = object(value, ['name', 'tags', 'caption', 'keywords', 'memo', 'container', 'place', 'position',
        'pending', 'publicCaption', 'publicMemo', 'publicPhotos', 'confirmed']);
      const row = action === 'edit' ? await this.item(input.id) : null;
      if (row && revision !== row.revision) throw new Conflict();
      if (row) conditions.push(condition(row));
      const id = row?.value.id ?? identifier(input.operation);
      const before = row?.value;
      const details = description({ name: data.name ?? '', tags: data.tags ?? [], caption: data.caption ?? '', keywords: data.keywords ?? [] });
      const container = data.container ? code(data.container) : null;
      const place = field(data.place ?? '', 120);
      const position = field(data.position ?? '', 120);
      const moved = container !== before?.container || place !== before?.place || position !== before?.position;
      if (container && container !== before?.container) {
        const destination = await this.box(container);
        conditions.push(condition(destination));
        await this.addMembership(container, conditions, writes);
      }
      const confirmed = flag(data.confirmed ?? false) || moved && (before || container || place);
      const edited = !before || details.name !== before.name || details.caption !== before.caption ||
        JSON.stringify(details.tags) !== JSON.stringify(before.tags) || JSON.stringify(details.keywords) !== JSON.stringify(before.keywords);
      const next: Thing = { ...details, id, container, place, position, memo: field(data.memo ?? ''),
        publicCaption: flag(data.publicCaption ?? true), publicMemo: flag(data.publicMemo ?? false), publicPhotos: flag(data.publicPhotos ?? false),
        pending: flag(data.pending ?? false), createdAt: before?.createdAt ?? at, confirmedAt: confirmed ? at : before?.confirmedAt ?? null,
        missing: confirmed ? false : !!before?.missing, photos: before?.photos ?? [],
        state: edited ? 'manual' : before?.state === 'processing' ? 'failed' : before?.state ?? 'manual' };
      if (!before) {
        check(next.name || next.caption);
        conditions.push({ key: 'REGISTRYDELETED#' + id, revision: null });
      }
      if (before && moved) writes.push(this.move(before, at));
      if (before && edited) {
        const job = await this.store.get(workKey(id));
        if (job?.value) { conditions.push(condition(job)); writes.push({ key: job.key, value: null }); }
      }
      writes.push({ key: itemKey(id), value: next });
      await this.save(conditions, writes, auth, deletes);
      return { id };
    } else if (action === 'missing' || action === 'retry') {
      const row = await this.item(input.id);
      if (row.revision !== revision) throw new Conflict();
      conditions.push(condition(row));
      if (action === 'missing') {
        check(row.value.container);
        writes.push(this.move({ ...row.value, missing: true }, at), { key: row.key, value: { ...row.value, missing: true } });
      } else {
        check(row.value.photos.length && row.value.state !== 'queued' &&
          (row.value.state !== 'processing' || at - (row.value.startedAt ?? 0) > 60000));
        const key = workKey(row.value.id);
        const job = await this.store.get(key);
        conditions.push({ key, revision: job?.revision ?? null });
        const next = { ...row.value, state: 'queued' };
        delete next.failure;
        writes.push({ key, value: row.value.id }, { key: row.key, value: next });
      }
    } else throw new InvalidEdit();
    await this.save(conditions, writes, auth, deletes);
    return { saved: true };
  }

  move(thing: Thing, at: number): Write {
    const { container, place, position, missing } = thing;
    const value: Move = { at, container, place, position, missing };
    return { key: 'MOVE#' + thing.id + '#' + randomUUID(), value };
  }
}

// A single item can own more rows than fit in a DynamoDB transaction. Once hidden, its
// remaining keys are deleted in guarded batches, resumable after an interrupted request.
export async function finishErasure(store: BotStore, id: string) {
  const key = 'CAPTION#ERASE#' + identifier(id);
  for (;;) {
    const pending = await store.get<Condition[]>(key);
    if (!pending) return;
    const batch = pending.value.slice(0, 85);
    const rest = pending.value.slice(85);
    const saved = await store.commit([condition(pending), ...batch], rest.length ? [{ key, value: rest }] : [],
      [...batch.map(row => row.key), ...(rest.length ? [] : [key])]);
    if (!saved && (await store.get(key))?.revision === pending.revision) throw new Conflict();
  }
}
