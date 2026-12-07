/**
 * picks which live activity (music playing, timer running…) owns the island.
 * one rule instead of conditions spread across the ui: highest priority wins,
 * and among equals the most recently set one.
 */
export interface Activity {
  id: string;
  /** higher wins. */
  priority: number;
}

/** activities ranked from the one that owns the island to the least important. */
export function rankActivities(activities: readonly Activity[]): Activity[] {
  // later entries were set more recently; a stable sort on reversed input
  // puts the most recent first among equal priorities.
  return [...activities].reverse().sort((a, b) => b.priority - a.priority);
}

export function primaryActivity(activities: readonly Activity[]): Activity | null {
  return rankActivities(activities)[0] ?? null;
}

/** the runner-up, shown as a small bubble beside the pill. */
export function secondaryActivity(activities: readonly Activity[]): Activity | null {
  return rankActivities(activities)[1] ?? null;
}
