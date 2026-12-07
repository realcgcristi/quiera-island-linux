import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** mirrors `Status` in `src-tauri/src/updates.rs`. */
export interface UpdateStatus {
  current: string;
  /** the newer version found, if any. */
  available: string | null;
  checking: boolean;
  installing: boolean;
  /** why the last check or install failed. */
  error: string | null;
}

export const getUpdateStatus = () => invoke<UpdateStatus>("updates_status");
export const checkForUpdates = () => invoke<void>("updates_check");
/** downloads, verifies and installs: quiera closes and comes back updated. */
export const installUpdate = () => invoke<void>("updates_install");

export function onUpdateStatus(callback: (status: UpdateStatus) => void): Promise<UnlistenFn> {
  return listen<UpdateStatus>("updates://status", (event) => callback(event.payload));
}
