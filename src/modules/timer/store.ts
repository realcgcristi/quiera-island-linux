import { useSyncExternalStore } from "react";
import { readLocal, writeLocal } from "../local";
import { ring } from "./chime";
import { paused, resumed, ringing, started, type Timer } from "./state";

export interface EventTimer {
  id: string;
  name: string;
  timer: Timer;
  dismissAt?: number;
}

const KEY = "quiera.timers";
const RING_FOR_MS = 60_000;
export const TIMER_LIMIT = 16;

function valid(entries: EventTimer[]): boolean {
  return Array.isArray(entries) && entries.length <= TIMER_LIMIT && entries.every((entry) => {
    const timer = entry?.timer;
    if (!timer || typeof entry.id !== "string" || typeof entry.name !== "string" || typeof timer.pomodoro !== "boolean"
      || !Number.isFinite(timer.total) || timer.total < 1000 || timer.total >= 86_400_000) return false;
    switch (timer.phase) {
      case "running": return Number.isFinite(timer.endsAt);
      case "paused": return Number.isFinite(timer.left) && timer.left >= 0 && timer.left <= timer.total;
      case "ringing": return Number.isFinite(entry.dismissAt);
      default: return false;
    }
  });
}

let entries: EventTimer[] = [];
let lead: EventTimer | null = null;
let alarm: ReturnType<typeof setTimeout> | undefined;
let silence: (() => void) | null = null;
let loaded = false;
const listeners = new Set<() => void>();

function set(next: EventTimer[], quiet = false) {
  const now = Date.now();
  let chime = false;
  let end = Infinity;
  clearTimeout(alarm);
  entries = next.flatMap((entry) => {
    const { timer } = entry;
    if (timer.phase === "running" && timer.endsAt <= now) {
      if (quiet && now - timer.endsAt >= RING_FOR_MS) return [];
      chime = !quiet;
      const dismissAt = (quiet ? timer.endsAt : now) + RING_FOR_MS;
      end = Math.min(end, dismissAt);
      return [{ ...entry, timer: ringing(timer), dismissAt }];
    }
    if (timer.phase === "ringing") {
      if ((entry.dismissAt ?? 0) <= now) return [];
      end = Math.min(end, entry.dismissAt!);
    }
    if (timer.phase === "running") end = Math.min(end, timer.endsAt);
    return [entry];
  });
  const finished = entries.find((entry) => entry.timer.phase === "ringing");
  let nextEnd = Infinity;
  lead = null;
  for (const entry of entries) {
    if (entry.timer.phase === "running" && entry.timer.endsAt < nextEnd) {
      lead = entry;
      nextEnd = entry.timer.endsAt;
    }
  }
  lead = finished ?? lead ?? entries[0] ?? null;
  if (chime || !finished) {
    silence?.();
    silence = chime ? ring() : null;
  }
  if (Number.isFinite(end)) alarm = setTimeout(() => set(entries), Math.max(0, end - Date.now()));
  writeLocal(KEY, entries);
  for (const listener of listeners) listener();
}

function restore() {
  if (loaded) return;
  loaded = true;
  const saved = readLocal<EventTimer[]>(KEY, [], valid);
  if (saved.length) set(saved, true);
}

export function startTimer(ms: number, pomodoro: boolean, name = ""): void {
  restore();
  if (entries.length >= TIMER_LIMIT || !Number.isFinite(ms) || ms < 1000 || ms >= 86_400_000) return;
  set([{ id: crypto.randomUUID(), name: name.trim().slice(0, 60), timer: started(ms, pomodoro, Date.now()) }, ...entries]);
}

function change(id: string | undefined, edit: (timer: Timer, now: number) => Timer) {
  const key = id ?? lead?.id;
  const now = Date.now();
  set(entries.map((entry) => entry.id === key ? { ...entry, timer: edit(entry.timer, now) } : entry));
}

export function pauseTimer(id?: string): void {
  change(id, paused);
}

export function resumeTimer(id?: string): void {
  change(id, resumed);
}

export function restartTimer(id?: string): void {
  change(id, (timer, now) => started(timer.total, timer.pomodoro, now));
}

export function stopTimer(id?: string): void {
  const key = id ?? lead?.id;
  set(entries.filter((entry) => entry.id !== key));
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  restore();
  return () => listeners.delete(listener);
}

export function useTimer(): Timer | null {
  return useSyncExternalStore(subscribe, () => lead?.timer ?? null);
}

export function useTimers(): EventTimer[] {
  return useSyncExternalStore(subscribe, () => entries);
}
