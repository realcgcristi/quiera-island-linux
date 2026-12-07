import { invoke } from "@tauri-apps/api/core";

/** first launch: the island welcomes the user. */
export const welcomeNeeded = () => invoke<boolean>("welcome_needed");
/** the welcome ended; it will not come back. */
export const welcomeDone = () => invoke<void>("welcome_done");
/** opens the launcher, as its shortcut does. */
export const openLauncher = () => invoke<void>("launcher_open");
