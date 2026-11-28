import { test } from 'node:test';
import assert from 'node:assert/strict';

import { anilistPatch, hardcoverPatch } from '../lib/pushMerge';
import type { ExternalEntry } from '../lib/sources/common';

const entry = (p: Partial<ExternalEntry>): ExternalEntry => ({ key: 'anilist:1', kind: 'show', titles: ['X'], status: 'watching', ...p });
const local = { watched: 0, total: 12, done: false, dropped: false };

test('AniList: a title missing there is added as it is here', () => {
  assert.deepEqual(anilistPatch(undefined, local), { status: 'PLANNING' });
  assert.deepEqual(anilistPatch(undefined, { ...local, watched: 5, rating: 8 }), { status: 'CURRENT', progress: 5, scoreRaw: 80 });
  assert.equal(anilistPatch(undefined, { ...local, watched: 12, done: true }).status, 'COMPLETED');
  assert.equal(anilistPatch(undefined, { ...local, dropped: true }).status, 'DROPPED');
});

test('AniList: progress only forward, nothing written over', () => {
  const there = entry({ listStatus: 'CURRENT', progress: 8, total: 12, rating: 6 });
  assert.deepEqual(anilistPatch(there, { ...local, watched: 3, rating: 9 }), {});
  assert.deepEqual(anilistPatch(there, { ...local, watched: 10 }), { progress: 10 });
  assert.deepEqual(anilistPatch(entry({ listStatus: 'COMPLETED', progress: 12, total: 12 }), { ...local, watched: 2 }), {});
  assert.deepEqual(anilistPatch(entry({ listStatus: 'REPEATING', progress: 1, total: 12 }), { ...local, watched: 12, done: true }), {});
  assert.deepEqual(anilistPatch(entry({ listStatus: 'DROPPED', progress: 4 }), { ...local, watched: 2 }), {});
  assert.deepEqual(anilistPatch(entry({ listStatus: 'PLANNING', progress: 0 }), { ...local, watched: 2 }), { progress: 2, status: 'CURRENT' });
  assert.equal(anilistPatch(entry({ listStatus: 'PAUSED', progress: 4, total: 12 }), { ...local, watched: 12, done: true }).status, 'COMPLETED');
  assert.deepEqual(anilistPatch(entry({ listStatus: 'CURRENT', progress: 0 }), { ...local, rating: 7 }), { scoreRaw: 70 });
});

test('Hardcover: status only forward, a rating only where none', () => {
  const hc = (status: string, rating?: number) => entry({ key: 'hardcover:9', kind: 'book', listStatus: status, rating });
  assert.deepEqual(hardcoverPatch(hc('1'), { finished: true, started: true }), { status_id: 3 });
  assert.deepEqual(hardcoverPatch(hc('1'), { finished: false, started: true }), { status_id: 2 });
  assert.deepEqual(hardcoverPatch(hc('3'), { finished: false, started: true }), {});
  assert.deepEqual(hardcoverPatch(hc('5'), { finished: true, started: true }), {});
  assert.deepEqual(hardcoverPatch(hc('3', 8), { finished: true, started: true, rating: 4 }), {});
  assert.deepEqual(hardcoverPatch(hc('3'), { finished: true, started: true, rating: 7 }), { rating: 3.5 });
});
