import { useEffect, useState, type FormEvent } from "react";
import { localeOf, useLang, useT, type Messages } from "../../i18n";
import { openLink } from "../../ipc/notifications";
import { readLocal, writeLocal } from "../local";
import { CommunityIcon } from "./icons";

interface Place { id: number; name: string; country?: string; admin1?: string; latitude: number; longitude: number }
interface Forecast {
  current: { temperature_2m: number; apparent_temperature: number; relative_humidity_2m: number; wind_speed_10m: number; weather_code: number; is_day: number };
  daily: { time: string[]; temperature_2m_max: number[]; temperature_2m_min: number[]; weather_code: number[]; precipitation_probability_max: number[] };
}

const KEY = "quiera.weather";
const REFRESH = 15 * 60_000;
const cache = new Map<number, { data: Forecast; at: number }>();
const pending = new Map<number, Promise<Forecast>>();

function valid(place: Place | null): place is Place {
  return Boolean(place && typeof place.name === "string" && Number.isSafeInteger(place.id)
    && Number.isFinite(place.latitude) && Math.abs(place.latitude) <= 90
    && Number.isFinite(place.longitude) && Math.abs(place.longitude) <= 180);
}

async function json<T>(url: string, search: URLSearchParams, signal = AbortSignal.timeout(8000)): Promise<T> {
  const response = await fetch(`${url}?${search}`, { signal, credentials: "omit" });
  if (!response.ok) throw new Error("Weather unavailable");
  return response.json();
}

function forecast(place: Place): Promise<Forecast> {
  const previous = cache.get(place.id);
  if (previous && Date.now() - previous.at < REFRESH) return Promise.resolve(previous.data);
  const request = pending.get(place.id);
  if (request) return request;
  const search = new URLSearchParams({
    latitude: String(place.latitude), longitude: String(place.longitude), timezone: "auto", forecast_days: "5",
    current: "temperature_2m,apparent_temperature,relative_humidity_2m,wind_speed_10m,weather_code,is_day",
    daily: "temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max",
  });
  const next = json<Forecast>("https://api.open-meteo.com/v1/forecast", search).then((data) => {
    if (!Number.isFinite(data.current?.temperature_2m) || !Array.isArray(data.daily?.time)) throw new Error("Invalid forecast");
    if (cache.size >= 8) cache.delete(cache.keys().next().value!);
    cache.set(place.id, { data, at: Date.now() });
    return data;
  }).finally(() => pending.delete(place.id));
  pending.set(place.id, next);
  return next;
}

function condition(code: number): keyof Messages["community"]["conditions"] {
  if (code === 0) return "clear";
  if (code <= 3) return "cloudy";
  if (code <= 49) return "fog";
  if (code >= 95) return "storm";
  if ((code >= 70 && code < 80) || code >= 85) return "snow";
  return "rain";
}

function Glyph({ code, day = true }: { code: number; day?: boolean }) {
  const kind = condition(code);
  return <svg viewBox="0 0 48 48" width="48" height="48" className={`forecast-glyph forecast-glyph--${kind}`} aria-hidden="true">
    {kind === "clear" ? day
      ? <g stroke="#ffd36e" strokeWidth="2.5" strokeLinecap="round"><circle cx="24" cy="24" r="9" fill="#ffd36e" /><path d="M24 7v5m0 24v5M7 24h5m24 0h5M12 12l4 4m16 16 4 4m0-24-4 4M16 32l-4 4" /></g>
      : <path fill="#d5dcff" d="M31 35A15 15 0 0 1 19 9a16 16 0 0 0 16 22c3 0-1 3-4 4Z" />
    : <>
      {kind === "cloudy" && day && <circle cx="20" cy="17" r="8" fill="#ffd36e" />}
      <path d="M10 31a7 7 0 0 1 3-13 10 10 0 0 1 18 2 6 6 0 1 1 4 11Z" fill="#c7ddf6" />
      {kind === "rain" && <path d="m15 35-3 6m12-6-3 6m12-6-3 6" stroke="#7bc9ff" strokeWidth="2.5" strokeLinecap="round" />}
      {kind === "snow" && <path d="M15 37h.01m9 4h.01m9-4h.01" stroke="#e9f7ff" strokeWidth="4" strokeLinecap="round" />}
      {kind === "fog" && <path d="M11 35h24m-20 5h16" stroke="#bed0e7" strokeWidth="2" strokeLinecap="round" />}
      {kind === "storm" && <path d="m27 28-8 9h6l-3 8 11-11h-8Z" fill="#ffd36e" />}
    </>}
  </svg>;
}

export function Weather() {
  const t = useT().community;
  const lang = useLang();
  const [place, setPlace] = useState(() => readLocal<Place | null>(KEY, null, (value) => value === null || valid(value)));
  const [fahrenheit, setFahrenheit] = useState(() => readLocal("quiera.weather.fahrenheit", false, (value) => typeof value === "boolean"));
  const [searching, setSearching] = useState(false);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<Place[] | undefined>();
  const [searchError, setSearchError] = useState(false);
  const [result, setResult] = useState<{ id: number; data?: Forecast; failed: boolean }>();
  const weather = result?.id === place?.id ? result : undefined;

  useEffect(() => {
    if (!place) return;
    let active = true;
    const read = () => forecast(place).then((data) => {
      if (active) setResult({ id: place.id, data, failed: false });
    }, () => {
      if (active) setResult({ id: place.id, data: cache.get(place.id)?.data, failed: true });
    });
    const saved = cache.get(place.id);
    if (saved) setResult({ id: place.id, data: saved.data, failed: false });
    void read();
    const timer = setInterval(read, REFRESH);
    return () => { active = false; clearInterval(timer); };
  }, [place]);

  useEffect(() => {
    const name = query.trim();
    setHits(undefined);
    setSearchError(false);
    if ((!searching && place) || name.length < 2) return;
    const abort = new AbortController();
    const timer = setTimeout(() => {
      const params = new URLSearchParams({ name, count: "6", language: lang });
      void json<{ results?: Place[] }>("https://geocoding-api.open-meteo.com/v1/search", params,
        AbortSignal.any([abort.signal, AbortSignal.timeout(8000)])).then((reply) => {
        if (!abort.signal.aborted) setHits((reply.results ?? []).filter(valid));
      }, () => { if (!abort.signal.aborted) setSearchError(true); });
    }, 350);
    return () => { clearTimeout(timer); abort.abort(); };
  }, [query, searching, place, lang]);

  const select = (city: Place) => {
    setPlace(city);
    writeLocal(KEY, city);
    setSearching(false);
    setQuery("");
  };
  const submit = (event: FormEvent) => { event.preventDefault(); if (hits?.[0]) select(hits[0]); };
  const temp = (value: number) => Number.isFinite(value) ? `${Math.round(fahrenheit ? value * 9 / 5 + 32 : value)}°` : "–";
  const current = weather?.data?.current;
  const daily = weather?.data?.daily;
  const date = new Intl.DateTimeFormat(localeOf(lang), { weekday: "short", timeZone: "UTC" });

  return <section className="community weather-panel">
    <header className="community-head">
      <h2>{place?.name ?? t.weather}</h2>
      {place && <div className="community-actions">
        <button type="button" className="community-button" aria-label={t.temperatureUnit} onClick={() => {
          setFahrenheit(!fahrenheit); writeLocal("quiera.weather.fahrenheit", !fahrenheit);
        }}>{fahrenheit ? "°F" : "°C"}</button>
        <button type="button" className="community-button" onClick={() => setSearching(!searching)}>{searching ? t.cancel : t.changeCity}</button>
      </div>}
    </header>
    {!place || searching ? <>
      <form className="community-form" onSubmit={submit}><input data-island-editor className="community-input" value={query}
        onChange={(event) => setQuery(event.target.value)} aria-label={t.city} placeholder={t.city} maxLength={70} /></form>
      <div className="community-list">
        {hits?.map((city) => <button key={city.id} className="community-result" type="button" onClick={() => select(city)}>
          <strong>{city.name}</strong><small>{[city.admin1, city.country].filter(Boolean).join(", ")}</small>
          <CommunityIcon name="plus" size={14} />
        </button>)}
        <p className="community-status" role="status">{searchError ? t.weatherFailed : hits?.length === 0 ? t.noCities : !query.trim() ? t.weatherCity : ""}</p>
      </div>
    </> : current && daily ? <>
      <div className="weather-current">
        <Glyph code={current.weather_code} day={current.is_day !== 0} />
        <strong>{temp(current.temperature_2m)}</strong>
        <div><span>{t.conditions[condition(current.weather_code)]}</span><small>{t.feels(temp(current.apparent_temperature))}</small></div>
        <div className="weather-details"><small>{t.humidity(current.relative_humidity_2m)}</small><small>{t.wind(Math.round(current.wind_speed_10m))}</small></div>
      </div>
      <div className="weather-days">
        {daily.time.map((day, i) => <div key={day} className="weather-day">
          <span>{i === 0 ? t.today : date.format(new Date(`${day}T12:00:00Z`))}</span>
          <Glyph code={daily.weather_code[i]} />
          <span>{temp(daily.temperature_2m_max[i])} <small>{temp(daily.temperature_2m_min[i])}</small></span>
          <small>{Number.isFinite(daily.precipitation_probability_max[i]) ? `${daily.precipitation_probability_max[i]}%` : "–"}</small>
        </div>)}
      </div>
    </> : <p className="community-status" role="status">{weather?.failed ? t.weatherFailed : t.loading}</p>}
    <footer className="community-footer"><span>{weather?.failed && current ? t.lastForecast : ""}</span>
      <button type="button" onClick={() => openLink("https://open-meteo.com/").catch(() => {})}>Open-Meteo</button>
    </footer>
  </section>;
}
