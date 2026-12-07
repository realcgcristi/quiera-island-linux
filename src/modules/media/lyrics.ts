/**
 * synced lyrics. two sources, in order:
 *
 * 1. netease cloud music, through the backend, when chosen in the settings:
 *    real word timing ("yrc").
 *    unofficial api (see src-tauri/src/lyrics.rs).
 * 2. lrclib (https://lrclib.net, free, no key): line timing only, so each
 *    line is highlighted in two estimated halves.
 *
 * only the track's title, artist, album and duration are sent.
 */
import { invoke } from "@tauri-apps/api/core";
import { useEffect, useMemo, useState } from "react";
import { useSettings } from "../../settings/store";
import { LINUX } from "../../ipc/capabilities";
import type { MediaState } from "../../ipc/media";
import { trackKey } from "./progress";
import { useSongSync } from "./sync";

export interface LyricWord {
  text: string;
  /** when the word is sung, ms from the start of the track. */
  time: number;
  duration?: number;
  gap?: string;
}

const WORD_EDGE = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{Mark}0-9'’\-]/u;

export function joinSyllables(parts: LyricWord[]): LyricWord[] {
  const words: LyricWord[] = [];
  for (const part of parts) {
    const word = words.at(-1);
    if (word?.gap !== "" || !WORD_EDGE.test(word.text.slice(-1)) || !WORD_EDGE.test(part.text[0] ?? "")) {
      words.push({ ...part });
      continue;
    }
    const lastEnd = word.time + (word.duration ?? 0);
    const end = part.time + (part.duration ?? 0);
    word.text += part.text;
    word.duration = Math.max(lastEnd, end) - word.time;
    word.gap = part.gap;
  }
  return words;
}

interface LyricCredit {
  label: string;
  url: string;
  author?: string;
  authorUrl?: string;
}

export interface LyricLine {
  /** start of the line, ms from the start of the track. */
  time: number;
  /** empty for an instrumental gap. */
  text: string;
  /**
   * what turns white in turn: the real words when the source times them,
   * otherwise the line's two halves at estimated times.
   */
  words: LyricWord[];
  /** true when the source gave each word's time; false when estimated. */
  wordSync: boolean;
  credit?: LyricCredit;
  durationMs?: number;
}

const STAMP = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
const WORD_STAMP = /<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>/g;

function ms(minutes: string, seconds: string): number {
  return Number(minutes) * 60_000 + Math.round(parseFloat(seconds.replace(":", ".")) * 1000);
}

/**
 * how long a line is actually sung. the next line's start is only an upper
 * bound: songs breathe between lines. about 70 ms per character, at least
 * 0.6 s.
 */
export function singingSpan(text: string, gapMs: number): number {
  return Math.max(1, Math.min(gapMs, Math.max(600, text.length * 70)));
}

/**
 * without word timing, a line is highlighted in two halves: word-by-word
 * guesses drift visibly, halves much less. the cut goes after a comma near
 * the middle when there is one, else at the word boundary nearest the
 * middle; short lines stay whole. the second half starts when the estimated
 * singing reaches it.
 */
export function halfPhrases(text: string, start: number, gapMs: number): LyricWord[] {
  const words = text.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  if (words.length < 4) return [{ text: words.join(" "), time: start }];
  const total = words.join(" ").length;
  let cut = -1;
  let best = Infinity;
  let at = 0;
  for (let i = 0; i < words.length - 1; i++) {
    at += words[i].length + 1;
    const ratio = at / total;
    if (/[,;:]$/.test(words[i]) && ratio > 0.3 && ratio < 0.7) {
      cut = i + 1;
      break;
    }
    const distance = Math.abs(at - total / 2);
    if (distance < best) {
      best = distance;
      cut = i + 1;
    }
  }
  const first = words.slice(0, cut).join(" ");
  const second = words.slice(cut).join(" ");
  const span = singingSpan(text, gapMs);
  return [
    { text: first, time: start },
    { text: second, time: start + Math.round((span * (first.length + 1)) / (total + 1)) },
  ];
}

/** parses netease "yrc": `[start,duration](wordStart,wordDuration,0)word…`, times in ms. */
export function parseYrc(yrc: string, precise = false): LyricLine[] {
  const lines: LyricLine[] = [];
  for (const raw of yrc.split(/\r?\n/)) {
    const head = raw.match(/^\[(\d+),(\d+)\]/);
    if (!head) continue;
    const body = raw.slice(head[0].length);
    const marks = [...body.matchAll(/\((\d+),(\d+),\d+\)/g)];
    const words: LyricWord[] = [];
    marks.forEach((m, i) => {
      const segment = body.slice(m.index! + m[0].length, marks[i + 1]?.index ?? body.length);
      const text = segment.trim();
      const previous = words.at(-1);
      if (precise && previous && /^\s/.test(segment)) previous.gap = " ";
      if (text) words.push(precise
        ? { text, time: Number(m[1]), duration: Number(m[2]), gap: /\s$/.test(segment) ? " " : "" }
        : { text, time: Number(m[1]) });
    });
    const text = precise ? words.map((w) => w.text + w.gap).join("").trim() : words.map((w) => w.text).join(" ");
    if (text) lines.push({ time: Number(head[1]), text, words, wordSync: true });
  }
  return lines.sort((a, b) => a.time - b.time);
}

/** "word" when every line is timed word by word, "phrase" when estimated. */
export function lyricsKind(lines: readonly LyricLine[] | null | undefined): "word" | "phrase" | null {
  if (!lines || lines.length === 0) return null;
  return lines.every((l) => l.wordSync || l.words.length === 0) ? "word" : "phrase";
}

/** words of an enhanced-lrc line: `<mm:ss.xx>word <mm:ss.xx>word`. */
function stampedWords(body: string, offset: number, precise: boolean): LyricWord[] | null {
  const marks = [...body.matchAll(WORD_STAMP)];
  if (marks.length === 0) return null;
  const words: LyricWord[] = [];
  marks.forEach((m, i) => {
    const from = m.index! + m[0].length;
    const to = marks[i + 1]?.index ?? body.length;
    const time = Math.max(0, ms(m[1], m[2]) - offset);
    const raw = body.slice(from, to);
    const text = raw.trim();
    if (precise) {
      if (text) {
        const previous = words.at(-1);
        if (previous && /^\s/.test(raw)) previous.gap = " ";
        const following = marks[i + 1];
        const duration = following ? Math.max(0, ms(following[1], following[2]) - offset - time) : undefined;
        words.push({ text, time, duration, gap: /\s$/.test(raw) ? " " : "" });
      }
    } else {
      for (const word of text.split(/\s+/).filter(Boolean)) words.push({ text: word, time });
    }
  });
  return words;
}

/**
 * parses lrc text: `[mm:ss.xx] line`, several stamps per line, `[offset:ms]`,
 * and enhanced lrc word stamps when present.
 */
export function parseLrc(lrc: string, precise = false): LyricLine[] {
  let offset = 0;
  const raw: { time: number; body: string }[] = [];
  for (const line of lrc.split(/\r?\n/)) {
    const off = line.match(/^\s*\[offset:\s*([+-]?\d+)\s*\]/i);
    if (off) {
      offset = Number(off[1]);
      continue;
    }
    const stamps = [...line.matchAll(STAMP)];
    if (stamps.length === 0) continue;
    const body = line.replace(STAMP, "").trim();
    for (const m of stamps) raw.push({ time: ms(m[1], m[2]), body });
  }
  // a positive offset means the lyrics come earlier.
  const sorted = raw.map((r) => ({ ...r, time: Math.max(0, r.time - offset) })).sort((a, b) => a.time - b.time);
  return sorted.map((r, i) => {
    const text = r.body.replace(WORD_STAMP, "").replace(/\s+/g, " ").trim();
    const stamped = stampedWords(r.body, offset, precise);
    const gap = (sorted[i + 1]?.time ?? r.time + 5000) - r.time;
    return {
      time: r.time,
      text,
      words: stamped ?? (precise ? (text ? [{ text, time: r.time }] : []) : halfPhrases(text, r.time, gap)),
      wordSync: stamped !== null,
    };
  });
}

function ttmlTime(value: string | null): number | undefined {
  if (!value) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value) * 1000;
  const offset = /^(\d+(?:\.\d+)?)(ms|s)$/.exec(value);
  if (offset) return Number(offset[1]) * (offset[2] === "s" ? 1000 : 1);
  const fields = value.split(":");
  if (fields.length < 2 || fields.length > 3 || !fields.every((part) => /^\d+(?:\.\d+)?$/.test(part))) return undefined;
  return fields.reduce((seconds, part) => seconds * 60 + Number(part), 0) * 1000;
}

function mainLyric(node: Element): boolean {
  const role = node.getAttributeNS("http://www.w3.org/ns/ttml#metadata", "role");
  return !role || !/x-bg|translation|roman/.test(role);
}

export function parseTtml(text: string): LyricLine[] {
  const document = new DOMParser().parseFromString(text, "application/xml");
  const body = document.getElementsByTagNameNS("*", "body")[0];
  const durationMs = ttmlTime(body?.getAttribute("dur") ?? null);
  const seen = new Set<string>();
  const lines = Array.from(document.getElementsByTagNameNS("*", "p")).flatMap((node) => {
    if (!mainLyric(node)) return [];
    const words = Array.from(node.getElementsByTagNameNS("*", "span")).flatMap((span) => {
      let parent: Element | null = span;
      while (parent && parent !== node) {
        if (!mainLyric(parent)) return [];
        parent = parent.parentElement;
      }
      if (span.querySelector("span[begin]")) return [];
      const start = ttmlTime(span.getAttribute("begin"));
      const raw = span.textContent ?? "";
      const text = raw.trim();
      if (start === undefined || !text) return [];
      const end = ttmlTime(span.getAttribute("end"));
      const space = /\s$/.test(raw) || /^\s/.test(span.nextSibling?.textContent ?? "");
      return [{ text, time: start, duration: end !== undefined ? Math.max(0, end - start) : undefined, gap: space ? " " : "" }];
    }).sort((a, b) => a.time - b.time)
      .filter((word, i, all) => i === 0 || word.time !== all[i - 1].time || word.text !== all[i - 1].text);
    const time = words[0]?.time ?? ttmlTime(node.getAttribute("begin"));
    const text = words.length ? words.map((word) => word.text + word.gap).join("").trim()
      : node.textContent?.trim().replace(/\s+/g, " ");
    if (time === undefined || !text) return [];
    const key = `${time} ${text}`;
    if (seen.has(key)) return [];
    seen.add(key);
    return [{ time, text, words: words.length ? words : [{ text, time }], wordSync: words.length > 0 }];
  }).sort((a, b) => a.time - b.time);
  return trackLength(lines, durationMs);
}

function trackLength(lines: LyricLine[], durationMs?: number): LyricLine[] {
  return lines[0] && durationMs && durationMs >= (lines.at(-1)?.time ?? 0)
    ? [{ ...lines[0], durationMs }, ...lines.slice(1)] : lines;
}

function fits(lines: LyricLine[], duration: number | null): boolean {
  if (!duration) return true;
  const stated = lines[0]?.durationMs;
  return stated ? Math.abs(stated - duration) <= 3000 : (lines.at(-1)?.time ?? 0) <= duration + 2000;
}

export function estimate(line: LyricLine, next: LyricLine | undefined): LyricWord[] {
  const tokens = line.text.match(/\S+\s*/gu) ?? [];
  if (tokens.length < 2) return line.words;
  const weights = tokens.map((token) => Math.min(7, Math.max(1.8, Array.from(token.trim()).length)) + (/[,.!?;:]\s*$/.test(token) ? 0.7 : 0));
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  const gap = Math.max(1, (next?.time ?? line.time + 4000) - line.time);
  const span = Math.min(gap, Math.max(singingSpan(line.text, gap), Math.min(2800, tokens.length * 160)));
  let cursor = line.time;
  return tokens.map((token, index) => {
    const duration = span * weights[index] / total;
    const word = { text: token.trim(), time: cursor, duration, gap: /\s$/.test(token) ? " " : "" };
    cursor += duration;
    return word;
  });
}

/** index of the line being sung at `positionMs`; -1 before the first. */
export function activeLine(lines: readonly LyricLine[], positionMs: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].time <= positionMs) {
      found = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return found;
}

/** how many words of `line` have been sung at `positionMs`. */
export function wordsSung(line: LyricLine | undefined, positionMs: number): number {
  if (!line) return 0;
  let n = 0;
  while (n < line.words.length && line.words[n].time <= positionMs) n++;
  return n;
}

const NOISE =
  /\s*[([](?:official|lyrics?|audio|video|clip|visuali[sz]er|hd|4k|remaster(?:ed)?|live|explicit|paroles)[^)\]]*[)\]]/gi;

/** players that know the real title and artist (not a browser tab). */
const MUSIC_APP = /spotify|applemusic|itunes|deezer|tidal|amazon.*music|zunemusic|foobar|musicbee|aimp|winamp|qobuz/i;

/** "song - remastered 2011", "song - radio edit": the version, not the title. */
const VERSION =
  /\s+[-–—]\s+[^-–—]*\b(?:remaster(?:ed)?|remix|mix|edit|version|live|mono|stereo|acoustic|slowed|sped up|reverb|demo)\b.*$/i;

/**
 * what to search for. browsers report youtube videos as "artist - title
 * (official video)" by the channel, so the title is cleaned and split. music
 * players use " - " for the version instead ("song - remix"): it is dropped.
 */
export function lyricsQuery(title: string, artist: string, appId = ""): { track: string; artist: string } {
  let track = title.replace(NOISE, "").trim();
  let who = artist.replace(/\s*-\s*topic$/i, "").replace(/vevo$/i, "").trim();
  const dash = MUSIC_APP.test(appId) ? null : track.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if (dash) {
    who = dash[1].trim();
    track = dash[2].trim();
  } else {
    track = track.replace(VERSION, "").trim();
  }
  track = track.replace(/\s+[([]?(?:feat\.?|ft\.?)\s.*$/i, "").trim();
  return { track, artist: who };
}

const HEADERS = { "Lrclib-Client": "Quiera (https://github.com/quierapro/quiera-island)" };

interface LrclibTrack {
  duration: number;
  syncedLyrics: string | null;
  trackName?: string;
  artistName?: string;
}

/** netease's word-synced lyrics through the backend; null when unavailable. */
async function fetchWordSynced(track: string, artist: string, durationMs: number | null, precise: boolean): Promise<LyricLine[] | null> {
  try {
    const yrc = await invoke<string | null>("lyrics_word_synced", { title: track, artist, durationMs });
    const lines = yrc ? parseYrc(yrc, precise) : [];
    return lines.length > 0 ? lines : null;
  } catch {
    return null;
  }
}

async function fetchLrclib(state: MediaState, track: string, artist: string, precise: boolean): Promise<LyricLine[] | null> {
  const seconds = state.durationMs ? Math.round(state.durationMs / 1000) : null;

  const exact = new URLSearchParams({ track_name: track, artist_name: artist });
  if (state.album) exact.set("album_name", state.album);
  if (seconds) exact.set("duration", String(seconds));
  const got = await fetch(`https://lrclib.net/api/get?${exact}`, { headers: HEADERS, signal: AbortSignal.timeout(6000) });
  if (got.ok) {
    const hit = (await got.json()) as LrclibTrack;
    if (hit.syncedLyrics) {
      const match = same(hit.trackName ?? "", track) && same(hit.artistName ?? "", artist);
      if (match || !precise) {
        const lines = parseLrc(hit.syncedLyrics, precise);
        return trackLength(lines, match ? hit.duration * 1000 : undefined);
      }
    }
  }

  const search = new URLSearchParams({ track_name: track, artist_name: artist });
  const found = await fetch(`https://lrclib.net/api/search?${search}`, { headers: HEADERS, signal: AbortSignal.timeout(6000) });
  if (!found.ok) {
    // a server error is temporary: worth asking again later.
    if (found.status >= 500 || found.status === 429) throw new Error(`lrclib ${found.status}`);
    return null;
  }
  const list = (await found.json()) as LrclibTrack[];
  const close = (t: LrclibTrack) => seconds === null || Math.abs(t.duration - seconds) <= 3;
  const hit = list.find((t) => t.syncedLyrics && close(t) && (!precise || (
    same(t.trackName ?? "", track) && same(t.artistName ?? "", artist)
  )));
  return hit?.syncedLyrics ? trackLength(
    parseLrc(hit.syncedLyrics, precise),
    same(hit.trackName ?? "", track) && same(hit.artistName ?? "", artist) ? hit.duration * 1000 : undefined,
  ) : null;
}

const normalized = (name: string) => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const same = (name: string, match: string) => normalized(name) === normalized(match);

async function json<T>(url: string, search: URLSearchParams, signal: AbortSignal): Promise<T | null> {
  const response = await fetch(`${url}?${search}`, { credentials: "omit", signal });
  return response.ok ? response.json() as Promise<T> : null;
}

function credit(lines: LyricLine[], info: LyricCredit): LyricLine[] {
  if (lines[0]) lines[0].credit = info;
  return lines;
}

interface Unison {
  song: string;
  artist: string;
  videoId: string;
  format: string;
  lyrics: string;
  matchedBy?: string;
  submitter?: { displayName: string; keyId: string };
}

async function unison(state: MediaState, track: string, artist: string, signal: AbortSignal): Promise<LyricLine[]> {
  const params = new URLSearchParams({ song: track, artist });
  if (state.durationMs) params.set("duration", String(Math.round(state.durationMs / 1000)));
  const response = await json<{ data?: Unison }>("https://unison.betterlyrics.org/lyrics", params, signal);
  const hit = response?.data;
  if (!hit || hit.matchedBy === "linked_video" || !same(hit.song, track) || !same(hit.artist, artist)
    || !/^[a-zA-Z0-9_-]{11}$/.test(hit.videoId) || !hit.submitter?.displayName || !hit.submitter.keyId
    || hit.lyrics.length > 256 * 1024) return [];
  const lines = hit.format === "ttml" ? parseTtml(hit.lyrics) : hit.format === "lrc" ? parseLrc(hit.lyrics, true) : [];
  if (!fits(lines, state.durationMs)) return [];
  return credit(lines, {
    label: "Unison", url: `https://unison.betterlyrics.org/song/${hit.videoId}`,
    author: hit.submitter.displayName,
    authorUrl: `https://unison.betterlyrics.org/curator/${encodeURIComponent(hit.submitter.keyId)}`,
  });
}

interface Amll {
  id: number;
  musicNames: string[];
  artistNames: string[];
  albumNames: string[];
  lyrics?: string;
}

async function amll(state: MediaState, track: string, artist: string, signal: AbortSignal): Promise<LyricLine[]> {
  const base = "https://api.amll.dev/v1/lyrics/";
  const params = new URLSearchParams({ musicName: track, artistName: artist, pageSize: "8" });
  const result = await json<{ data?: { items: Amll[] } }>(base + "search", params, signal);
  const matches = result?.data?.items.filter((row) =>
    Number.isSafeInteger(row.id) && row.musicNames.some((name) => same(name, track))
    && row.artistNames.some((name) => same(name, artist))) ?? [];
  const album = matches.find((row) => row.albumNames.some((name) => same(name, state.album)));
  const match = album ?? (matches.length === 1 ? matches[0] : undefined);
  if (!match) return [];
  const item = await json<{ data?: Amll }>(base + "get", new URLSearchParams({ id: String(match.id) }), signal);
  const text = item?.data?.lyrics;
  if (!text || text.length > 256 * 1024) return [];
  const lines = parseTtml(text);
  if (!fits(lines, state.durationMs)) return [];
  return credit(lines, { label: "AMLL TTML DB", url: "https://github.com/amll-dev/amll-ttml-db" });
}

async function better(state: MediaState, track: string, artist: string): Promise<LyricLine[]> {
  const text = await invoke<string | null>("lyrics_better", { title: track, artist, album: state.album, durationMs: state.durationMs });
  const lines = text ? parseTtml(text) : [];
  return fits(lines, state.durationMs) ? credit(lines, { label: "Better Lyrics", url: "https://docs.betterlyrics.org/" }) : [];
}

async function fetchLyrics(
  state: MediaState, netease: boolean, precise: boolean, fallback: (lines: LyricLine[]) => void,
): Promise<LyricLine[] | null> {
  if (precise && LINUX) {
    const local = await invoke<string | null>("lyrics_local", {
      source: state.source, title: state.title, artist: state.artist,
    }).catch(() => null);
    if (local) {
      const lines = local.trimStart().startsWith("<") ? parseTtml(local)
        : /\[\d+,\d+\]\(\d+,/.test(local) ? parseYrc(local, true)
        : parseLrc(local, true);
      if (lines.some((line) => line.text)) return lines;
    }
  }
  const { track, artist } = lyricsQuery(state.title, state.artist, state.appId);
  if (!track || !artist) return null;
  if (!precise) {
    const word = netease ? await fetchWordSynced(track, artist, state.durationMs, false) : null;
    return word ?? fetchLrclib(state, track, artist, false);
  }
  const timed = (lines: LyricLine[] | null) => lines?.some((line) => line.wordSync) ? lines : null;
  const official = fetchLrclib(state, track, artist, true).then((lines) => {
    if (lines?.some((line) => line.text)) fallback(lines);
    return { lines } as const;
  }, (error: unknown) => ({ error } as const));
  const budget = AbortSignal.timeout(4200);
  const primary = await unison(state, track, artist, budget).catch(() => []);
  const exact = timed(primary);
  if (exact) return exact;
  const alternatives = [
    amll(state, track, artist, AbortSignal.timeout(4800)),
    better(state, track, artist),
    ...(netease ? [fetchWordSynced(track, artist, state.durationMs, true)] : []),
  ];
  const refined = await Promise.any(alternatives.map(async (candidate) => {
    const synced = timed(await candidate);
    if (!synced) throw new Error("Word timing unavailable");
    return synced;
  })).catch(() => null);
  if (refined) return refined;
  const found = await official;
  if ("lines" in found && found.lines?.length) return found.lines;
  if (primary.length) return primary;
  if ("error" in found) throw found.error;
  return null;
}

/** results per track, so going back to a song does not ask again. */
const cache = new Map<string, LyricLine[] | null>();
const pending = new Map<string, Promise<LyricLine[] | null>>();
const listeners = new Map<string, Set<() => void>>();

/** after a network or server error, the next try. */
const RETRY_MS = 30_000;

/** the synced lyrics of the current track: undefined while loading, null if none. */
/**
 * lines moved by `offsetMs` (positive: later), so a source a little ahead
 * or behind the track can be set right.
 */
export function shiftLines(lines: LyricLine[], offsetMs: number): LyricLine[] {
  if (offsetMs === 0) return lines;
  return lines.map((line) => ({
    ...line,
    time: Math.max(0, line.time + offsetMs),
    words: line.words.map((w) => ({ ...w, time: Math.max(0, w.time + offsetMs) })),
  }));
}

/** the synced lyrics of the current track, as the settings want them. */
export function useLyrics(state: MediaState | null | undefined): LyricLine[] | null | undefined {
  const { lyrics, lyricsOffsetMs, netease, songsV2 } = useSettings().media;
  const lines = useTrackLyrics(lyrics ? state : null, netease, songsV2);
  const offset = lyricsOffsetMs + useSongSync(state);
  return useMemo(() => (lines ? shiftLines(lines, offset) : lines), [lines, offset]);
}

/** the synced lyrics of a track: undefined while loading, null if none. */
function useTrackLyrics(state: MediaState | null | undefined, netease: boolean, precise: boolean): LyricLine[] | null | undefined {
  const track = state ? trackKey(state) : null;
  const key = state && track ? JSON.stringify([track, state.source, state.album, state.durationMs, netease, precise]) : null;
  const [attempt, rerender] = useState(0);

  useEffect(() => {
    if (!key || !state) return;
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const queue = listeners.get(key) ?? new Set<() => void>();
    listeners.set(key, queue);
    const refresh = () => rerender((n) => n + 1);
    queue.add(refresh);
    const cleanup = () => {
      live = false;
      queue.delete(refresh);
      if (queue.size === 0) listeners.delete(key);
      clearTimeout(retry);
    };
    let request = pending.get(key);
    if (!request && cache.has(key)) return cleanup;
    if (!request) {
      const publish = (lines: LyricLine[] | null) => {
        if (cache.size >= 32 && !cache.has(key)) {
          const first = cache.keys().next().value;
          if (first) cache.delete(first);
        }
        cache.set(key, lines?.length ? trackLength(lines, lines[0].durationMs ?? cache.get(key)?.[0]?.durationMs) : null);
      };
      request = fetchLyrics(state, netease, precise, (lines) => {
        const current = cache.get(key);
        if (!pending.has(key) || current?.some((line) => line.wordSync)) {
          if (!current?.length || current[0].durationMs || !lines[0]?.durationMs) return;
          cache.set(key, trackLength(current, lines[0].durationMs));
        } else {
          publish(lines);
        }
        listeners.get(key)?.forEach((refresh) => refresh());
      });
      pending.set(key, request);
      request.then(publish, () => {}).finally(() => pending.delete(key));
    }
    request.then(
      () => live && rerender((n) => n + 1),
      () => {
        if (live) retry = setTimeout(() => rerender((n) => n + 1), RETRY_MS);
      },
    );
    return cleanup;
    // only a new track (or a retry) triggers a request; position updates do not.
  }, [key, attempt]);

  if (!key) return null;
  return cache.has(key) ? cache.get(key) : undefined;
}

/**
 * the font size that fits `width`: lines stay on one row and shrink when
 * they are long, down to `min` (then they end with an ellipsis). rounded
 * down to half pixels.
 */
export function fitFontSize(naturalWidth: number, width: number, size: number, min: number): number {
  if (naturalWidth <= width || naturalWidth === 0) return size;
  return Math.max(min, Math.floor(((size * width) / naturalWidth) * 2) / 2);
}
