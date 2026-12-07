import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type { PhoneLink } from "./shelf";

export type AgentState = "ready" | "working" | "waiting" | "question" | "done" | "failed";

/** a question claude asks, with its options. mirrors `Question` in `src-tauri/src/agents.rs`. */
export interface AgentQuestion {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: { label: string; description?: string }[];
}

/** one step of a session. mirrors `Action` in `src-tauri/src/agents.rs`. */
export interface AgentAction {
  tool: string;
  target: string | null;
  /** what it opens: a file's path, an address, a search. */
  link: string | null;
  failed: boolean;
  at: number;
}

/** one line of a change: "-" removed, "+" added, " " around. mirrors `DiffLine` in `src-tauri/src/agents.rs`. */
export interface AgentDiffLine {
  kind: "-" | "+" | " ";
  text: string;
}

/** one usage limit of an ai: its length, how much is used. mirrors `UsageWindow` in `src-tauri/src/agents.rs`. */
export interface AgentUsageWindow {
  /** 300: five hours; 10080: a week. */
  minutes: number;
  /** 0 to 100 (above once exceeded). */
  used: number;
  /** seconds since 1970. */
  resetsAt: number | null;
  /** at the current pace, minutes until it is reached (before it resets). */
  fullIn?: number;
}

/** mirrors `Usage` in `src-tauri/src/agents.rs`. */
export interface AgentUsage {
  agent: string;
  windows: AgentUsageWindow[];
  /** when it was last heard (ms since 1970). */
  updated: number;
}

/** a permission asked, the agent waiting for the island's answer. mirrors `Request` in `src-tauri/src/agents.rs`. */
export interface AgentRequest {
  id: number;
  tool: string | null;
  target: string | null;
  /** the whole command, or the address. */
  detail: string | null;
  /** for an edit: lines added and removed. */
  added: number | null;
  removed: number | null;
  /** a question to answer by picking options, instead of allowing. */
  questions: AgentQuestion[] | null;
  /** for a change to a file: its lines, removed and added. */
  diff: AgentDiffLine[] | null;
  /** "always allow" is offered (the agent's own suggestion). */
  always: boolean;
  /** a command that destroys or rewrites: allowed only by a held press. */
  danger: boolean;
}

export type AgentDecision = "allow" | "deny" | "terminal";

/** mirrors `Session` in `src-tauri/src/agents.rs`. */
export interface AgentSession {
  id: string;
  /** "claude". */
  agent: string;
  /** the project's folder name. */
  project: string;
  state: AgentState;
  /** the tool it last used: "edit", "bash"… */
  tool: string | null;
  /** what that tool works on: a file's name, a command, a question. */
  target: string | null;
  /** since when (ms since 1970) it is in this state, or working on this turn. */
  since: number;
  request: AgentRequest | null;
  /** whether a click can bring its window (terminal, editor) back. */
  canFocus: boolean;
  /** its latest steps, newest first. */
  recent: AgentAction[];
  /** when it was first heard from (ms since 1970): the list keeps this order. */
  created: number;
  /** how full its context window is (0-100). */
  context: number | null;
}

/** mirrors `Status` in `src-tauri/src/agents.rs`. */
export type HookStatus = "on" | "off" | "missing" | "unreadable";

export interface AgentsStatus {
  claude: HookStatus;
  codex: HookStatus;
}

export const getAgentSessions = () => invoke<AgentSession[]>("agents_sessions");
export const getAgentsStatus = () => invoke<AgentsStatus>("agents_status");
export const connectClaude = (on: boolean) => invoke<AgentsStatus>("agents_connect", { on, agent: "claude" });
export const connectAgent = (agent: "claude" | "codex", on: boolean) => invoke<AgentsStatus>("agents_connect", { on, agent });
/** starts an agent on a task, in a new terminal. */
export const launchAgent = (agent: "claude" | "codex", task: string) => invoke<void>("agents_launch", { agent, task });
/** a sound for an agent's news (the backend checks the setting and do not disturb). */
export const agentSound = (kind: "done" | "waiting") => invoke<void>("agents_sound", { kind });
/** links a phone to answer the agents from (a qr code to its page), or unlinks it. */
export const startAgentsPhone = () => invoke<PhoneLink>("agents_phone_start");
export const stopAgentsPhone = () => invoke<void>("agents_phone_stop");
/** gives the island the keyboard (an answer to type), or gives it back. */
export const agentKeyboard = (take: boolean) => invoke<void>("agents_keyboard", { take });
/** one question's answer: options picked by position, or typed text. */
export type AgentPick = number[] | string;

/**
 * `picked`: for a question, one answer per question. `always`: stop asking
 * for this, as the agent suggested.
 */
export const decideAgent = (id: number, decision: AgentDecision, picked?: AgentPick[], always = false) =>
  invoke<boolean>("agents_decide", { id, decision, picked: picked ?? null, always });
/** opens what a session's step worked on: its file, its page, its search. */
export const openAgentStep = (session: string, index: number) => invoke<void>("agents_open", { session, index });
export const focusAgent = (id: string) => invoke<boolean>("agents_focus", { id });

/** claude code has started and quiera does not listen to it yet. */
export function onAgentsOffer(callback: () => void): Promise<UnlistenFn> {
  return listen<string>("agents://offer", () => callback());
}

export const getAgentsUsage = () => invoke<AgentUsage[]>("agents_usage");

export function onAgentsUsage(callback: (usage: AgentUsage[]) => void): Promise<UnlistenFn> {
  return listen<AgentUsage[]>("agents://usage", (event) => callback(event.payload));
}

export function onAgentSessions(callback: (sessions: AgentSession[]) => void): Promise<UnlistenFn> {
  return listen<AgentSession[]>("agents://sessions", (event) => callback(event.payload));
}
