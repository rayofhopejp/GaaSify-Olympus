import { randomUUID } from 'node:crypto';
import type { BotStore, Condition, StoreChange } from '@gaasify/ports/bot';
import { Conflict } from './history.js';
import { object, ProposalError } from './muse-validation.js';
import { boxKey, bytes, check, chunks, code, digest, field, flag, identifier, marked, maxBatch, maxBatchLength, photo, sequenceKey } from './registry-data.js';
import type { Photo } from './registry-data.js';
import type { Registry } from './registry.js';

const stageKey = (id: string) => 'STAGED#' + id;
type Stage = { id: string; hash: string; size: number; expiresAt: number; version: number; epoch: number };
type Access = { store: BotStore; guard: Condition };
export type RegistryResult = { ids: string[] } | { itemId: string; pending: boolean } |
  { itemId: string; deleted: true } |
  { container: string; deleted: true } |
  { code: string; emoji: string; color: string };
export function registryInput(type: 'registry_create' | 'registry_import' | 'registry_pending' | 'registry_feedback' | 'registry_delete' | 'registry_container_delete', id: string, raw: unknown) {
  if (type === 'registry_container_delete') {
    const p = object(raw, ['container']);
    return { type, id, payload: { container: code(p.container) } } as const;
  }
  if (type === 'registry_delete') {
    const p = object(raw, ['itemId']);
    return { type, id, payload: { itemId: identifier(p.itemId) } } as const;
  }
  if (type === 'registry_create') {
    const p = object(raw, ['nickname', 'place', 'note']);
    return { type, id, payload: { nickname: field(p.nickname ?? '', 80), place: field(p.place ?? '', 120),
      note: field(p.note ?? '') } } as const;
  }
  if (type === 'registry_import') {
    const p = object(raw, ['container', 'photos']);
    if (!Array.isArray(p.photos) || !p.photos.length || p.photos.length > maxBatch) throw new ProposalError('invalid_payload');
    const photos = p.photos.map(identifier);
    check(new Set(photos).size === photos.length);
    return { type, id, payload: { container: code(p.container), photos } } as const;
  }
  if (type === 'registry_pending') {
    const p = object(raw, ['itemId', 'pending']);
    return { type, id, payload: { itemId: identifier(p.itemId), pending: flag(p.pending) } } as const;
  }
  const p = object(raw, ['itemId', 'query', 'feedback']);
  const query = field(p.query, 120);
  check(query && typeof p.feedback === 'string' && ['correct', 'wrong', 'missing'].includes(p.feedback));
  return { type, id, payload: { itemId: identifier(p.itemId), query, feedback: p.feedback as string } } as const;
}

export async function stage(registry: Registry, access: Access, raw: unknown) {
  const input = object(raw, ['photo', 'uploadId']);
  const uploadId = identifier(input.uploadId);
  const { store, guard } = access;
  const config = await registry.config();
  const image = await photo(input.photo);
  const key = 'STAGEUPLOAD#' + guard.revision + '#' + uploadId;
  const at = registry.now();
  const expiresAt = at + 900000;
  const ttl = Math.ceil(expiresAt / 1000);
  const value: Stage = { id: randomUUID(), hash: image.hash, size: image.data.length, expiresAt, version: guard.revision!,
    epoch: config.value.clearedAt ?? 0 };
  const writes = [{ key, value, ttl }, { key: stageKey(value.id), value, ttl },
    ...chunks(image, stageKey(value.id) + '#', ttl)];
  if (await store.commit([guard, { key, revision: null }], writes, [], [{ store: registry.store,
    conditions: [{ key: config.key, revision: config.revision }], writes: [] }])) return { photoId: value.id, expiresAt };
  const previous = await store.get<Stage>(key);
  if (!previous || previous.value.hash !== image.hash || previous.value.expiresAt <= at ||
      previous.value.epoch !== value.epoch) throw new Conflict();
  return { photoId: previous.value.id, expiresAt: previous.value.expiresAt };
}

async function stages(registry: Registry, access: Access, ids: string[], epoch: number) {
  const rows = await Promise.all(ids.map(id => access.store.get<Stage>(stageKey(id))));
  const valid = rows.map(row => {
    if (!row || row.value.version !== access.guard.revision || row.value.expiresAt <= registry.now() ||
        row.value.epoch !== epoch) throw new ProposalError('proposal_expired', 410);
    return row;
  });
  check(valid.reduce((n, row) => n + row.value.size, 0) <= maxBatchLength);
  return valid;
}

export async function registryPlan(registry: Registry, access: Access, input: ReturnType<typeof registryInput>) {
  const config = await registry.config();
  const epoch = config.value.clearedAt ?? 0;
  if (input.type === 'registry_create') {
    const { box, revision } = await registry.nextBox();
    const preview = { code: box.code, emoji: box.emoji, color: box.color, ...input.payload, copies: 3, paper: 'A4' };
    return { type: input.type, preview, epoch, revision };
  }
  if (input.type === 'registry_import') {
    const box = await registry.box(input.payload.container);
    const rows = await stages(registry, access, input.payload.photos, epoch);
    const preview = { count: rows.length, destination: marked(box.value), caption: 'family', photos: 'owner', memo: 'owner',
      pending: false, generation: 'not_started' };
    return { type: input.type, preview, ids: input.payload.photos, container: box.value.code, revision: box.revision, epoch };
  }
  if (input.type === 'registry_delete') {
    const { revision, boxRevision } = await registry.deletion(input.payload.itemId);
    return { type: input.type, epoch, revision, boxRevision, itemId: input.payload.itemId };
  }
  if (input.type === 'registry_container_delete') {
    const { revision } = await registry.boxDeletion(input.payload.container);
    return { type: input.type, epoch, revision, container: input.payload.container };
  }
  const item = await registry.item(input.payload.itemId);
  const target = { itemId: item.value.id, name: item.value.name, container: item.value.container };
  if (input.type === 'registry_pending') return { type: input.type, epoch, revision: item.revision,
    preview: { ...target, before: item.value.pending, pending: input.payload.pending } };
  if (input.payload.feedback === 'missing') check(item.value.container);
  return { type: input.type, epoch, revision: item.revision, preview: { ...target, ...input.payload } };
}

export type RegistryPlan = Awaited<ReturnType<typeof registryPlan>>;
export async function registryApply(registry: Registry, access: Access, draft: RegistryPlan, approve: (result: RegistryResult) => StoreChange) {
  const config = await registry.config();
  if ((config.value.clearedAt ?? 0) !== draft.epoch) throw new Conflict();
  const guard = { key: config.key, revision: config.revision };
  if (draft.type === 'registry_create') {
    const { box, revision, number } = await registry.nextBox();
    if (revision !== draft.revision || box.code !== draft.preview.code) throw new Conflict();
    const { nickname, place, note } = draft.preview;
    const result = { code: box.code, emoji: box.emoji, color: box.color };
    await registry.save([guard, { key: sequenceKey, revision }], [
      { key: sequenceKey, value: number }, { key: boxKey(box.code), value: { ...box, nickname, place, note } },
    ], approve(result));
    return;
  }
  if (draft.type === 'registry_import') {
    const box = await registry.box(draft.container);
    if (box.revision !== draft.revision) throw new Conflict();
    const rows = await stages(registry, access, draft.ids, draft.epoch);
    const images: Photo[] = [];
    for (const row of rows) {
      const data = await bytes(access.store, row.key + '#');
      check(digest(data) === row.value.hash);
      images.push({ id: randomUUID(), data, hash: row.value.hash });
    }
    await registry.register(images, box, false, guard, ids => {
      const change = approve({ ids });
      for (const [index, row] of rows.entries()) {
        if (row.value.expiresAt <= registry.now()) throw new Conflict();
        change.conditions.push({ key: row.key, revision: row.revision });
        change.deletes!.push(row.key);
        for (const { key } of chunks(images[index]!, row.key + '#')) {
          change.conditions.push({ key, revision: 1 });
          change.deletes!.push(key);
        }
      }
      return change;
    });
    return;
  }
  if (draft.type === 'registry_delete') {
    await registry.remove(draft.itemId, draft.revision, draft.boxRevision, guard,
      () => approve({ itemId: draft.itemId, deleted: true }));
    return;
  }
  if (draft.type === 'registry_container_delete') {
    await registry.removeBox(draft.container, draft.revision, guard, () => approve({ container: draft.container, deleted: true }));
    return;
  }
  const row = await registry.item(draft.preview.itemId);
  if (row.revision !== draft.revision) throw new Conflict();
  const next = { ...row.value };
  const writes = [];
  const conditions: Condition[] = [guard, { key: row.key, revision: row.revision }];
  if (draft.type === 'registry_pending') next.pending = draft.preview.pending;
  else {
    const { feedback, query } = draft.preview;
    const key = registry.feedbackKey(row.value.id, query);
    const previous = await registry.store.get(key);
    conditions.push({ key, revision: previous?.revision ?? null });
    writes.push({ key, value: feedback });
    if (feedback !== 'wrong') {
      next.missing = feedback === 'missing';
      if (!next.missing) next.confirmedAt = registry.now();
      writes.push(registry.move(next, registry.now()));
    }
  }
  writes.push({ key: row.key, value: next });
  await registry.save(conditions, writes, approve({ itemId: next.id, pending: next.pending }));
}
