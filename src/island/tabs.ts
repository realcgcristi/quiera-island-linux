/**
 * the island's tabs, in one place: which exist, when each is offered, and
 * how the settings arrange them. a plugin's tab will join this list.
 */
import type { Tab } from "../machine/island-machine";

export interface TabDef {
  id: Tab;
  /** "always": offered even empty; "content": once it holds something. */
  when: "always" | "content";
  /** home is where the island opens: it cannot be hidden. */
  hideable: boolean;
  community?: boolean;
}

/** in their default order. */
export const TABS: readonly TabDef[] = [
  { id: "home", when: "always", hideable: false },
  { id: "timer", when: "always", hideable: true },
  { id: "calendar", when: "content", hideable: true },
  { id: "agents", when: "content", hideable: true },
  { id: "controls", when: "always", hideable: true },
  { id: "mirror", when: "always", hideable: true },
  { id: "notifications", when: "content", hideable: true },
  { id: "shelf", when: "content", hideable: true },
  { id: "clipboard", when: "content", hideable: true },
  { id: "system", when: "always", hideable: true },
  { id: "github", when: "always", hideable: true },
  { id: "worldClock", when: "always", hideable: true, community: true },
  { id: "weather", when: "always", hideable: true, community: true },
  { id: "downloads", when: "always", hideable: true, community: true },
  { id: "notes", when: "always", hideable: true, community: true },
];

/**
 * the tabs in the order the settings give, the ones they do not name after
 * them in the default order. home always comes first: the island opens on it.
 */
export function orderTabs(order: readonly string[], system = false, github = false, community = false): TabDef[] {
  const rank = (def: TabDef) => {
    if (def.id === "home") return -1;
    const at = order.indexOf(def.id);
    return at >= 0 ? at : order.length + TABS.indexOf(def);
  };
  return TABS.filter((def) => (system || def.id !== "system") && (github || def.id !== "github") && (community || !def.community))
    .sort((a, b) => rank(a) - rank(b));
}

/**
 * whether a tab is in the bar: not hidden in the settings, and offered by its
 * rule (`count`: what it holds). the tab on screen always is, so that what
 * the island opened on (a notification, the timer) keeps its tab.
 */
export function tabShown(def: TabDef, current: Tab, count: number, hidden: readonly string[]): boolean {
  if (def.id === current) return true;
  if (def.hideable && hidden.includes(def.id)) return false;
  return def.when === "always" || count > 0;
}
