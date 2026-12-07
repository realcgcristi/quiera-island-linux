// SPDX-License-Identifier: GPL-3.0-only
//
// Parts of the player are adapted from Bloom's CompactMediaPlayer and media
// controls (src/CompactMediaPlayer.tsx and src/App.tsx, commit fa32e83,
// https://github.com/SehajveerSingh2005/bloom), Copyright © 2026 Sehajveer
// Singh, GPL-3.0-only: the cover flip between tracks, the skip buttons' push
// animation and the seekable progress bar.
// Changes: driven by Quiera's media store and module sizes; own glyphs
// instead of SF Symbols; commands sent at once instead of after the skip
// animation; progress drawn per frame with a transform; new layout with
// synced lyrics, shuffle and repeat; accent colour from the cover.

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import {
  AnimatePresence,
  motion,
  useAnimate,
  useMotionValue,
  useMotionValueEvent,
  useReducedMotion,
  type MotionValue,
} from "motion/react";
import * as media from "../../ipc/media";
import type { MediaState } from "../../ipc/media";
import { LINUX } from "../../ipc/capabilities";
import { openLink } from "../../ipc/notifications";
import type { Size } from "../../island/geometry";
import type { Surface } from "../../machine/island-machine";
import { NoteIcon, PauseIcon, PlayIcon, RepeatIcon, ShuffleIcon, SkipIcon } from "./icons";
import { activeLine, estimate, fitFontSize, joinSyllables, useLyrics, wordsSung, type LyricLine } from "./lyrics";
import { Marquee } from "./Marquee";
import { formatRemaining, formatTime, positionAt, trackKey } from "./progress";
import { setOptimisticPlaying, useMedia } from "./store";
import { setSongSync, useSongSync } from "./sync";
import { useT } from "../../i18n";
import { useSettings } from "../../settings/store";
import "./media.css";

const ignore = () => {};

/** sizes of the media views; lyrics make room for themselves. */
export function mediaSize(
  surface: Surface,
  state: MediaState | null | undefined,
  lyrics: "word" | "phrase" | null,
  songsV2 = false,
): Size | undefined {
  const hasLyrics = lyrics !== null;
  // one real word at a time needs little room; an estimated half-phrase more.
  if (surface === "activity") {
    if (hasLyrics) return [352, 34, 17];
    return undefined;
  }
  if (surface === "expanded") {
    if (!state) return undefined;
    return hasLyrics ? [650, songsV2 ? 192 : 176, 30] : [400, 176, 30];
  }
  return undefined;
}

/** playback clock updates, at most this often. */
const CLOCK_INTERVAL_MS = 1000 / 30;

/**
 * playback position in ms as a motion value, advanced up to 30 times a second while
 * playing (no react render per frame).
 */
function usePlaybackClock(state: MediaState): MotionValue<number> {
  const clock = useMotionValue(positionAt(state, Date.now()) ?? 0);
  const key = `${trackKey(state)}:${state.source}`;
  const sample = useRef({ key, position: clock.get(), at: performance.now(), rate: 0, seek: state.seekRevision });
  useLayoutEffect(() => {
    const now = performance.now();
    const previous = sample.current;
    const measured = positionAt(state, Date.now());
    const same = previous.key === key && previous.seek === state.seekRevision;
    const limit = state.durationMs ?? Infinity;
    const current = Math.min(limit, Math.max(clock.get(), previous.position + (now - previous.at) * previous.rate));
    const reported = measured ?? (same ? current : 0);
    const rate = state.playing && measured !== null ? (state.rate ?? 1) : 0;
    const error = reported - current;
    const continuous = same && state.seekRevision !== undefined && previous.rate > 0 && rate > 0 && Math.abs(error) < 1250;
    const jitter = same && rate > 0 && error < 0 && error > -90;
    const correction = continuous ? Math.max(-0.15, Math.min(0.15, error / 1600)) : 0;
    const position = continuous ? current : reported;
    sample.current = { key, position, at: now, rate: rate * (1 + correction), seek: state.seekRevision };
    if (continuous || !jitter) clock.set(position);
  }, [state.positionMs, state.positionAt, state.durationMs, state.playing, state.rate, state.seekRevision, clock, key]);
  const running = state.playing && state.positionMs !== null && state.rate !== 0;
  useEffect(() => {
    if (!running) return;
    let frame = 0;
    let last = 0;
    const tick = (now: number) => {
      if (now - last >= CLOCK_INTERVAL_MS) {
        last = now;
        const { position, at, rate } = sample.current;
        const next = Math.min(state.durationMs ?? Infinity, position + Math.max(0, now - at) * rate);
        if (next > clock.get()) clock.set(next);
      }
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [state.durationMs, running, clock]);
  return clock;
}

/** cover art with bloom's flip between tracks; a note when there is none. */
function Art({ url, size, radius, flat = false }: { url: string | null; size: number; radius: number; flat?: boolean }) {
  const away = flat ? { scale: 0.96, opacity: 0 } : { rotateY: 90, opacity: 0 };
  const here = flat ? { scale: 1, opacity: 1 } : { rotateY: 0, opacity: 1 };
  return (
    <div className="media-art" style={{ width: size, height: size, borderRadius: radius }}>
      <AnimatePresence mode="wait" initial={false}>
        {url ? (
          <motion.img
            key={url}
            src={url}
            alt=""
            draggable={false}
            initial={away}
            animate={here}
            exit={flat ? away : { rotateY: -90, opacity: 0 }}
            transition={{ duration: flat ? 0.18 : 0.3, ease: "easeInOut" }}
          />
        ) : (
          <motion.div
            key="none"
            className="media-art-none"
            initial={away}
            animate={here}
            exit={flat ? away : { rotateY: -90, opacity: 0 }}
            transition={{ duration: flat ? 0.18 : 0.3, ease: "easeInOut" }}
          >
            <NoteIcon size={Math.round(size * 0.45)} />
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/** activity bars. decorative for now: they move with playback, not with the sound. */
function Bars({ playing, height = 12 }: { playing: boolean; height?: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  const scheduled = LINUX && playing;
  useLayoutEffect(() => {
    if (!scheduled || !ref.current) return;
    const bars = Array.from(ref.current.querySelectorAll("i"));
    const offsets = [0, 300, 600, 150];
    const began = performance.now();
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const elapsed = performance.now() - began;
      let next = 180;
      for (const [index, bar] of bars.entries()) {
        const phase = (elapsed + offsets[index]) % 1800;
        const step = Math.floor(phase / 180);
        const level = step < 5 ? step : 9 - step;
        bar.style.transform = `scaleY(${0.3 + level * 0.175})`;
        next = Math.min(next, 180 - (phase % 180) + (step % 5 === 4 ? 180 : 0));
      }
      timer = setTimeout(tick, Math.max(4, Math.ceil(next)));
    };
    tick();
    return () => {
      clearTimeout(timer);
      for (const bar of bars) bar.style.removeProperty("transform");
    };
  }, [scheduled]);
  return (
    <span ref={ref} className={`media-bars ${scheduled ? "media-bars--scheduled" : playing ? "media-bars--playing" : ""}`} style={{ height }} aria-hidden="true">
      <i />
      <i />
      <i />
      <i />
    </span>
  );
}

function accentStyle(accent: string): CSSProperties {
  return { "--accent": accent } as CSSProperties;
}

/**
 * follows the line and the number of words sung, rendering only when one of
 * them changes (not every frame).
 */
function useSungWords(lines: LyricLine[], clock: MotionValue<number>): { index: number; sung: number } {
  const initial = () => {
    const index = activeLine(lines, clock.get());
    return { index, sung: wordsSung(lines[index], clock.get()) };
  };
  const [at, setAt] = useState(initial);
  const ref = useRef(at);
  const update = (pos: number) => {
    const index = activeLine(lines, pos);
    const sung = wordsSung(lines[index], pos);
    if (index !== ref.current.index || sung !== ref.current.sung) {
      ref.current = { index, sung };
      setAt(ref.current);
    }
  };
  useMotionValueEvent(clock, "change", update);
  useLayoutEffect(() => update(clock.get()), [lines, clock]);
  return at;
}

function CurrentLine({ lines, state }: { lines: LyricLine[]; state: MediaState }) {
  const { positionMs, positionAt: at, playing, rate, durationMs } = state;
  const [index, setIndex] = useState(() => activeLine(lines, positionAt(state, Date.now()) ?? 0));
  useLayoutEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const speed = rate ?? 1;
    const update = () => {
      const position = positionAt({ positionMs, positionAt: at, playing, rate, durationMs }, Date.now());
      const line = activeLine(lines, position ?? 0);
      setIndex(line);
      const next = lines[line + 1];
      if (playing && at > 0 && speed > 0 && position !== null && next && (durationMs === null || next.time <= durationMs)) {
        timer = setTimeout(update, Math.max(4, Math.ceil((next.time - position) / speed)));
      }
    };
    update();
    return () => clearTimeout(timer);
  }, [lines, positionMs, at, playing, rate, durationMs]);
  const text = lines[index]?.text || state.title;
  return <div className="media-word"><span className="media-word-text">{text}</span></div>;
}

/** compact pill while music plays: cover, the word being sung, bars. */
export function MediaActivity() {
  const { state, accent } = useMedia();
  const lines = useLyrics(state);
  return (
    <div className="media-activity" style={accentStyle(accent)}>
      <Art url={state?.artwork ?? null} size={20} radius={6} />
      {state && lines && <CurrentLine key={trackKey(state)} lines={lines} state={state} />}
      <Bars playing={state?.playing ?? false} />
    </div>
  );
}
/** a new track: cover, title and artist for a moment. */
export function MediaPeek() {
  const t = useT().media;
  const { state, accent } = useMedia();
  return (
    <div className="media-peek" style={accentStyle(accent)}>
      <Art url={state?.artwork ?? null} size={28} radius={8} />
      <div className="media-text">
        <Marquee text={state?.title || t.nowPlaying} className="media-title" />
        <span className="media-artist">{state?.artist}</span>
      </div>
      <Bars playing={state?.playing ?? false} />
    </div>
  );
}

/** previous / next with bloom's push animation: the glyph slides out, a twin slides in. */
function SkipButton({ back, disabled, onPress }: { back: boolean; disabled: boolean; onPress(): void }) {
  const t = useT().media;
  const [scope, animateIn] = useAnimate();
  const dir = back ? -1 : 1;
  const press = () => {
    if (disabled) return;
    onPress();
    const ease = [0.4, 0, 0.2, 1] as const;
    animateIn(".skip-front", { x: [0, 26 * dir] }, { duration: 0.18, ease });
    animateIn(".skip-back", { x: [-26 * dir, 0] }, { duration: 0.18, ease });
  };
  return (
    <motion.button
      className="media-btn"
      disabled={disabled}
      onClick={(e) => {
        e.stopPropagation();
        press();
      }}
      whileTap={disabled ? undefined : { scale: 0.9 }}
      aria-label={back ? t.previous : t.next}
    >
      <span ref={scope} className="skip-wrap">
        <span className="skip-layer skip-back" style={{ transform: `translateX(${-26 * dir}px)` }}>
          <SkipIcon size={22} back={back} />
        </span>
        <span className="skip-layer skip-front">
          <SkipIcon size={22} back={back} />
        </span>
      </span>
    </motion.button>
  );
}

function PlayButton({ state }: { state: MediaState }) {
  const t = useT().media;
  return (
    <motion.button
      className="media-btn media-btn--play"
      disabled={!state.canPlayPause}
      onClick={(e) => {
        e.stopPropagation();
        setOptimisticPlaying(!state.playing);
        media.playPause().catch(ignore);
      }}
      whileTap={{ scale: 0.92 }}
      aria-label={state.playing ? t.pause : t.play}
    >
      <AnimatePresence mode="wait" initial={false}>
        <motion.span
          key={state.playing ? "pause" : "play"}
          className="media-btn-glyph"
          initial={{ opacity: 0, scale: 0.7 }}
          animate={{ opacity: 1, scale: 1 }}
          exit={{ opacity: 0, scale: 0.7 }}
          transition={{ duration: 0.12 }}
        >
          {state.playing ? <PauseIcon size={28} /> : <PlayIcon size={28} />}
        </motion.span>
      </AnimatePresence>
    </motion.button>
  );
}

const NEXT_REPEAT: Record<media.RepeatMode, media.RepeatMode> = { none: "list", list: "track", track: "none" };

function ShuffleButton({ state }: { state: MediaState }) {
  const t = useT().media;
  const on = state.shuffle === true;
  return (
    <motion.button
      className={`media-btn media-btn--small ${on ? "media-btn--on" : ""}`}
      disabled={!state.canShuffle || state.shuffle === null}
      onClick={(e) => {
        e.stopPropagation();
        media.setShuffle(!on).catch(ignore);
      }}
      whileTap={{ scale: 0.9 }}
      aria-label={t.shuffle}
      aria-pressed={on}
    >
      <ShuffleIcon size={18} />
    </motion.button>
  );
}

function RepeatButton({ state }: { state: MediaState }) {
  const t = useT().media;
  const mode = state.repeat ?? "none";
  return (
    <motion.button
      className={`media-btn media-btn--small ${mode !== "none" ? "media-btn--on" : ""}`}
      disabled={!state.canRepeat || state.repeat === null}
      onClick={(e) => {
        e.stopPropagation();
        media.setRepeat(NEXT_REPEAT[mode]).catch(ignore);
      }}
      whileTap={{ scale: 0.9 }}
      aria-label={t.repeat}
    >
      <RepeatIcon size={18} one={mode === "track"} />
    </motion.button>
  );
}

/**
 * elapsed time, bar and time left. the bar follows the clock with a
 * transform (no layout); the times re-render only when a second changes.
 */
function Progress({ state, clock, duration }: { state: MediaState; clock: MotionValue<number>; duration: number | null }) {
  const t = useT().media;
  const length = duration ?? 0;
  const ratio = (pos: number) => length > 0 ? Math.max(0, Math.min(1, pos / length)) : 0;
  const fraction = useMotionValue(ratio(clock.get()));
  const [dragging, setDragging] = useState<number | null>(null);
  const [second, setSecond] = useState(() => Math.floor(clock.get() / 1000));
  const pointer = useRef<{ id: number; x: number; moved: boolean } | null>(null);
  const shown = dragging ?? second * 1000;
  const seek = state.canSeek && length > 0 && state.positionMs !== null;
  useLayoutEffect(() => fraction.set(ratio(clock.get())), [length, clock, fraction]);
  useMotionValueEvent(clock, "change", (pos) => {
    fraction.set(ratio(pos));
    const s = Math.floor(pos / 1000);
    if (s !== second) setSecond(s);
  });
  const point = (event: PointerEvent<HTMLInputElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    return Math.max(0, Math.min(1, (event.clientX - bounds.left) / Math.max(1, bounds.width))) * length;
  };
  const cancel = () => {
    pointer.current = null;
    setDragging(null);
  };
  return (
    <div className="media-progress">
      <span className="media-time">{state.positionMs === null ? "--:--" : formatTime(shown)}</span>
      <div className="media-track" title={duration === null ? t.unknownDuration : undefined}>
        <motion.div className="media-fill" style={{ scaleX: dragging !== null ? ratio(dragging) : fraction }} />
        {seek && (
          <input type="range" className="media-seek" min={0} max={length} step={1000}
            value={Math.min(length, shown)}
            onPointerDown={(event) => {
              if (event.button !== 0 || pointer.current) return;
              event.preventDefault();
              event.stopPropagation();
              event.currentTarget.setPointerCapture(event.pointerId);
              pointer.current = { id: event.pointerId, x: event.clientX, moved: false };
            }}
            onPointerMove={(event) => {
              const drag = pointer.current;
              if (!drag || drag.id !== event.pointerId) return;
              if (Math.abs(event.clientX - drag.x) >= 5) drag.moved = true;
              if (drag.moved) setDragging(point(event));
            }}
            onPointerUp={(event) => {
              const drag = pointer.current;
              if (!drag || drag.id !== event.pointerId) return;
              const to = point(event);
              const width = Math.max(1, event.currentTarget.getBoundingClientRect().width);
              const distance = Math.abs(to - clock.get()) / length * width;
              if (drag.moved || distance >= 7) media.seek(Math.round(to)).catch(ignore);
              cancel();
            }}
            onPointerCancel={cancel}
            onLostPointerCapture={cancel}
            onChange={(event) => {
              if (!pointer.current) media.seek(Number(event.currentTarget.value)).catch(ignore);
            }}
            onClick={(event) => event.stopPropagation()}
            aria-label={t.position}
          />
        )}
      </div>
      <span className="media-time media-time--end">{duration === null ? "--:--" : formatRemaining(shown, duration)}</span>
    </div>
  );
}

/** height of one lyrics row and of the window (five rows). */
const ROW = 27;
const LYRICS_HEIGHT = ROW * 5;
/** rows above the current line: the one sung just before stays in view. */
const ROWS_ABOVE = 1;
const LYRIC_FONT = { size: 15, min: 10, weight: 800 };

let measureCanvas: HTMLCanvasElement | null = null;

/** each line's font size for a column `width` px wide. */
function useFittedSizes(lines: LyricLine[], width: number, font = LYRIC_FONT): number[] {
  const [sizes, setSizes] = useState<number[]>([]);
  useEffect(() => {
    if (width <= 0) return;
    measureCanvas ??= document.createElement("canvas");
    const ctx = measureCanvas.getContext("2d");
    if (!ctx) return;
    const family = getComputedStyle(document.documentElement).getPropertyValue("--font-display");
    ctx.font = `${font.weight} ${font.size}px ${family}`;
    setSizes(
      lines.map((l) => fitFontSize(ctx.measureText(l.text || "♪").width, width, font.size, font.min)),
    );
  }, [lines, width, font]);
  return sizes;
}

function useFollow(index: number, row: number) {
  const box = useRef<HTMLDivElement>(null);
  const previous = useRef<number | null>(null);
  const [width, setWidth] = useState(0);
  const [top, setTop] = useState(0);
  const reduce = useReducedMotion();
  const preference = useSettings().general.motion;
  const smooth = preference === "full" || (preference === "system" && !reduce);
  const target = Math.max(0, index) * row;

  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    const resize = () => setWidth(node.clientWidth);
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    resize();
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const node = box.current;
    if (!node) return;
    const animate = previous.current !== null && smooth && Math.abs(node.scrollTop - target) <= row * 3;
    previous.current = index;
    if (animate) node.scrollTo({ top: target, behavior: "smooth" });
    else {
      node.scrollTop = target;
      setTop(Math.floor(node.scrollTop / row));
    }
  }, [index, row, smooth, target]);

  const scroll = () => setTop(Math.floor((box.current?.scrollTop ?? 0) / row));
  const wheel = (event: React.WheelEvent) => {
    if (Math.abs(event.deltaY) >= Math.abs(event.deltaX)) event.stopPropagation();
  };
  const recenter = () => {
    if (box.current) box.current.scrollTop = target;
    scroll();
  };
  return { box, width, top, scroll, wheel, recenter, browsing: Math.abs(top * row - target) > row * 2 };
}

/**
 * synced lyrics, one phrase per row. in the current line each word turns
 * white when it is sung; the other lines are dimmer and softer the further
 * they are. clicking a line jumps there.
 */
function Lyrics({ lines, clock, canSeek }: { lines: LyricLine[]; clock: MotionValue<number>; canSeek: boolean }) {
  const t = useT().media;
  const { index, sung } = useSungWords(lines, clock);
  const follow = useFollow(index, ROW);
  const sizes = useFittedSizes(lines, follow.width);

  return (
    <div ref={follow.box} className="lyrics" style={{ height: LYRICS_HEIGHT }}
      onWheel={follow.wheel} tabIndex={0} role="region" aria-label={t.lyrics}>
      <div className="lyrics-track" style={{ paddingTop: ROWS_ABOVE * ROW, paddingBottom: LYRICS_HEIGHT - 2 * ROW }}>
        {lines.map((line, i) => (
          <div
            key={i}
            className={`lyric ${canSeek ? "lyric--seek" : ""}`}
            data-distance={Math.min(3, Math.abs(i - index))}
            style={{ height: ROW, fontSize: sizes[i] ?? LYRIC_FONT.size }}
            onClick={(e) => {
              e.stopPropagation();
              if (canSeek) media.seek(line.time).catch(ignore);
            }}
          >
            {i === index && line.words.length > 0
              ? line.words.map((w, k) => (
                  <span key={k} className={`lyric-word ${k < sung ? "lyric-word--sung" : ""}`}>
                    {w.text}{" "}
                  </span>
                ))
              : line.text || "♪"}
          </div>
        ))}
      </div>
    </div>
  );
}

const V2_FONT = { size: 17, min: 11, weight: 750 };
const V2_ROW = 29;
const V2_HEIGHT = 134;

function LyricsSync({ state }: { state: MediaState }) {
  const t = useT().media;
  const offset = useSongSync(state);
  const [shown, show] = useState(false);
  const controls = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!shown) return;
    const close = (event: globalThis.PointerEvent) => {
      if (event.target instanceof Node && !controls.current?.contains(event.target)) show(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [shown]);
  return <div ref={controls} className="lyrics-sync" onKeyDown={(event) => {
    if (event.key === "Escape" && shown) { event.stopPropagation(); show(false); }
  }}>
    <button type="button" className="lyrics-sync-toggle" aria-expanded={shown} onClick={() => show(!shown)}>{t.songSync}</button>
    {shown && <div className="lyrics-sync-controls">
      <button type="button" aria-label={t.earlier} title={t.earlier} disabled={offset <= -5000} onClick={() => setSongSync(state, offset - 50)}>−</button>
      <output>{offset > 0 ? "+" : ""}{offset} ms</output>
      <button type="button" aria-label={t.later} title={t.later} disabled={offset >= 5000} onClick={() => setSongSync(state, offset + 50)}>+</button>
      <button type="button" aria-label={t.resetSongSync} title={t.resetSongSync} disabled={offset === 0} onClick={() => setSongSync(state, 0)}>↺</button>
    </div>}
  </div>;
}

function Karaoke({ lines, clock, canSeek, state }: { lines: LyricLine[]; clock: MotionValue<number>; canSeek: boolean; state: MediaState }) {
  const t = useT().media;
  const { estimateWords } = useSettings().media;
  const vectors = useMemo(() => lines.map((line, i) => {
    if (line.wordSync) return { ...line, words: joinSyllables(line.words) };
    return estimateWords ? { ...line, words: estimate(line, lines[i + 1]) } : line;
  }), [lines, estimateWords]);
  const { index, sung } = useSungWords(vectors, clock);
  const follow = useFollow(index, V2_ROW);
  const sizes = useFittedSizes(lines, follow.width, V2_FONT);
  const line = vectors[index];
  const timed = line?.wordSync || (line?.words.length ?? 0) > 1;
  const mode = line?.wordSync ? t.timingWord : timed ? t.timingEstimated : t.timingLine;

  const start = Math.max(0, follow.top - 8);
  const credit = lines[0]?.credit;
  return (
    <div className="lyrics-v2-pane">
      <div className="lyrics-v2-info">
        {follow.browsing ? <button type="button" className="lyrics-v2-follow" onClick={follow.recenter}>{t.followLyrics}</button>
          : <span>{mode}</span>}
        {credit && <span className="lyrics-v2-credit">
          <button type="button" onClick={() => openLink(credit.url).catch(ignore)}>{t.lyricsFrom(credit.label)}</button>
          {credit.author && credit.authorUrl && <button type="button"
            onClick={() => openLink(credit.authorUrl!).catch(ignore)}>{credit.author}</button>}
        </span>}
        {state.title && <LyricsSync state={state} />}
      </div>
      <div ref={follow.box} className="lyrics lyrics-v2" style={{ height: V2_HEIGHT }}
        onScroll={follow.scroll} onWheel={follow.wheel} tabIndex={0} role="region" aria-label={t.lyrics} data-browsing={follow.browsing}>
      <div className="lyrics-track" style={{ height: (lines.length - 1) * V2_ROW + V2_HEIGHT }}>
        {vectors.slice(start, follow.top + 13).map((row, i) => {
          const at = start + i;
          const active = at === index;
          const synced = active && (row.wordSync || row.words.length > 1);
          const content = synced ? row.words.map((word, k) => (
            <span key={k} className={k === sung - 1 ? "lyrics-v2-current" : undefined}>
              {word.text}{word.gap ?? " "}
            </span>
          )) : row.text || "♪";
          return (
            <button key={at} type="button" className="lyrics-v2-line"
              data-active={active}
              data-word-sync={synced}
              data-past={at < index}
              data-distance={Math.min(3, Math.abs(at - index))}
              aria-current={active ? "true" : undefined}
              disabled={!canSeek}
              style={{ top: (at + 1) * V2_ROW, height: V2_ROW, fontSize: sizes[at] ?? V2_FONT.size }}
              onClick={(event) => {
                event.stopPropagation();
                if (Math.abs(clock.get() - row.time) > 80) media.seek(row.time).catch(ignore);
              }}
            >{content}</button>
          );
        })}
      </div>
      </div>
    </div>
  );
}

/** the open panel: player on the left, synced lyrics on the right. */
export function MediaExpanded() {
  const { state, accent } = useMedia();
  if (!state) return null;
  return <Player state={state} accent={accent} />;
}

/** swipes closer together than this count as one. */
const SWIPE_PAUSE_MS = 450;

/**
 * dots for the apps playing or paused, as an iphone's page dots: the one
 * shown is a little bar, the ones playing are brighter. a dot shows its app.
 */
function Sources({ state }: { state: MediaState }) {
  const t = useT().media;
  if (state.sources.length < 2) return null;
  return (
    <div className="media-sources" role="tablist" aria-label={t.sources}>
      {state.sources.map((s, i) => (
        <button
          key={s.id}
          role="tab"
          aria-selected={s.id === state.source}
          aria-label={t.source(i + 1, state.sources.length)}
          className={`media-source ${s.id === state.source ? "media-source--on" : ""} ${s.playing ? "media-source--playing" : ""}`}
          onClick={(e) => {
            e.stopPropagation();
            if (s.id !== state.source) media.select(s.id).catch(ignore);
          }}
        >
          <span className="media-source-dot" />
        </button>
      ))}
    </div>
  );
}

/** a sideways swipe (trackpad, tilted wheel) goes to the next or previous source. */
function useSourceSwipe(state: MediaState) {
  const last = useRef(0);
  return (e: React.WheelEvent) => {
    if (state.sources.length < 2 || Math.abs(e.deltaX) < 30 || Math.abs(e.deltaX) < Math.abs(e.deltaY)) return;
    const now = Date.now();
    if (now - last.current < SWIPE_PAUSE_MS) return;
    last.current = now;
    const at = state.sources.findIndex((s) => s.id === state.source);
    const step = e.deltaX > 0 ? 1 : -1;
    const next = state.sources[(at + step + state.sources.length) % state.sources.length];
    if (next) media.select(next.id).catch(ignore);
  };
}

function Player({ state, accent }: { state: MediaState; accent: string }) {
  const t = useT().media;
  const clock = usePlaybackClock(state);
  const lines = useLyrics(state);
  const swipe = useSourceSwipe(state);
  const v2 = useSettings().media.songsV2;
  const LyricView = v2 ? Karaoke : Lyrics;
  return (
    <div className={`media-expanded${v2 ? " media-expanded--v2" : ""}`} style={accentStyle(accent)} onWheel={swipe}>
      <div className="media-player">
        <div className="media-head">
          <Art url={state.artwork} size={60} radius={14} flat={v2} />
          <div className="media-text">
            <Marquee text={state.title || t.unknownTitle} className="media-title media-title--lg" />
            <span className="media-artist">{state.artist}</span>
          </div>
        </div>
        <Progress state={state} clock={clock} duration={state.durationMs ?? lines?.[0]?.durationMs ?? null} />
        <div className="media-controls">
          <ShuffleButton state={state} />
          <SkipButton back disabled={!state.canPrevious} onPress={() => media.previous().catch(ignore)} />
          <PlayButton state={state} />
          <SkipButton back={false} disabled={!state.canNext} onPress={() => media.next().catch(ignore)} />
          <RepeatButton state={state} />
        </div>
        <Sources state={state} />
      </div>
      {lines && <LyricView key={trackKey(state)} lines={lines} clock={clock} canSeek={state.canSeek} state={state} />}
    </div>
  );
}
