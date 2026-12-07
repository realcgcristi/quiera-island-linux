import { lazy, type ComponentType } from "react";
import type { Size } from "../../island/geometry";
import type { Tab } from "../../machine/island-machine";
import type { CommunityTab } from "./icons";
import "./community.css";

const panels: Record<CommunityTab, { View: ComponentType; size: Size }> = {
  worldClock: { View: lazy(() => import("./Clock").then(({ WorldClock }) => ({ default: WorldClock }))), size: [538, 250, 28] },
  weather: { View: lazy(() => import("./Weather").then(({ Weather }) => ({ default: Weather }))), size: [536, 254, 28] },
  downloads: { View: lazy(() => import("./Downloads").then(({ Downloads }) => ({ default: Downloads }))), size: [540, 265, 28] },
  notes: { View: lazy(() => import("./Notes").then(({ Notes }) => ({ default: Notes }))), size: [565, 280, 28] },
};

export function communityPanel(tab: Tab) {
  return Object.hasOwn(panels, tab) ? panels[tab as CommunityTab] : undefined;
}
