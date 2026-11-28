/**
 * The other direction: after a sync has read a service, what is here and missing there is sent to
 * it (AniList, Hardcover, Trakt). It is a merge, never an overwrite: titles absent there are added,
 * progress only moves forward, a status only advances (planned → watching → finished), a rating is
 * set only where there is none, and nothing is ever removed. A title you removed there after it was
 * linked is not sent again.
 */
import { norm } from './api';
import { seasonsOf } from './progress';
import { DAY, ExternalEntry, HttpError, sleep } from './sources/common';
import { Local, anilistPatch, hardcoverPatch } from './pushMerge';
import { Show } from './types';
import { useLibrary } from '@/store/useLibrary';
import { Account, Match, Service, useConnections } from '@/store/useConnections';

export type Pushable = 'anilist' | 'hardcover' | 'trakt';
export const PUSHABLE: Pushable[] = ['anilist', 'hardcover', 'trakt'];
export const canPush = (s: Service): s is Pushable => (PUSHABLE as Service[]).includes(s);

/** At most this many titles added there per sync; the rest go next time. */
const MAX_NEW = 40;

/** Local id#season → the service's entry it was matched to, and the keys once linked. */
function links(service: Service, entries: ExternalEntry[]) {
  const matches = useConnections.getState().matches;
  const byKey = new Map(entries.map((e) => [e.key, e]));
  const linked = new Map<string, ExternalEntry[]>();
  /** Local units once linked to an entry that is gone there now: removed there, left alone. */
  const removed = new Set<string>();
  const malIds = new Map<string, number>();
  for (const [key, m] of Object.entries(matches) as [string, Match][]) {
    if (!m.id) continue;
    const unit = `${m.id}#${m.season ?? 1}`;
    if (m.malId) malIds.set(unit, m.malId);
    if (!key.startsWith(`${service}:`)) continue;
    const e = byKey.get(key);
    if (!e) removed.add(unit);
    else linked.set(unit, [...(linked.get(unit) ?? []), e]);
  }
  for (const unit of linked.keys()) removed.delete(unit);
  return { linked, removed, malIds };
}

// ------------------------------------------------------------------ AniList
const ANILIST = 'https://graphql.anilist.co';

async function anilist<T = any>(token: string, query: string, variables: Record<string, unknown>, retried = false): Promise<T> {
  const r = await fetch(ANILIST, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ query, variables }),
  });
  if (r.status === 429 && !retried) {
    await sleep((Number(r.headers.get('Retry-After')) || 60) * 1000);
    return anilist(token, query, variables, true);
  }
  if (!r.ok) throw new HttpError(r.status);
  const json: any = await r.json();
  if (json?.errors?.length) throw new HttpError(json.errors[0]?.status ?? 400);
  return json.data;
}

/** The AniList name a token belongs to. */
export async function anilistViewer(token: string): Promise<string> {
  const data = await anilist<{ Viewer?: { name?: string } }>(token.trim(), 'query { Viewer { name } }', {});
  if (!data?.Viewer?.name) throw new HttpError(401);
  return data.Viewer.name;
}

/** The page that shows a token for an AniList API client (its redirect URL set to the PIN page). */
export const anilistAuthorizeUrl = (clientId: string) => `https://anilist.co/api/v2/oauth/authorize?client_id=${encodeURIComponent(clientId.trim())}&response_type=token`;

const SAVE = `mutation ($mediaId: Int, $status: MediaListStatus, $progress: Int, $scoreRaw: Int, $completedAt: FuzzyDateInput) {
  SaveMediaListEntry(mediaId: $mediaId, status: $status, progress: $progress, scoreRaw: $scoreRaw, completedAt: $completedAt) { id } }`;

const ordinal = (n: number) => `${n}${n % 10 === 1 && n !== 11 ? 'st' : n % 10 === 2 && n !== 12 ? 'nd' : n % 10 === 3 && n !== 13 ? 'rd' : 'th'}`;

/** An AniList series by MyAnimeList id, else by exact title (a later season by its season title). */
async function findAnime(token: string, title: string, season: number, format: 'show' | 'movie', malId?: number) {
  const fields = 'id episodes format title { romaji english } synonyms';
  if (malId) {
    const d = await anilist(token, `query ($id: Int) { Media(idMal: $id, type: ANIME) { ${fields} } }`, { id: malId }).catch(() => null);
    if (d?.Media?.id) return d.Media as { id: number; episodes?: number };
  }
  const q = season > 1 ? `${title} Season ${season}` : title;
  const formats = format === 'movie' ? ['MOVIE'] : ['TV', 'TV_SHORT', 'ONA'];
  const d = await anilist(token, `query ($q: String, $f: [MediaFormat]) { Page(perPage: 8) { media(search: $q, type: ANIME, format_in: $f) { ${fields} } } }`, { q, f: formats });
  const want = new Set(season > 1 ? [`${title} season ${season}`, `${title} ${ordinal(season)} season`, `${title} ${season}`].map(norm) : [norm(title)]);
  return (d?.Page?.media ?? []).find((m: any) => [m.title?.english, m.title?.romaji, ...(m.synonyms ?? [])].some((t) => typeof t === 'string' && want.has(norm(t)))) as
    | { id: number; episodes?: number }
    | undefined;
}

export async function pushAnilist(account: Account, token: string, entries: ExternalEntry[]): Promise<number> {
  const { linked, removed, malIds } = links('anilist', entries);
  const animeKeys = new Set<string>();
  for (const [key, m] of Object.entries(useConnections.getState().matches)) if (m.id && /^(mal|anilist|kitsu):/.test(key)) animeKeys.add(m.id);
  const byMedia = new Map(entries.map((e) => [Number(e.key.split(':')[1]), e]));
  const { shows, movies } = useLibrary.getState();
  let sent = 0;
  let added = 0;

  const save = async (mediaId: number, patch: Record<string, unknown>, unit?: { id: string; season: number; kind: 'show' | 'movie'; malId?: number }) => {
    if (!Object.keys(patch).length) return;
    await anilist(token, SAVE, { mediaId, ...patch });
    sent++;
    // Linked now: the next sync reads it back as this title, and a removal there is respected.
    if (unit && !byMedia.has(mediaId))
      useConnections.getState().setMatches({ [`anilist:${mediaId}`]: { id: unit.id, kind: unit.kind, season: unit.season, malId: unit.malId, at: Date.now() } });
    await sleep(2100);
  };

  const isAnime = (s: Show) => s.genres.includes('Anime') || animeKeys.has(s.id);
  for (const show of Object.values(shows)) {
    if (!isAnime(show)) continue;
    const seasons = seasonsOf(show.episodes);
    const ended = show.status === 'Ended';
    const allWatched = show.episodes.filter((e) => show.watched[e.id]).length;
    for (const { season, episodes } of seasons) {
      const unit = `${show.id}#${season}`;
      if (removed.has(unit)) continue;
      const watched = episodes.filter((e) => show.watched[e.id]).length;
      const lastAt = Math.max(0, ...episodes.map((e) => show.watched[e.id] ?? 0)) || undefined;
      const local = (w: number, t: number, finished: boolean): Local => ({
        watched: w,
        total: t,
        done: t > 0 && w >= t && finished,
        dropped: !!show.droppedAt,
        rating: season === 1 ? show.rating : undefined,
        at: lastAt,
      });
      const there = linked.get(unit);
      if (there) {
        // One season split in parts there: which part an episode belongs to is unknown, leave it.
        if (there.length > 1) continue;
        const r = there[0];
        const id = Number(r.key.split(':')[1]);
        // Counted per season there, or as one long series (season 1 linked to the whole show).
        const here =
          r.total && r.total === episodes.length
            ? local(watched, episodes.length, ended || seasons.some((s) => s.season > season))
            : season === 1 && (seasons.length === 1 || !r.total || r.total === show.episodes.length)
              ? local(allWatched, show.episodes.length, ended)
              : undefined;
        if (here) await save(id, anilistPatch(r, here));
        continue;
      }
      if (season > 1 && !watched) continue;
      if (added >= MAX_NEW) continue;
      const media = await findAnime(token, show.title, season, 'show', malIds.get(unit)).catch(() => undefined);
      await sleep(2100);
      if (!media) continue;
      // Not the same count of episodes: probably not the same season, leave it.
      if (media.episodes && media.episodes !== episodes.length) continue;
      const r = byMedia.get(media.id);
      const patch = anilistPatch(r, local(watched, episodes.length, ended || seasons.some((s) => s.season > season)));
      if (!r && Object.keys(patch).length) added++;
      await save(media.id, patch, { id: show.id, season, kind: 'show', malId: malIds.get(unit) });
    }
  }

  // Films: those linked to an anime list (AniList, MyAnimeList, Kitsu).
  for (const movie of Object.values(movies)) {
    const unit = `${movie.id}#1`;
    if (!animeKeys.has(movie.id) || removed.has(unit)) continue;
    const here: Local = { watched: movie.watchedAt ? 1 : 0, total: 1, done: !!movie.watchedAt, dropped: false, rating: movie.rating, at: movie.watchedAt };
    const r = linked.get(unit)?.[0];
    if (r) {
      await save(Number(r.key.split(':')[1]), anilistPatch(r, here));
      continue;
    }
    if (added >= MAX_NEW) continue;
    const media = await findAnime(token, movie.title, 1, 'movie', malIds.get(unit)).catch(() => undefined);
    await sleep(2100);
    if (!media) continue;
    const there = byMedia.get(media.id);
    const patch = anilistPatch(there, here);
    if (!there && Object.keys(patch).length) added++;
    await save(media.id, patch, { id: movie.id, season: 1, kind: 'movie', malId: malIds.get(unit) });
  }
  return sent;
}

// ------------------------------------------------------------------ Hardcover
const HARDCOVER = 'https://api.hardcover.app/v1/graphql';

async function hardcover<T = any>(token: string, query: string, variables: Record<string, unknown>): Promise<T> {
  const r = await fetch(HARDCOVER, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', authorization: `Bearer ${token.trim().replace(/^bearer\s+/i, '')}` },
    body: JSON.stringify({ query, variables }),
  });
  if (!r.ok) throw new HttpError(r.status);
  const json: any = await r.json();
  if (json?.errors?.length) throw new HttpError(400);
  return json.data;
}

export async function pushHardcover(account: Account, token: string, entries: ExternalEntry[]): Promise<number> {
  const { linked, removed } = links('hardcover', entries);
  const onShelf = new Set(entries.map((e) => e.listRef).filter(Boolean));
  const isbns = new Set(entries.map((e) => e.isbn).filter(Boolean));
  // The read stops at 2000 books: past that, what is there isn't fully known, so nothing is added.
  const complete = entries.length < 2000;
  let sent = 0;
  let added = 0;
  for (const book of Object.values(useLibrary.getState().books)) {
    const unit = `${book.id}#1`;
    if (removed.has(unit)) continue;
    const here = { finished: !!book.finishedAt, started: !!(book.startedAt || book.page), rating: book.rating };
    const there = linked.get(unit)?.[0];
    if (there) {
      const patch = hardcoverPatch(there, here);
      if (!Object.keys(patch).length) continue;
      const d = await hardcover(token, 'mutation ($id: Int!, $o: UserBookUpdateInput!) { update_user_book(id: $id, object: $o) { id error } }', { id: Number(there.key.split(':')[1]), o: patch });
      if (d?.update_user_book?.error) throw new HttpError(400);
      sent++;
      await sleep(1100);
      continue;
    }
    if (!complete || !book.isbn || isbns.has(book.isbn) || added >= MAX_NEW) continue;
    const field = book.isbn.length === 13 ? 'isbn_13' : 'isbn_10';
    const found = await hardcover(token, `query ($i: String!) { editions(where: { ${field}: { _eq: $i } }, limit: 1) { id book_id } }`, { i: book.isbn });
    await sleep(1100);
    const ed = found?.editions?.[0];
    if (!ed?.book_id || onShelf.has(ed.book_id)) continue;
    const o: Record<string, unknown> = { book_id: ed.book_id, edition_id: ed.id, status_id: here.finished ? 3 : book.droppedAt ? 5 : here.started ? 2 : 1 };
    if (here.rating) o.rating = Math.round(here.rating) / 2;
    const d = await hardcover(token, 'mutation ($o: UserBookCreateInput!) { insert_user_book(object: $o) { id error } }', { o });
    const id = d?.insert_user_book?.id;
    if (!id) continue;
    onShelf.add(ed.book_id);
    useConnections.getState().setMatches({ [`hardcover:${id}`]: { id: book.id, kind: 'book', at: Date.now() } });
    sent++;
    added++;
    await sleep(1100);
  }
  return sent;
}

// ------------------------------------------------------------------ Trakt
const TRAKT = 'https://api.trakt.tv';
const OOB = 'urn:ietf:wg:oauth:2.0:oob';

async function traktPost<T = any>(path: string, body: unknown, clientId: string, access?: string): Promise<T> {
  const r = await fetch(`${TRAKT}${path}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'trakt-api-version': '2',
      'trakt-api-key': clientId.trim(),
      ...(access ? { Authorization: `Bearer ${access}` } : {}),
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new HttpError(r.status);
  return r.status === 204 ? (undefined as T) : r.json();
}

const saveTokens = (t: { access_token: string; refresh_token: string; expires_in?: number; created_at?: number }) =>
  useConnections.getState().setAccount('trakt', {
    writeToken: t.access_token,
    refreshToken: t.refresh_token,
    writeExpires: ((t.created_at ?? Date.now() / 1000) + (t.expires_in ?? 86400)) * 1000,
  });

/**
 * Trakt's device login: shows a code to type on trakt.tv/activate, then waits for it.
 * Needs the app's client secret (same page as its Client ID).
 */
export async function traktDeviceLogin(clientId: string, secret: string, onCode: (code: string, url: string) => void, cancelled: () => boolean) {
  const dc = await traktPost<{ device_code: string; user_code: string; verification_url: string; expires_in: number; interval: number }>('/oauth/device/code', { client_id: clientId.trim() }, clientId);
  onCode(dc.user_code, dc.verification_url);
  const until = Date.now() + dc.expires_in * 1000;
  let wait = (dc.interval || 5) * 1000;
  while (Date.now() < until && !cancelled()) {
    await sleep(wait);
    const r = await fetch(`${TRAKT}/oauth/device/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: dc.device_code, client_id: clientId.trim(), client_secret: secret.trim() }),
    });
    if (r.status === 200) {
      useConnections.getState().setAccount('trakt', { secret: secret.trim(), push: true, pushError: false });
      saveTokens(await r.json());
      return true;
    }
    if (r.status === 429) wait += 1000;
    else if (r.status !== 400) throw new HttpError(r.status);
  }
  return false;
}

/** A Trakt access token that is still valid, renewed when it is about to expire. */
export async function traktAccess(a: Account) {
  if (!a.writeToken) return undefined;
  if (a.writeExpires && a.writeExpires - Date.now() > DAY) return a.writeToken;
  if (!a.refreshToken || !a.secret || !a.token) return a.writeToken;
  const t = await traktPost('/oauth/token', { refresh_token: a.refreshToken, client_id: a.token.trim(), client_secret: a.secret, redirect_uri: OOB, grant_type: 'refresh_token' }, a.token);
  saveTokens(t);
  return t.access_token as string;
}

const chunks = <T,>(list: T[], size = 100) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, (i + 1) * size));

export async function pushTrakt(account: Account, access: string, entries: ExternalEntry[]): Promise<number> {
  const clientId = account.token!;
  const { linked, removed } = links('trakt', entries);
  const idsOf = (e: { imdbId?: string; tmdbId?: string }) => [e.imdbId && `imdb:${e.imdbId}`, e.tmdbId && `tmdb:${e.tmdbId}`].filter(Boolean) as string[];
  const listed = new Set<string>();
  const watched = new Set<string>();
  const rated = new Set<string>();
  const eps = new Map<string, Set<string>>();
  for (const e of entries)
    for (const id of idsOf(e)) {
      const k = `${e.kind}:${id}`;
      listed.add(k);
      if (e.kind === 'movie' && e.status === 'watched') watched.add(k);
      if (e.rating) rated.add(k);
      if (e.episodes?.length) eps.set(k, new Set([...(eps.get(k) ?? []), ...e.episodes.map((x) => `${x.season}x${x.number}`)]));
    }
  const has = (set: Set<string>, kind: string, ids: string[]) => ids.some((id) => set.has(`${kind}:${id}`));
  const iso = (ms?: number) => (ms ? new Date(ms).toISOString() : undefined);
  const traktIds = (imdb?: string, tmdb?: string) => ({ ...(imdb ? { imdb } : {}), ...(tmdb ? { tmdb: Number(tmdb) } : {}) });

  const history: { movies: any[]; shows: any[] } = { movies: [], shows: [] };
  const ratings: { movies: any[]; shows: any[] } = { movies: [], shows: [] };
  const watchlist: { movies: any[]; shows: any[] } = { movies: [], shows: [] };
  const { movies, shows } = useLibrary.getState();

  for (const m of Object.values(movies)) {
    const tmdb = m.source === 'tmdb' ? m.sourceId : undefined;
    const ids = idsOf({ imdbId: m.imdbId, tmdbId: tmdb });
    if (!ids.length || removed.has(`${m.id}#1`)) continue;
    const at = { ids: traktIds(m.imdbId, tmdb) };
    if (m.watchedAt && !has(watched, 'movie', ids)) history.movies.push({ ...at, watched_at: iso(m.watchedAt) });
    if (m.rating && !has(rated, 'movie', ids)) ratings.movies.push({ ...at, rating: Math.max(1, Math.min(10, Math.round(m.rating))) });
    if (!m.watchedAt && !has(listed, 'movie', ids)) watchlist.movies.push(at);
  }
  for (const s of Object.values(shows)) {
    const ids = idsOf({ imdbId: s.imdbId });
    if (!ids.length || removed.has(`${s.id}#1`)) continue;
    const at = { ids: traktIds(s.imdbId) };
    // Episodes there, by IMDb id and through the entry the show was matched to.
    const there = new Set([...(eps.get(`show:${ids[0]}`) ?? []), ...(linked.get(`${s.id}#1`) ?? []).flatMap((e) => (e.episodes ?? []).map((x) => `${x.season}x${x.number}`))]);
    const known = has(listed, 'show', ids) || linked.has(`${s.id}#1`);
    const seasons = new Map<number, { number: number; watched_at?: string }[]>();
    for (const e of s.episodes) {
      if (!s.watched[e.id] || there.has(`${e.season}x${e.number}`)) continue;
      seasons.set(e.season, [...(seasons.get(e.season) ?? []), { number: e.number, watched_at: iso(s.watched[e.id]) }]);
    }
    if (seasons.size) history.shows.push({ ...at, seasons: [...seasons].map(([number, episodes]) => ({ number, episodes })) });
    if (s.rating && !has(rated, 'show', ids)) ratings.shows.push({ ...at, rating: Math.max(1, Math.min(10, Math.round(s.rating))) });
    if (!Object.keys(s.watched).length && !s.droppedAt && !known) watchlist.shows.push(at);
  }

  let sent = 0;
  for (const [path, body] of [
    ['/sync/history', history],
    ['/sync/ratings', ratings],
    ['/sync/watchlist', watchlist],
  ] as const) {
    for (const movies of chunks(body.movies)) {
      await traktPost(path, { movies }, clientId, access);
      sent += movies.length;
      await sleep(1100);
    }
    for (const shows of chunks(body.shows, 20)) {
      await traktPost(path, { shows }, clientId, access);
      sent += shows.length;
      await sleep(1100);
    }
  }
  return sent;
}

/** The token that writes there, if the account allows it (renewed for Trakt). */
export async function writeAccess(service: Service, a: Account): Promise<string | undefined> {
  if (!a.push || !canPush(service)) return undefined;
  if (service === 'hardcover') return a.token;
  if (service === 'anilist') return a.writeToken;
  return traktAccess(a);
}

export const PUSHERS: Record<Pushable, (a: Account, token: string, entries: ExternalEntry[]) => Promise<number>> = {
  anilist: pushAnilist,
  hardcover: pushHardcover,
  trakt: pushTrakt,
};
