import { invoke } from "@tauri-apps/api/core";

/**
 * what the running platform supports, as reported by the backend
 * (`src-tauri/src/platform`). modules hide themselves when their
 * capability is missing, so a port never needs ui changes.
 */
export interface Capabilities {
  platform: "windows" | "macos" | "linux" | "other";
  islandWindow: boolean;
  media: boolean;
  volume: boolean;
  power: boolean;
  passThrough?: boolean;
  linux?: LinuxStatus;
}

export interface LinuxStatus {
  desktop: string | null;
  session: "X11" | "XWayland";
  players: number | null;
  audio: boolean;
  wifi: boolean;
  bluetooth: boolean;
  camera: boolean;
  cameraStack: boolean | null;
  claude: boolean;
  codex: boolean;
  terminal: boolean;
}

export const LINUX = typeof navigator !== "undefined" && navigator.userAgent.includes("Linux");

export type Feature = Exclude<keyof Capabilities, "platform" | "passThrough" | "linux">;

/** used until the backend answers, and in a plain browser (no tauri). */
export const NO_CAPABILITIES: Capabilities = {
  platform: "other",
  islandWindow: false,
  media: false,
  volume: false,
  power: false,
};

export function isSupported(caps: Capabilities, feature: Feature): boolean {
  return caps[feature] === true;
}

export async function fetchCapabilities(): Promise<Capabilities> {
  return invoke<Capabilities>("get_capabilities");
}
