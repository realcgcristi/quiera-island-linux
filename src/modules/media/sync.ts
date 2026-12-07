import { useSyncExternalStore } from "react";
import type { MediaState } from "../../ipc/media";
import { readLocal, writeLocal } from "../local";

const KEY = "quiera.lyric-sync";
const offsets = new Map(readLocal<[string, number][]>(KEY, [], (items) => Array.isArray(items) && items.every((item) =>
  Array.isArray(item) && typeof item[0] === "string" && Number.isFinite(item[1]) && Math.abs(item[1]) <= 5000)));
const listeners = new Set<() => void>();

function key(state: MediaState | null | undefined): string | null {
  if (!state?.title) return null;
  return JSON.stringify([state.title, state.artist, state.album].map((part) => part.trim().toLowerCase()));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useSongSync(state: MediaState | null | undefined): number {
  const song = key(state);
  return useSyncExternalStore(subscribe, () => song ? offsets.get(song) ?? 0 : 0);
}

export function setSongSync(state: MediaState, offset: number): void {
  const song = key(state);
  if (!song || !Number.isFinite(offset)) return;
  offsets.delete(song);
  if (offset) offsets.set(song, Math.max(-5000, Math.min(5000, offset)));
  if (offsets.size > 200) offsets.delete(offsets.keys().next().value!);
  writeLocal(KEY, [...offsets]);
  for (const listener of listeners) listener();
}
