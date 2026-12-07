import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

/** mirrors `ClipItem` in `src-tauri/src/clipboard.rs`. */
export interface ClipItem {
  id: number;
  kind: "text" | "link" | "image";
  /** text on one line, the link, or the image's size. */
  preview: string;
  /** the site, for links. */
  host: string | null;
  /** thumbnail url, for images. */
  thumbnail: string | null;
  pinned: boolean;
  /** unix ms of the last copy. */
  copiedAt: number;
}

export const getClipboard = () => invoke<ClipItem[]>("clipboard_items");
export const copyItem = (id: number) => invoke<void>("clipboard_copy", { id });
export const pinItem = (id: number, pinned: boolean) => invoke<void>("clipboard_pin", { id, pinned });
export const removeClip = (id: number) => invoke<void>("clipboard_remove", { id });
/** empties the history, except what is pinned. */
export const clearClipboard = () => invoke<void>("clipboard_clear");

export function onClipboard(callback: (items: ClipItem[]) => void): Promise<UnlistenFn> {
  return listen<ClipItem[]>("clipboard://changed", (event) => callback(event.payload));
}
