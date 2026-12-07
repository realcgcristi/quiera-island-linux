export type CommunityTab = "worldClock" | "weather" | "downloads" | "notes";

const icons = {
  worldClock: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM3 12h18M12 3a15 15 0 0 1 0 18M12 3a15 15 0 0 0 0 18",
  weather: "M12 2v2m6.3.8 1.4-1.4M6.7 4.8 5.3 3.4M17 7a5 5 0 0 0-9 0m-1 6a5.5 5.5 0 0 1 10.5-2A4 4 0 0 1 17 19H6a3 3 0 0 1 1-6Z",
  downloads: "M12 3v12m-4-4 4 4 4-4M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4",
  notes: "M5 6a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2zm1 3h12m-9 4h6m-6 3h4",
  file: "M6 4h8l4 4v12H6zM14 4v5h4",
  folder: "M3 8a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z",
  plus: "M12 5v14M5 12h14",
  close: "m6 6 12 12M18 6 6 18",
  pin: "m15 4 5 5-4 1-4 5-3-3-5-3 5-4 1-4m2 14-6 6",
  refresh: "M20 6v5h-5M20 11a8 8 0 1 0-2 7",
  grip: "M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01",
};

export function CommunityIcon({ name, size = 17 }: { name: keyof typeof icons; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={name === "grip" ? 3 : 1.7}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={icons[name]} /></svg>
  );
}
