/**
 * keeps the island window's region (where it draws and takes clicks) on the
 * shell. the region follows the shell's *target* shape, not its animated
 * size, so it is already right when the shell starts growing. when the shell
 * shrinks, the previous rectangles are held a little longer so the animation
 * leaving them is not clipped. (idea from bloom's windowregion.ts; this is an
 * independent implementation.)
 */
import { useEffect, useRef } from "react";
import { setIslandRegion, type RegionRect } from "../ipc/island";

export interface HeldRegion {
  rects: RegionRect[];
  until: number;
}

export interface RegionState {
  current: RegionRect[];
  held: HeldRegion[];
}

export const EMPTY_REGION: RegionState = { current: [], held: [] };

export function regionKey(rects: readonly RegionRect[]): string {
  return rects.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join(";");
}

/**
 * folds the rectangles wanted now into the region. returns the rectangles to
 * apply and when the next held region expires (null if none is held).
 */
export function nextRegion(
  state: RegionState,
  wanted: RegionRect[],
  now: number,
  holdMs: number,
): { state: RegionState; rects: RegionRect[]; nextExpiry: number | null } {
  let held = state.held;
  if (state.current.length > 0 && regionKey(wanted) !== regionKey(state.current)) {
    held = [...held, { rects: state.current, until: now + holdMs }];
  }
  held = held.filter((h) => h.until > now);
  const rects = [...wanted, ...held.flatMap((h) => h.rects)];
  const nextExpiry = held.length > 0 ? Math.min(...held.map((h) => h.until)) : null;
  return { state: { current: wanted, held }, rects, nextExpiry };
}

/** calls `callback` whenever the display scale (device pixel ratio) changes. */
function onScaleChange(callback: () => void): () => void {
  let query: MediaQueryList | null = null;
  const changed = () => {
    arm();
    callback();
  };
  // a resolution query matches only the ratio it was made for, so it is
  // re-armed for the new ratio on every change.
  const arm = () => {
    query?.removeEventListener("change", changed);
    query = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    query.addEventListener("change", changed);
  };
  arm();
  return () => query?.removeEventListener("change", changed);
}

/**
 * applies `wanted` as the window region, holding shrunk-away rectangles for
 * `holdMs`. re-sent when the display scale changes, since the backend
 * converts to physical pixels.
 */
export function useIslandRegion(wanted: RegionRect[], holdMs: number): void {
  const state = useRef<RegionState>(EMPTY_REGION);
  const latest = useRef(wanted);
  const sent = useRef<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  latest.current = wanted;
  const key = regionKey(wanted);

  useEffect(() => {
    const update = (force = false) => {
      const next = nextRegion(state.current, latest.current, performance.now(), holdMs);
      state.current = next.state;
      const nextKey = regionKey(next.rects);
      if (force || nextKey !== sent.current) {
        sent.current = nextKey;
        setIslandRegion(next.rects).catch((e: unknown) => console.warn("set_island_region failed", e));
      }
      if (timer.current) clearTimeout(timer.current);
      timer.current =
        next.nextExpiry === null ? null : setTimeout(() => update(), next.nextExpiry - performance.now() + 5);
    };
    update();
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, [key, holdMs]);

  useEffect(
    () =>
      onScaleChange(() => {
        sent.current = null;
        setIslandRegion([...state.current.current, ...state.current.held.flatMap((h) => h.rects)]).catch(
          (e: unknown) => console.warn("set_island_region failed", e),
        );
      }),
    [],
  );
}
