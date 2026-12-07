import { useEffect, useMemo, useReducer, useRef, useState, type ReactNode, lazy, Suspense } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { createIslandController } from "../machine/controller";
import { AGENTS_ACTIVITY, AGENTS_PEEK, CALENDAR_ACTIVITY, CALENDAR_PEEK, initialState, reduce, surfaceOf, TIMER_ACTIVITY, type Surface, type Tab } from "../machine/island-machine";
import { primaryActivity } from "../machine/arbiter";
import { benchRequested, runBench } from "../dev/bench";
// development only: loaded on demand, so neither it nor its css ships.
const DebugPanel = import.meta.env.DEV ? lazy(() => import("../dev/DebugPanel").then((m) => ({ default: m.DebugPanel }))) : null;
import { getFullscreen, onFullscreen } from "../ipc/system";
import { BIRTH, MAX_ISLAND_HEIGHT, targetBox, targetFor, type ShellTarget, type Size } from "./geometry";
import { IslandShell } from "./IslandShell";
import { useMedia } from "../modules/media/store";
import { useMediaActivity } from "../modules/media/useMediaActivity";
import { lyricsKind, useLyrics } from "../modules/media/lyrics";
import { MediaActivity, MediaExpanded, MediaPeek, mediaSize } from "../modules/media/views";
import { CLOCK_PANEL_SIZE, ClockPanel, IdleClock } from "../modules/clock/Clock";
import { shelfContentSize } from "../modules/shelf/format";
import { ShelfView } from "../modules/shelf/ShelfView";
import { startShelf, useShelf } from "../modules/shelf/store";
import { useFileDrop } from "../modules/shelf/useFileDrop";
import { TAB_BAR_HEIGHT, TabBar } from "./TabBar";
import { orderTabs, tabShown } from "./tabs";
import { clipboardContentSize } from "../modules/clipboard/format";
import { ClipboardView } from "../modules/clipboard/ClipboardView";
import { startClipboard, useClipboard } from "../modules/clipboard/store";
import { notificationsContentSize } from "../modules/notifications/format";
import { NotificationsView } from "../modules/notifications/NotificationsView";
import { startNotifications, useNotifications } from "../modules/notifications/store";
import { ControlsView } from "../modules/controls/ControlsView";
import { controlsContentSize } from "../modules/controls/format";
import { useControls, useControlsRefresh, useOutputsOpen } from "../modules/controls/store";
import { Launcher } from "../modules/launcher/Launcher";
import { launcherSize } from "../modules/launcher/search";
import { onLauncher } from "../ipc/launcher";
import { Github, GITHUB_SIZE } from "../modules/github/Github";
import { Overview, overviewSize } from "../modules/system/Overview";
import { communityPanel } from "../modules/community";
import { LINUX, fetchCapabilities } from "../ipc/capabilities";
import { SYSTEM_PEEK_PREFIX, useSystemPeek, useSystemPeeks } from "../modules/system/store";
import { SystemPeekView, systemPeekSize } from "../modules/system/SystemPeekView";
import { editIsland, onIslandNear, onIslandRest, onIslandToggle, setIslandMemory, setIslandPassThrough, type RegionRect } from "../ipc/island";
import { useIslandRegion } from "./region";
import { useSettings } from "../settings/store";
import { startWelcome, useWelcome } from "../modules/welcome/store";
import { WELCOME_PILL_SIZE, WELCOME_SIZE, WelcomePill, WelcomeTour } from "../modules/welcome/WelcomeViews";
import { TIMER_ACTIVITY_SIZE, TimerActivity, TimerPanel, timerPanelSize } from "../modules/timer/TimerViews";
import { useTimer } from "../modules/timer/store";
import { CALENDAR_ACTIVITY_SIZE, CALENDAR_PEEK_SIZE, CalendarActivity, CalendarPanel, CalendarPeek } from "../modules/calendar/CalendarViews";
import { agenda, agendaSize, byDay, fitAgenda } from "../modules/calendar/format";
import { startCalendar, useCalendarEvents, useNextMeeting } from "../modules/calendar/store";
import type { CalendarEvent } from "../ipc/calendar";
import { MIRROR_SIZE, MirrorView } from "../modules/mirror/MirrorView";
import {
  AGENTS_ACTIVITY_SIZE,
  AGENTS_OFFER_SIZE,
  AGENTS_PEEK_SIZE,
  AGENTS_REQUEST_SIZE,
  AgentsActivity,
  AgentsOffer,
  AgentsPanel,
  AgentsPeek,
  AgentsQuestion,
  AgentsRequest,
} from "../modules/agents/AgentsViews";
import { PLAN_CARD_SIZE, agentNews, agentsLayout, diffCardSize, leadSession, needsYou, questionCardSize } from "../modules/agents/format";
import { startAgents, useAgentSessions, useAgentsUsage } from "../modules/agents/store";
import { listen } from "@tauri-apps/api/event";
import { agentSound, connectClaude, onAgentsOffer, type AgentSession, type AgentUsage } from "../ipc/agents";
import { updateSettings } from "../settings/store";
import { BIRTH_IMPACT_MS, DURATIONS, REGION_HOLD_MS } from "./springs";
import "./island.css";

/** the welcome's activity: above music, so a first launch is greeted. */
const WELCOME = "welcome";
/** the welcome pill appears once the island has settled after its birth. */
const WELCOME_DELAY_MS = 1500;
/** a running timer shows over the music; ringing, over almost everything. */
const TIMER_PRIORITY = 20;
const TIMER_RINGING_PRIORITY = 50;
/** a meeting coming shows over the music, below the timer. */
const CALENDAR_PRIORITY = 15;
const CALENDAR_PEEK_MS = 6000;
/** an agent at work shows over the music; one waiting for its user, over the timer. */
const AGENTS_WORKING_PRIORITY = 12;
const AGENTS_WAITING_PRIORITY = 40;
const AGENTS_DONE_PEEK_MS = 5000;
const AGENTS_WAITING_PEEK_MS = 8000;
/** claude code found running: the offer to follow it, and its answer. */
const AGENTS_OFFER_PEEK = "agents:offer";
const AGENTS_OFFER_MS = 15_000;
const AGENTS_OFFER_DONE_MS = 4000;
/** the tab bar's side padding, and the room each of its buttons takes. */
const TAB_BAR_PADDING = 44;
const TAB_SLOT = 38;
/** hovering a session row this long shows its steps. */
const AGENT_FOCUS_DELAY_MS = 120;

/** what the agents give the island to show. */
interface AgentsView {
  lead: { session: AgentSession; more: number } | null;
  shown: boolean;
  peek: AgentSession | null;
  /** the open panel: its rows, the session in focus and how many of its steps. */
  layout: ReturnType<typeof agentsLayout>;
  /** each ai's usage limits. */
  usage: readonly AgentUsage[];
  onFocus(id: string): void;
  onShow(): void;
  offer: { state: "ask" | "done" | "failed"; onConnect(): void; onLater(): void } | null;
}

/** a permission or a question asked on the island: the card's size. */
function requestSize(session: AgentSession): Size {
  const request = session.request!;
  if (request.questions) return questionCardSize(request.questions);
  if (request.tool === "ExitPlanMode" && request.detail) return PLAN_CARD_SIZE;
  if (request.diff) return diffCardSize(request.diff);
  return AGENTS_REQUEST_SIZE;
}

/** the bubble at the end of its rise, just before it meets the edge. */
const RISEN: ShellTarget = { ...BIRTH, y: 0 };
/** the bubble as it appears: below the edge, not yet painted. */
const UNBORN: ShellTarget = { ...BIRTH, fill: 0 };

/**
 * what a surface shows. the open panel shows the current tab: at home the
 * player, or the clock without music; or the shelf.
 */
function viewFor(
  surface: Surface,
  state: { tab: Tab; dragging: boolean; peekId: string | null; welcome: boolean; timer: boolean },
  calendar: { meeting: CalendarEvent | null; shown: boolean; coming: readonly CalendarEvent[] },
  agents: AgentsView,
  hasMedia: boolean,
  onLauncherRows: (rows: number) => void,
): { key: string; content: ReactNode } {
  const { tab, dragging, peekId, welcome, timer } = state;
  switch (surface) {
    case "launcher":
      return { key: "launcher", content: <Launcher onRows={onLauncherRows} /> };
    case "hidden":
      return { key: surface, content: null };
    case "idle":
      return { key: surface, content: <IdleClock /> };
    case "activity":
      if (welcome) return { key: "activity:welcome", content: <WelcomePill /> };
      if (timer) return { key: "activity:timer", content: <TimerActivity /> };
      if (calendar.shown && calendar.meeting) return { key: "activity:calendar", content: <CalendarActivity event={calendar.meeting} /> };
      if (agents.shown && agents.lead) {
        const { session, more } = agents.lead;
        // a permission asked: the question itself, not just the pill.
        if (session.request) {
          const key = `activity:agents-request:${session.request.id}`;
          return { key, content: session.request.questions ? <AgentsQuestion session={session} /> : <AgentsRequest session={session} /> };
        }
        const usage = agents.usage.find((u) => u.agent === session.agent);
        return { key: "activity:agents", content: <AgentsActivity session={session} more={more} usage={usage} /> };
      }
      return { key: surface, content: <MediaActivity /> };
    case "peek":
      // peeks of different kinds crossfade; a peek updated in place does not.
      if (peekId?.startsWith(SYSTEM_PEEK_PREFIX)) return { key: `peek:${peekId}`, content: <SystemPeekView /> };
      if (peekId === CALENDAR_PEEK) return { key: "peek:calendar", content: calendar.meeting ? <CalendarPeek event={calendar.meeting} /> : null };
      if (peekId === AGENTS_PEEK) return { key: "peek:agents", content: agents.peek ? <AgentsPeek session={agents.peek} /> : null };
      if (peekId === AGENTS_OFFER_PEEK) return { key: "peek:agents-offer", content: agents.offer ? <AgentsOffer {...agents.offer} /> : null };
      return { key: "peek:media", content: <MediaPeek /> };
    case "expanded":
      if (tab === "timer") return { key: "expanded:timer", content: <TimerPanel /> };
      const community = communityPanel(tab);
      if (community) return { key: `expanded:${tab}`, content: <Suspense fallback={null}><community.View /></Suspense> };
      if (tab === "mirror") return { key: "expanded:mirror", content: <MirrorView /> };
      if (tab === "calendar") return { key: "expanded:calendar", content: <CalendarPanel events={calendar.coming} /> };
      if (tab === "agents") {
        const { rows, focus, steps } = agents.layout;
        return {
          key: "expanded:agents",
          content: <AgentsPanel rows={rows} focusId={focus} steps={steps} usage={agents.usage} onFocus={agents.onFocus} onShow={agents.onShow} />,
        };
      }
      if (tab === "shelf") return { key: "expanded:shelf", content: <ShelfView dragging={dragging} /> };
      if (tab === "clipboard") return { key: "expanded:clipboard", content: <ClipboardView /> };
      if (tab === "notifications") return { key: "expanded:notifications", content: <NotificationsView /> };
      if (tab === "github") return { key: "expanded:github", content: <Github /> };
      if (tab === "system") return { key: "expanded:system", content: <Overview /> };
      if (tab === "controls") return { key: "expanded:controls", content: <ControlsView /> };
      if (welcome) return { key: "expanded:welcome", content: <WelcomeTour /> };
      return hasMedia ? { key: "expanded:media", content: <MediaExpanded /> } : { key: "expanded:clock", content: <ClockPanel /> };
  }
}

/**
 * how content enters. blur is costly on large areas (measured: frames of
 * 50–95 ms on the 600 × 196 panel with software rendering), so the panel
 * scales in instead; small compact content keeps the blur.
 */
/** a closed island this long asks for low memory. */
const LOW_MEMORY_AFTER_MS = 4000;

const ENTER: Record<Surface, { blur: number; scale: number }> = {
  hidden: { blur: 0, scale: 1 },
  idle: { blur: 0, scale: 1 },
  activity: { blur: 8, scale: 1 },
  peek: { blur: 8, scale: 1 },
  expanded: { blur: 0, scale: 0.98 },
  launcher: { blur: 0, scale: 0.98 },
};

export function Island() {
  const [state, dispatch] = useReducer(reduce, initialState);
  const controller = useMemo(() => createIslandController(dispatch), []);
  useEffect(() => () => controller.dispose(), [controller]);

  const settings = useSettings();
  const systemReduced = useReducedMotion() ?? false;
  const motionSetting = settings.general.motion;
  const reducedMotion = motionSetting === "reduced" || (motionSetting === "system" && systemReduced);
  const [timeScale, setTimeScale] = useState(1);
  const [birth, setBirth] = useState(0);
  const [risen, setRisen] = useState(reducedMotion);
  const [debugRects, setDebugRects] = useState<RegionRect[]>([]);

  // birth: the bubble rises, then meets the edge and becomes the island.
  useEffect(() => {
    // reduced motion skips the birth. it can turn on after the first frame
    // (the settings arrive a moment later): the island is then born at once,
    // instead of staying a bubble forever.
    if (reducedMotion) {
      setRisen(true);
      return;
    }
    setRisen(false);
    const t = setTimeout(() => setRisen(true), BIRTH_IMPACT_MS * timeScale);
    return () => clearTimeout(t);
    // replayed on demand from the debug panel (`birth`), not on speed changes.
  }, [birth, reducedMotion]);

  useEffect(() => {
    if (!import.meta.env.DEV) return;
    // strictmode mounts effects twice in development; only the live one runs.
    let live = true;
    benchRequested().then((yes) => {
      if (yes && live) void runBench(controller, dispatch);
    });
    return () => {
      live = false;
    };
  }, [controller]);

  // a fullscreen app on the island's monitor hides it, unless the settings
  // keep it on screen. listen first, then ask, so a change between the two
  // is not missed. the shortcut shows or hides it by hand (`forced`), until
  // the fullscreen changes: the next game hides it again.
  const hideInFullscreen = settings.general.hideInFullscreen;
  const [fullscreen, setFullscreen] = useState(false);
  const [forced, setForced] = useState<boolean | null>(null);
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    const apply = (on: boolean) => {
      if (!live) return;
      setFullscreen(on);
      setForced(null);
    };
    onFullscreen(apply)
      .then((stop) => {
        if (live) unlisten = stop;
        else stop();
        return getFullscreen();
      })
      .then(apply)
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);
  const shown = forced ?? !(fullscreen && hideInFullscreen);
  useEffect(() => dispatch({ type: "visibility", visible: shown }), [shown]);
  const shownRef = useRef(shown);
  shownRef.current = shown;

  // a hidden island cannot see the pointer leave.
  useEffect(() => {
    if (!state.visible) controller.resetPointer();
  }, [state.visible, controller]);

  // the launcher's shortcut, handled by the backend (it gives the island the keyboard).
  const [launcherRows, setLauncherRows] = useState(0);
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    onLauncher(
      () => {
        setLauncherRows(0);
        dispatch({ type: "launcher.open" });
      },
      () => dispatch({ type: "launcher.close" }),
    )
      .then((stop) => {
        if (live) {
          unlisten = stop;
          if (LINUX) fetchCapabilities().catch(() => {});
        } else stop();
      })
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  useFileDrop(controller);
  useMediaActivity(controller, dispatch);
  useSystemPeeks(controller);
  const systemPeek = useSystemPeek();
  const media = useMedia();
  useEffect(() => startShelf(), []);
  const shelfItems = useShelf();
  useEffect(() => startClipboard(), []);
  const clipItems = useClipboard();
  useEffect(() => startNotifications(), []);
  const notifItems = useNotifications();
  const controls = useControls();
  const outputsOpen = useOutputsOpen();

  // first launch: a welcome pill, then the tour when opened.
  useEffect(() => startWelcome(), []);
  const welcome = useWelcome();
  useEffect(() => {
    if (!welcome) {
      dispatch({ type: "activity.clear", id: WELCOME });
      return;
    }
    const timer = setTimeout(() => dispatch({ type: "activity.set", activity: { id: WELCOME, priority: 100 } }), WELCOME_DELAY_MS);
    return () => clearTimeout(timer);
  }, [welcome]);
  const welcoming = welcome && primaryActivity(state.activities)?.id === WELCOME;

  // the timer: a live activity while it exists.
  const timer = useTimer();
  const hasTimer = timer !== null;
  const timerRinging = timer?.phase === "ringing";
  useEffect(() => {
    if (!hasTimer) {
      dispatch({ type: "activity.clear", id: TIMER_ACTIVITY });
      return;
    }
    dispatch({ type: "activity.set", activity: { id: TIMER_ACTIVITY, priority: timerRinging ? TIMER_RINGING_PRIORITY : TIMER_PRIORITY } });
  }, [hasTimer, timerRinging]);
  const timing = hasTimer && primaryActivity(state.activities)?.id === TIMER_ACTIVITY;

  // the calendar: a meeting coming is a live activity, announced once by a peek.
  useEffect(() => startCalendar(), []);
  const calendarEvents = useCalendarEvents();
  const meeting = useNextMeeting(settings.calendar.remindMinutes * 60_000);
  const meetingId = meeting?.id ?? null;
  const announced = useRef(new Set<string>());
  useEffect(() => {
    if (!meeting) {
      dispatch({ type: "activity.clear", id: CALENDAR_ACTIVITY });
      return;
    }
    dispatch({ type: "activity.set", activity: { id: CALENDAR_ACTIVITY, priority: CALENDAR_PRIORITY } });
    if (!announced.current.has(meeting.id) && meeting.start > Date.now()) {
      announced.current.add(meeting.id);
      controller.showPeek(CALENDAR_PEEK, CALENDAR_PEEK_MS);
    }
  }, [meetingId, controller]);
  const meetingShown = Boolean(meeting) && primaryActivity(state.activities)?.id === CALENDAR_ACTIVITY;
  // as many as fit under the tab bar: a taller island would be cut flat.
  const coming = fitAgenda(agenda(calendarEvents, Date.now()), Date.now(), MAX_ISLAND_HEIGHT - TAB_BAR_HEIGHT);

  // ai agents: one at work is a live activity, above the music; one that
  // waits for its user, above almost everything. finishing, or starting to
  // wait, is announced by a peek.
  useEffect(() => startAgents(), []);
  const agentSessions = useAgentSessions();
  const agentLead = leadSession(agentSessions);
  const agentActive = agentLead !== null;
  const agentWaiting = agentLead ? needsYou(agentLead.session) : false;
  useEffect(() => {
    if (!agentActive) {
      dispatch({ type: "activity.clear", id: AGENTS_ACTIVITY });
      return;
    }
    dispatch({ type: "activity.set", activity: { id: AGENTS_ACTIVITY, priority: agentWaiting ? AGENTS_WAITING_PRIORITY : AGENTS_WORKING_PRIORITY } });
  }, [agentActive, agentWaiting]);
  const agentsShown = agentActive && primaryActivity(state.activities)?.id === AGENTS_ACTIVITY;
  // the agents tab follows the session under the pointer, showing its steps.
  // a short wait first: crossing rows with the pointer does not make the panel jump.
  const [agentFocus, setAgentFocus] = useState<string | null>(null);
  const focusTimer = useRef<number | undefined>(undefined);
  const focusAgentRow = (id: string) => {
    clearTimeout(focusTimer.current);
    focusTimer.current = window.setTimeout(() => setAgentFocus(id), AGENT_FOCUS_DELAY_MS);
  };
  useEffect(() => () => clearTimeout(focusTimer.current), []);
  const agentsUsage = useAgentsUsage();
  const agentsPanel = agentsLayout(agentSessions, agentFocus, MAX_ISLAND_HEIGHT - TAB_BAR_HEIGHT, agentsUsage.length > 0);
  const [agentPeek, setAgentPeek] = useState<AgentSession | null>(null);
  const agentsBefore = useRef(agentSessions);
  useEffect(() => {
    const news = agentNews(agentsBefore.current, agentSessions);
    agentsBefore.current = agentSessions;
    if (!news) return;
    agentSound(news.kind).catch(() => {});
    // a permission held for the island shows as its own card, not a peek.
    if (news.session.request) return;
    setAgentPeek(news.session);
    controller.showPeek(AGENTS_PEEK, news.kind === "done" ? AGENTS_DONE_PEEK_MS : AGENTS_WAITING_PEEK_MS);
  }, [agentSessions, controller]);

  // development aid: a test opens the island on a tab (see agents.rs, devopen).
  useEffect(() => {
    if (!import.meta.env.DEV) return;
    let live = true;
    let unlisten: (() => void) | undefined;
    listen<string>("island://dev-open", (e) => {
      if (e.payload === "close") {
        dispatch({ type: "close" });
        return;
      }
      dispatch({ type: "press" });
      dispatch({ type: "tab.select", tab: e.payload as Tab });
    })
      .then((stop) => {
        if (live) unlisten = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
    };
  }, []);

  // a permission or a question to answer shows as its card: a peek still on
  // screen (it started to wait a moment before asking) gives way at once.
  const requestId = agentLead?.session.request?.id ?? null;
  const peekId = state.peek?.id;
  useEffect(() => {
    if (requestId !== null && peekId === AGENTS_PEEK) dispatch({ type: "peek.expire", id: AGENTS_PEEK });
  }, [requestId, peekId]);

  // claude code started, and quiera does not follow it yet: offer to, once.
  const [offer, setOffer] = useState<"ask" | "done" | "failed" | null>(null);
  useEffect(() => {
    let live = true;
    let unlisten: (() => void) | undefined;
    onAgentsOffer(() => {
      setOffer("ask");
      controller.showPeek(AGENTS_OFFER_PEEK, AGENTS_OFFER_MS);
    })
      .then((stop) => {
        if (live) unlisten = stop;
        else stop();
      })
      .catch(() => {});
    return () => {
      live = false;
      unlisten?.();
    };
  }, [controller]);
  const answerOffer = (connect: boolean) => {
    updateSettings((s) => ({ ...s, agents: { ...s.agents, claudeAsked: true } })).catch(() => {});
    if (!connect) {
      dispatch({ type: "peek.expire", id: AGENTS_OFFER_PEEK });
      return;
    }
    connectClaude(true)
      .then((status) => setOffer(status.claude === "on" ? "done" : "failed"))
      .catch(() => setOffer("failed"))
      .finally(() => controller.showPeek(AGENTS_OFFER_PEEK, AGENTS_OFFER_DONE_MS));
  };

  const surface = surfaceOf(state);
  const editor = useRef(false);
  const pointerInside = useRef(false);
  const editable = (target: EventTarget | null) => target instanceof HTMLElement && target.hasAttribute("data-island-editor");
  const beginEdit = (target: EventTarget | null) => {
    if (surface !== "expanded" || editor.current || !editable(target)) return;
    editor.current = true;
    editIsland(true);
  };
  const endEdit = () => {
    if (!editor.current) return;
    editor.current = false;
    editIsland(false);
    if (!pointerInside.current) controller.pointerLeave();
  };
  useEffect(() => {
    if (surface === "launcher") editor.current = false;
    else endEdit();
  }, [surface, state.tab]);
  // what each tab holds: whether it is in the bar, and the bar's width.
  const tabCounts: Partial<Record<Tab, number>> = {
    shelf: shelfItems.length,
    clipboard: clipItems.length,
    notifications: notifItems.length,
    calendar: coming.length,
    agents: agentSessions.length + agentsUsage.length,
  };
  /** the open island is at least as wide as its tab bar (the tabs, and the settings at the end). */
  const systemTab = LINUX && settings.tabs.system;
  const githubTab = LINUX && settings.github.enabled;
  const tabsWidth = (counts: Partial<Record<Tab, number>>) =>
    TAB_BAR_PADDING + (orderTabs(settings.tabs.order, systemTab, githubTab, LINUX).filter((def) => tabShown(def, state.tab, counts[def.id] ?? 0, settings.tabs.hidden)).length + 1) * TAB_SLOT;

  // buttons on the closed island (a permission, an offer, a way back to a
  // terminal): hovering them must not open the island under the pointer.
  const agentsButtons =
    (surface === "activity" && agentsShown && Boolean(agentLead?.session.request)) ||
    (surface === "peek" && (state.peek?.id === AGENTS_PEEK || state.peek?.id === AGENTS_OFFER_PEEK));
  const openOnHover = settings.general.openOnHover && !agentsButtons;
  useEffect(() => controller.setOpenOnHover(openOnHover), [controller, openOnHover]);

  // closed, the island lets clicks go to the window under it (a browser's
  // tabs); the backend says when the pointer rests on it, and it opens.
  const closed = surface === "idle" || surface === "activity" || surface === "peek" || surface === "hidden";
  const passThrough = settings.general.passThrough && closed && !state.hovered && !state.dragging;
  useEffect(() => setIslandPassThrough(passThrough), [passThrough]);
  // the pointer on it shows at once (it grows a little, as when hovered).
  const [near, setNear] = useState(false);
  useEffect(() => {
    if (!passThrough) setNear(false);
  }, [passThrough]);
  useEffect(() => {
    let live = true;
    const stops: (() => void)[] = [];
    const keep = (stop: () => void) => (live ? stops.push(stop) : stop());
    onIslandRest(() => controller.pointerRest()).then(keep).catch(() => {});
    onIslandNear((on) => setNear(on)).then(keep).catch(() => {});
    // the shortcut: show the island (over a game), or hide it.
    onIslandToggle(() => setForced(!shownRef.current)).then(keep).catch(() => {});
    return () => {
      live = false;
      stops.forEach((stop) => stop());
    };
  }, [controller]);

  // a closed island asks webview2 to keep its memory low; it is back to
  // normal as soon as the island opens (and the switch costs nothing seen).
  const roomy = surface === "expanded" || surface === "launcher";
  useEffect(() => {
    if (roomy) {
      setIslandMemory(false);
      return;
    }
    const timer = setTimeout(() => setIslandMemory(true), LOW_MEMORY_AFTER_MS);
    return () => clearTimeout(timer);
  }, [roomy]);

  const lyrics = useLyrics(media.state);
  const hasMedia = Boolean(media.state);
  // the controls are always offered: the open panel always has its tabs.
  const showTabs = surface === "expanded";
  useControlsRefresh(surface === "expanded", surface === "expanded" && state.tab === "controls");
  let size = mediaSize(surface, media.state, lyricsKind(lyrics), settings.media.songsV2);
  if (surface === "peek" && state.peek?.id.startsWith(SYSTEM_PEEK_PREFIX)) size = systemPeekSize(systemPeek);
  if (surface === "launcher") size = launcherSize(launcherRows);
  if (surface === "activity" && welcoming) size = WELCOME_PILL_SIZE;
  if (surface === "activity" && timing) size = TIMER_ACTIVITY_SIZE;
  if (surface === "activity" && meetingShown) size = CALENDAR_ACTIVITY_SIZE;
  if (surface === "peek" && state.peek?.id === CALENDAR_PEEK) size = CALENDAR_PEEK_SIZE;
  if (surface === "activity" && agentsShown && agentLead) size = agentLead.session.request ? requestSize(agentLead.session) : AGENTS_ACTIVITY_SIZE;
  if (surface === "peek" && state.peek?.id === AGENTS_PEEK) size = AGENTS_PEEK_SIZE;
  if (surface === "peek" && state.peek?.id === AGENTS_OFFER_PEEK) size = AGENTS_OFFER_SIZE;
  if (surface === "expanded") {
    const community = communityPanel(state.tab);
    const [w, h, r] =
      community ? community.size : state.tab === "github"
        ? GITHUB_SIZE
        : state.tab === "system"
        ? overviewSize(settings.overview)
        : state.tab === "mirror"
        ? MIRROR_SIZE
        : state.tab === "calendar"
        ? agendaSize(byDay(coming, Date.now()).length, coming.length)
        : state.tab === "agents"
        ? agentsPanel.size
        : state.tab === "timer"
        ? timerPanelSize()
        : state.tab === "shelf"
          ? [...shelfContentSize(shelfItems.length), 26]
          : state.tab === "clipboard"
            ? [...clipboardContentSize(clipItems.length), 26]
            : state.tab === "notifications"
              ? [...notificationsContentSize(notifItems.length), 26]
              : state.tab === "controls"
                ? [...controlsContentSize(controls?.apps.length ?? 0, outputsOpen), 26]
                : welcoming
                  ? WELCOME_SIZE
                  : hasMedia
                    ? (size ?? CLOCK_PANEL_SIZE)
                    : CLOCK_PANEL_SIZE;
    size = showTabs ? [Math.max(w, 300, tabsWidth(tabCounts)), h + TAB_BAR_HEIGHT, r] : [w, h, r];
  }
  const target = risen ? targetFor(surface, state.hovered || (near && passThrough), size) : RISEN;
  const viewSize = targetFor(surface, false, size);
  const tabOffset = showTabs ? TAB_BAR_HEIGHT : 0;

  const islandBox = targetBox(risen ? target : BIRTH, window.innerWidth);
  useIslandRegion(islandBox ? [islandBox, ...debugRects] : debugRects, REGION_HOLD_MS);

  const view = viewFor(
    surface,
    { tab: state.tab, dragging: state.dragging, peekId: state.peek?.id ?? null, welcome: welcoming, timer: timing },
    { meeting, shown: meetingShown, coming },
    {
      lead: agentLead,
      shown: agentsShown,
      peek: agentPeek,
      layout: agentsPanel,
      usage: agentsUsage,
      onFocus: focusAgentRow,
      // a question is answered on its card: the island closes onto it.
      onShow: () => dispatch({ type: "close" }),
      offer: offer && { state: offer, onConnect: () => answerOffer(true), onLater: () => answerOffer(false) },
    },
    hasMedia,
    setLauncherRows,
  );
  const content = risen ? view.content : null;
  const ease = [0.33, 1, 0.68, 1] as const;

  return (
    <div className="island-stage">
      <IslandShell
        key={birth}
        target={target}
        initial={reducedMotion ? target : UNBORN}
        timeScale={timeScale}
        reducedMotion={reducedMotion}
        onPointerEnter={() => { pointerInside.current = true; controller.pointerEnter(); }}
        onPointerLeave={() => { pointerInside.current = false; if (!editor.current) controller.pointerLeave(); }}
        onPress={controller.press}
      >
        <AnimatePresence initial={false}>
          {showTabs && (
            <motion.div
              key="tabs"
              className="island-view"
              style={{ width: viewSize.width, height: TAB_BAR_HEIGHT, x: "-50%" }}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1, transition: { duration: DURATIONS.contentIn * timeScale, delay: DURATIONS.contentInDelay * timeScale } }}
              exit={{ opacity: 0, transition: { duration: DURATIONS.contentOut * timeScale } }}
            >
              <TabBar
                tab={state.tab}
                hasMedia={hasMedia}
                counts={tabCounts}
                badges={{ agents: agentSessions.filter(needsYou).length }}
                order={settings.tabs.order}
                hidden={settings.tabs.hidden}
                system={systemTab}
                github={githubTab}
                onSelect={(tab) => dispatch({ type: "tab.select", tab })}
              />
            </motion.div>
          )}
        </AnimatePresence>
        <AnimatePresence initial={false}>
          {content && (
            <motion.div
              key={view.key}
              className="island-view"
              onPointerDownCapture={(event) => beginEdit(event.target)}
              onFocusCapture={(event) => beginEdit(event.target)}
              onBlurCapture={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) endEdit(); }}
              onKeyDown={(event) => {
                if (event.key === "Escape" && editable(event.target)) {
                  event.stopPropagation();
                  (event.target as HTMLElement).blur();
                }
              }}
              style={{ top: tabOffset, width: viewSize.width, height: viewSize.height - tabOffset, x: "-50%" }}
              initial={{ opacity: 0, y: 4, scale: ENTER[surface].scale, filter: ENTER[surface].blur ? `blur(${ENTER[surface].blur}px)` : "none" }}
              animate={{
                opacity: 1,
                y: 0,
                scale: 1,
                filter: "none",
                transition: {
                  duration: DURATIONS.contentIn * timeScale,
                  delay: DURATIONS.contentInDelay * timeScale,
                  ease,
                },
              }}
              exit={{ opacity: 0, transition: { duration: DURATIONS.contentOut * timeScale } }}
            >
              {content}
            </motion.div>
          )}
        </AnimatePresence>
      </IslandShell>

      {DebugPanel && (
        <Suspense fallback={null}>
          <DebugPanel
          state={state}
          surface={surface}
          controller={controller}
          dispatch={dispatch}
          timeScale={timeScale}
          onTimeScale={setTimeScale}
          onRebirth={() => setBirth((b) => b + 1)}
          islandBox={islandBox}
          onRects={setDebugRects}
          />
        </Suspense>
      )}
    </div>
  );
}
