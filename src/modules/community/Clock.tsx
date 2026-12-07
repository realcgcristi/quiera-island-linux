import { useEffect, useMemo, useState, type FormEvent } from "react";
import { localeOf, useLang, useT } from "../../i18n";
import { readLocal, writeLocal } from "../local";
import { CommunityIcon } from "./icons";

const KEY = "quiera.world-clock";
const DEFAULT = ["Europe/London", "America/New_York", "Asia/Tokyo"];
const FALLBACK = [...DEFAULT, "Europe/Bucharest", "Europe/Paris", "America/Los_Angeles", "Asia/Kolkata", "Australia/Sydney", "Pacific/Auckland"];

function name(zone: string): string {
  return zone.split("/").at(-1)!.replaceAll("_", " ");
}

function valid(zone: unknown): zone is string {
  if (typeof zone !== "string") return false;
  try {
    new Intl.DateTimeFormat("en", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export function WorldClock() {
  const t = useT().community;
  const locale = localeOf(useLang());
  const local = useMemo(() => new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC", []);
  const locations = useMemo(() => [...new Set([local, ...(Intl.supportedValuesOf?.("timeZone") ?? FALLBACK), ...FALLBACK])], [local]);
  const [zones, setZones] = useState(() => readLocal<string[]>(KEY, DEFAULT, (value) => Array.isArray(value) && value.every(valid))
    .filter((zone) => zone !== local).slice(0, 7));
  const [now, setNow] = useState(Date.now);
  const [offset, setOffset] = useState(0);
  const [adding, setAdding] = useState(false);
  const [query, setQuery] = useState("");
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const time = Date.now();
      setNow(time);
      timer = setTimeout(tick, 60_000 - (time % 60_000) + 10);
    };
    tick();
    return () => clearTimeout(timer);
  }, []);

  const formats = useMemo(() => [local, ...zones].map((zone) => ({
    zone,
    time: new Intl.DateTimeFormat(locale, { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
    day: new Intl.DateTimeFormat(locale, { timeZone: zone, weekday: "short", day: "numeric", month: "short" }),
    offset: new Intl.DateTimeFormat(locale, { timeZone: zone, timeZoneName: "shortOffset" }),
  })), [locale, local, zones]);
  const allowed = adding && query.trim() ? locations.filter((zone) => zone !== local && !zones.includes(zone)
    && (name(zone).toLowerCase().includes(query.trim().toLowerCase()) || zone.toLowerCase().includes(query.trim().toLowerCase()))).slice(0, 6) : [];
  const instant = now + offset * 3_600_000;
  const change = (next: string[]) => { setZones(next); writeLocal(KEY, next); };
  const add = (zone: string) => {
    change([...zones, zone]);
    setAdding(false);
    setQuery("");
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (allowed[0]) add(allowed[0]);
  };
  return (
    <section className="community world-clock">
      <header className="community-head">
        <h2>{t.worldClock}</h2>
        <button type="button" className="community-button" onClick={() => setAdding(!adding)} disabled={!adding && zones.length >= 7}>
          <CommunityIcon name={adding ? "close" : "plus"} size={14} />{adding ? t.cancel : t.addCity}
        </button>
      </header>
      {adding ? <>
        <form className="community-form" onSubmit={submit}>
          <input data-island-editor className="community-input" value={query} onChange={(event) => setQuery(event.target.value)}
            aria-label={t.city} placeholder={t.city} />
        </form>
        <div className="community-list">
          {allowed.map((zone) => <button key={zone} className="community-result" type="button" onClick={() => add(zone)}>
            <strong>{name(zone)}</strong><small>{zone}</small><CommunityIcon name="plus" size={14} />
          </button>)}
          {!allowed.length && query.trim() && <p className="community-status">{t.noCities}</p>}
        </div>
      </> : <>
        <div className="world-grid community-list">
          {formats.map((format, index) => {
            const hour = Number(format.time.formatToParts(instant).find((part) => part.type === "hour")?.value);
            const abbreviation = format.offset.formatToParts(instant).find((part) => part.type === "timeZoneName")?.value;
            return <article className="world-card" key={format.zone} data-night={hour < 6 || hour >= 19}>
              <span className="world-name" title={format.zone}>{index === 0 ? t.local : name(format.zone)}</span>
              {index > 0 && <button className="community-icon-button world-remove" type="button" aria-label={t.removeCity(name(format.zone))}
                onClick={() => change(zones.filter((zone) => zone !== format.zone))}><CommunityIcon name="close" size={12} /></button>}
              <strong>{format.time.format(instant)}</strong>
              <small>{format.day.format(instant)} · {abbreviation}</small>
            </article>;
          })}
        </div>
        <div className="world-compare">
          <span>{t.compare}</span>
          <input aria-label={t.compare} type="range" min={-12} max={12} value={offset} onChange={(event) => setOffset(Number(event.target.value))} />
          <button type="button" className="community-button" onClick={() => setOffset(0)} disabled={offset === 0}>{offset ? t.hoursOffset(offset) : t.now}</button>
        </div>
      </>}
    </section>
  );
}
