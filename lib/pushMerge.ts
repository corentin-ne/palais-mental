/**
 * The merge rules for writing back, kept apart so they can be tested: what to send to a service
 * for one title, given what it already has. Never backwards, never over something already set.
 */
import type { ExternalEntry } from './sources/common';

const ymdParts = (ms?: number) => {
  if (!ms) return undefined;
  const d = new Date(ms);
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() };
};

export interface Local {
  watched: number;
  total: number;
  done: boolean;
  dropped: boolean;
  rating?: number;
  at?: number;
}

/** What to send for one title, given what AniList has (or not). Empty: nothing to change. */
export function anilistPatch(there: ExternalEntry | undefined, here: Local) {
  const v: Record<string, unknown> = {};
  if (!there) {
    v.status = here.dropped ? 'DROPPED' : here.done ? 'COMPLETED' : here.watched ? 'CURRENT' : 'PLANNING';
    if (here.watched) v.progress = here.watched;
    if (here.rating) v.scoreRaw = here.rating * 10;
    if (here.done && here.at) v.completedAt = ymdParts(here.at);
    return v;
  }
  const status = there.listStatus ?? '';
  const progress = there.progress ?? 0;
  const cap = there.total ?? Infinity;
  // A finished or rewatched entry keeps its own count.
  if (here.done && ['CURRENT', 'PLANNING', 'PAUSED'].includes(status)) {
    v.status = 'COMPLETED';
    if (here.watched > progress) v.progress = Math.min(here.watched, cap);
    if (here.at) v.completedAt = ymdParts(here.at);
  } else if (!['COMPLETED', 'REPEATING'].includes(status) && here.watched > progress) {
    v.progress = Math.min(here.watched, cap);
    if (status === 'PLANNING') v.status = 'CURRENT';
  }
  if (!there.rating && here.rating) v.scoreRaw = here.rating * 10;
  return v;
}

/** Hardcover status ids: 1 want to read, 2 reading, 3 read, 4 paused, 5 did not finish. */
const HC_RANK: Record<string, number> = { '1': 0, '2': 1, '4': 1, '3': 2 };

/** What to change on a Hardcover shelf entry: the status only forward, a rating only where none. */
export function hardcoverPatch(there: ExternalEntry, here: { finished: boolean; started: boolean; rating?: number }) {
  const v: Record<string, unknown> = {};
  const rank = HC_RANK[there.listStatus ?? ''];
  if (rank != null) {
    if (here.finished && rank < 2) v.status_id = 3;
    else if (here.started && rank < 1) v.status_id = 2;
  }
  if (!there.rating && here.rating) v.rating = Math.round(here.rating) / 2;
  return v;
}
