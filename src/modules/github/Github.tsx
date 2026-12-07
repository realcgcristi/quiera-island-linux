import { invoke } from "@tauri-apps/api/core";
import { motion, useReducedMotion } from "motion/react";
import { useEffect, useId, useMemo, useState, type CSSProperties, type KeyboardEvent } from "react";
import { useLang, useT, type Messages } from "../../i18n";
import { openLink } from "../../ipc/notifications";
import { useSettings } from "../../settings/store";
import { githubLogin, LINUX_SLUG, profile, type Maintainer } from "../../settings/maintainers";
import type { Size } from "../../island/geometry";
import "./github.css";

export const GITHUB_SIZE: Size = [636, 218, 28];
const API = "https://api.github.com";
const HEART = "thanks for supporting the linux port of quiera! it couldn't have been done without your help.";
const OWNER = "realcgcristi";
const TTL = 5 * 60_000;
const DAY = 86_400_000;

type EventKind = keyof Messages["github"]["events"];
type PullStatus = keyof Messages["github"]["pullStatus"];
type Panel = keyof Messages["github"]["views"];
interface Activity {
  id: string;
  repo: string;
  kind: EventKind;
  date: string;
  path: string;
}
interface Feed {
  user: Maintainer;
  events: Activity[] | null;
}
interface Pull {
  path: string;
  repo: string;
  number: number;
  title: string;
  status: PullStatus;
  date: string;
}
interface Repository {
  path: string;
  name: string;
  language: string | null;
  stars: number;
  fork: boolean;
  date: string | null;
}
interface Day {
  date: string;
  time: number;
  level: number;
  count: number | null;
}
interface Contributors {
  users: Maintainer[];
  complete: boolean;
}

const kinds: Record<string, EventKind> = {
  PushEvent: "push",
  PullRequestEvent: "pull",
  PullRequestReviewEvent: "review",
  IssuesEvent: "issue",
  IssueCommentEvent: "comment",
  ReleaseEvent: "release",
};

const safeRepo = /^[a-z\d][a-z\d-]{0,38}\/(?!\.{1,2}$)[a-z\d._-]+$/i;
const panels: Panel[] = ["activity", "pulls", "calendar", "repositories", "contributors"];

function github(path: string): Promise<Response> {
  return fetch(API + path, { signal: AbortSignal.timeout(6000), credentials: "omit" });
}

function cached<T>(load: (username: string) => Promise<T>) {
  const cache = new Map<string, { until: number; read: Promise<T> }>();
  return (username: string) => {
    const key = username.toLowerCase();
    const previous = cache.get(key);
    if (previous && previous.until > Date.now()) return previous.read;
    if (cache.size >= 12) {
      const first = cache.keys().next().value;
      if (first) cache.delete(first);
    }
    const read = load(key);
    cache.set(key, { until: Date.now() + TTL, read });
    return read;
  };
}

async function events(username: string): Promise<Activity[] | null> {
  const response = await github(`/users/${username}/events/public?per_page=30`);
  if (!response.ok) return null;
  const rows: {
    id: string; type: string; repo?: { name: string }; created_at: string;
    payload?: { number?: number; pull_request?: { number?: number }; issue?: { number?: number; pull_request?: object } };
  }[] = await response.json();
  return rows.flatMap((row) => {
    const repo = row.repo?.name;
    const kind = kinds[row.type];
    if (!kind || !repo || !safeRepo.test(repo)) return [];
    const issue = row.payload?.issue;
    const number = row.payload?.pull_request?.number ?? issue?.number ?? row.payload?.number;
    const target = kind === "pull" || kind === "review" || issue?.pull_request ? "pull" : "issues";
    const path = number && Number.isSafeInteger(number) && number > 0 ? `${repo}/${target}/${number}` : repo;
    return [{ id: row.id, repo, kind, date: row.created_at, path }];
  });
}

const feed = cached(async (username): Promise<Feed> => {
  const fallback: Maintainer = { login: username, name: null, avatar: null };
  const [user, recent] = await Promise.all([profile(username).catch(() => fallback), events(username).catch(() => null)]);
  return { user, events: recent };
});

const pulls = cached(async (username): Promise<Pull[]> => {
  const query = new URLSearchParams({ q: `is:pr author:${username}`, sort: "created", order: "desc", per_page: "12" });
  const response = await github(`/search/issues?${query}`);
  if (!response.ok) throw new Error("GitHub pull requests unavailable");
  const data: { items: {
    html_url: string; title: string; draft?: boolean; state: string; created_at: string;
    pull_request?: { merged_at?: string | null };
  }[] } = await response.json();
  return data.items.flatMap((row): Pull[] => {
    const match = /^https:\/\/github\.com\/(.+)\/pull\/(\d+)$/.exec(row.html_url);
    if (!match || !safeRepo.test(match[1]) || !row.pull_request) return [];
    const [, repo, number] = match;
    return [{
      repo, number: Number(number), path: `${repo}/pull/${number}`, title: row.title, date: row.created_at,
      status: row.pull_request.merged_at ? "merged" : row.state === "closed" ? "closed" : row.draft ? "draft" : "open",
    }];
  });
});

const repositories = cached(async (username): Promise<Repository[]> => {
  const response = await github(`/users/${username}/repos?type=owner&sort=pushed&direction=desc&per_page=20`);
  if (!response.ok) throw new Error("GitHub repositories unavailable");
  const rows: {
    full_name: string; language: string | null; stargazers_count: number;
    fork: boolean; pushed_at: string | null;
  }[] = await response.json();
  return rows.flatMap((row) => safeRepo.test(row.full_name) ? [{
    path: row.full_name, name: row.full_name.split("/")[1], language: row.language,
    stars: row.stargazers_count, fork: row.fork, date: row.pushed_at,
  }] : []);
});

const calendar = cached(async (username): Promise<Day[]> => {
  const html = await invoke<string>("github_calendar", { username });
  const doc = document.createElement("template");
  doc.innerHTML = html;
  const counts = new Map(Array.from(doc.content.querySelectorAll("tool-tip[for]"), (tip) => [
    tip.getAttribute("for"), Number(tip.textContent?.trim().match(/^[\d,]+/)?.[0].replaceAll(",", "")),
  ]));
  const days = Array.from(doc.content.querySelectorAll<HTMLElement>("td[data-date][data-level]")).flatMap((cell) => {
    const date = cell.dataset.date ?? "";
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const time = Date.parse(date);
    const level = Number(cell.dataset.level);
    if (!Number.isFinite(time) || !Number.isInteger(level) || level < 0 || level > 4) return [];
    const count = counts.get(cell.id);
    return [{ date, time, level, count: level === 0 ? 0 : count && Number.isFinite(count) ? count : null }];
  }).sort((a, b) => a.time - b.time);
  if (!days.length || days.length > 371) throw new Error("GitHub contribution calendar unavailable");
  return days;
});

const contributors = cached(async (): Promise<Contributors> => {
  const users = new Map<string, Maintainer>();
  let complete = false;
  try {
    for (let page = 1; ; page++) {
      const response = await github(`/repos/${LINUX_SLUG}/contributors?per_page=100&page=${page}`);
      if (response.status === 204) {
        complete = true;
        break;
      }
      if (!response.ok) break;
      const rows: { login?: unknown; avatar_url?: unknown }[] = await response.json();
      for (const row of rows) {
        if (!githubLogin(row.login)) continue;
        const avatar = typeof row.avatar_url === "string" && row.avatar_url.startsWith("https://avatars.githubusercontent.com/")
          ? row.avatar_url : null;
        users.set(row.login.toLowerCase(), { login: row.login, name: null, avatar });
      }
      if (rows.length < 100 && !response.headers.get("Link")?.includes('rel="next"')) {
        complete = true;
        break;
      }
    }
  } catch {
    complete = false;
  }
  const owner = await profile(OWNER).catch(() => ({ login: OWNER, name: null, avatar: null }));
  users.delete(OWNER);
  return { users: [owner, ...users.values()], complete };
});

const contributed = cached(async (username): Promise<boolean> => {
  const query = new URLSearchParams({ q: `repo:${LINUX_SLUG} author:${username}`, per_page: "1" });
  const response = await github(`/search/issues?${query}`);
  if (!response.ok) return false;
  const data: { total_count?: number } = await response.json();
  return Boolean(data.total_count);
});

const open = (path: string) => openLink(`https://github.com/${path}`).catch(() => {});

function useData<T>(key: string, load: (key: string) => Promise<T>, enabled: boolean): T | null | undefined {
  const [snapshot, setSnapshot] = useState<{ key: string; data: T | null }>();
  useEffect(() => {
    if (!enabled) return;
    let live = true;
    const publish = (data: T | null) => {
      if (live) setSnapshot({ key, data });
    };
    const read = () => load(key).then(publish, () => publish(null));
    void read();
    const timer = setInterval(read, TTL);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, [key, load, enabled]);
  return snapshot?.key === key ? snapshot.data : undefined;
}

export function GithubIcon() {
  return (
    <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M7 6v12m10-12v5a4 4 0 0 1-4 4H7" />
      <circle cx="7" cy="4" r="2" /><circle cx="7" cy="20" r="2" /><circle cx="17" cy="4" r="2" />
    </svg>
  );
}

function Avatar({ user, size }: { user: Maintainer; size: number }) {
  return user.avatar ? <img className="github-avatar" src={user.avatar} width={size} height={size} alt="" draggable={false} />
    : <span className="github-avatar" style={{ width: size, height: size }} aria-hidden="true"><GithubIcon /></span>;
}

function Stamp({ date, format }: { date: string; format: Intl.DateTimeFormat }) {
  const time = Date.parse(date);
  return Number.isFinite(time)
    ? <time dateTime={date}>{format.format(time)}</time>
    : null;
}

function Heart() {
  const t = useT().github;
  const id = useId();
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const [dismissed, dismiss] = useState(false);
  const visible = (hover || focus) && !dismissed;

  useEffect(() => {
    if (!visible) return;
    const close = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      dismiss(true);
    };
    window.addEventListener("keydown", close, true);
    return () => window.removeEventListener("keydown", close, true);
  }, [visible]);

  return (
    <span className="github-heart" data-open={visible} onPointerEnter={() => {
      setHover(true);
      dismiss(false);
    }} onPointerLeave={() => setHover(false)}>
      <button type="button" className="github-heart-button" aria-label={t.supporter} aria-describedby={id}
        onFocus={() => { setFocus(true); dismiss(false); }} onBlur={() => setFocus(false)}
        onClick={(event) => { event.currentTarget.focus(); dismiss(false); }}>♥</button>
      <span className="github-heart-tip" id={id} role="tooltip">{HEART}</span>
    </span>
  );
}

function Calendar({ days }: { days: Day[] }) {
  const t = useT().github;
  const lang = useLang();
  const [day, select] = useState<number | null>(null);
  const first = days[0].time - new Date(days[0].time).getUTCDay() * DAY;
  const column = (time: number) => 1 + Math.floor((time - first) / (7 * DAY));
  const months = new Intl.DateTimeFormat(lang, { month: "short", timeZone: "UTC" });
  const dates = new Intl.DateTimeFormat(lang, { dateStyle: "long", timeZone: "UTC" });
  const numbers = new Intl.NumberFormat(lang);
  const current = day === null ? null : days[day];
  const total = days.every((entry) => entry.count !== null) ? days.reduce((sum, entry) => sum + (entry.count ?? 0), 0) : null;
  const monthLabels = days.filter((entry, index) => {
    if (!index) return new Date(entry.time).getUTCDate() <= 21;
    return entry.date.slice(0, 7) !== days[index - 1].date.slice(0, 7);
  });
  const move = (event: KeyboardEvent<HTMLDivElement>) => {
    const start = day ?? days.length - 1;
    const steps: Record<string, number> = { ArrowLeft: -7, ArrowRight: 7, ArrowUp: -1, ArrowDown: 1 };
    const index = event.key === "Home" ? 0 : event.key === "End" ? days.length - 1 : start + steps[event.key];
    if (!Number.isFinite(index)) return;
    event.preventDefault();
    select(Math.min(days.length - 1, Math.max(0, index)));
  };
  const details = current
    ? current.count === null ? dates.format(current.time) : t.dayCount(dates.format(current.time), current.count, numbers.format(current.count))
    : total === null ? t.pastYear : t.contributionCount(total, numbers.format(total));

  return (
    <div className="github-calendar">
      <div className="github-heatmap" tabIndex={0} role="group" aria-label={t.calendarLabel} onKeyDown={move}
        onFocus={() => select((day) => day ?? days.length - 1)} onBlur={() => select(null)}
        onPointerLeave={() => select(null)} style={{ "--weeks": column(days[days.length - 1].time) } as CSSProperties}>
        <div className="github-months" aria-hidden="true">
          {monthLabels.map((entry) => <span key={entry.date} style={{ gridColumn: column(entry.time) }}>{months.format(entry.time)}</span>)}
        </div>
        <div className="github-days" aria-hidden="true">
          {days.map((entry, i) => <span key={entry.date} className="github-day" data-level={entry.level}
            data-selected={day === i} onPointerEnter={() => select(i)} onClick={() => select(i)}
            style={{ gridColumn: column(entry.time), gridRow: 1 + new Date(entry.time).getUTCDay() }} />)}
        </div>
      </div>
      <div className="github-calendar-footer">
        <output aria-live="polite">{details}</output>
        <span className="github-legend" aria-hidden="true">{t.less}{[0, 1, 2, 3, 4].map((level) =>
          <span key={level} className="github-day" data-level={level} />)}{t.more}</span>
      </div>
    </div>
  );
}

export function Github() {
  const t = useT().github;
  const lang = useLang();
  const format = useMemo(() => new Intl.DateTimeFormat(lang, { month: "short", day: "numeric" }), [lang]);
  const settings = useSettings();
  const username = settings.github.username.trim().toLowerCase();
  const [panel, setPanel] = useState<Panel>("activity");
  const reduce = useReducedMotion();
  const animate = settings.general.motion === "full" || (settings.general.motion === "system" && !reduce);
  const enabled = settings.github.enabled && githubLogin(username);
  const result = useData(username, feed, enabled);
  const requests = useData(username, pulls, enabled && panel === "pulls");
  const days = useData(username, calendar, enabled && panel === "calendar");
  const projects = useData(username, repositories, enabled && panel === "repositories");
  const roster = useData(LINUX_SLUG, contributors, enabled && (username !== OWNER || panel === "contributors"));
  const listed = username === OWNER || roster?.users.some((person) => person.login.toLowerCase() === username);
  const authored = useData(username, contributed, Boolean(enabled && roster?.complete && !listed));

  if (!result) return <div className="github-empty" role="status">{!enabled ? t.enterUsername : result === null ? t.unavailable : t.loading}</div>;

  const { user, events } = result;
  const supporter = listed || authored || events?.some((event) => event.repo.toLowerCase() === LINUX_SLUG);
  return (
    <div className="github-view" aria-label="GitHub">
      <motion.div className="github-profile"
        initial={animate ? { opacity: 0, x: -7 } : false} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.22 }}>
        <Avatar user={user} size={46} />
        <div className="github-name">
          <span title={user.name ?? user.login}>{user.name ?? user.login}</span>
          {supporter && <Heart />}
        </div>
        <span className="github-login">@{user.login}</span>
        <div className="github-stats">
          {user.repos !== undefined && <span>{t.repos(user.repos)}</span>}
          {user.followers !== undefined && <span>{t.followers(user.followers)}</span>}
        </div>
        <button type="button" className="github-link" onClick={() => open(user.login)}>{t.profile}</button>
      </motion.div>
      <section className="github-feed">
        <div className="github-tabs" role="group" aria-label={t.viewsLabel}>
          {panels.map((view) => <button key={view} type="button" aria-pressed={view === panel}
            onClick={() => setPanel(view)}>{t.views[view]}</button>)}
        </div>
        <motion.div key={panel} className="github-panel" role="region" aria-label={t.views[panel]} tabIndex={0}
          initial={animate ? { opacity: 0, y: 3 } : false} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.17 }}>
          {panel === "activity" && (events?.length ? events.map((event) => (
            <button type="button" key={event.id} className="github-event" onClick={() => open(event.path)}>
              <GithubIcon />
              <span className="github-event-text">
                <strong title={event.repo}>{event.repo}</strong>
                <span>{t.events[event.kind]}</span>
              </span>
              <Stamp date={event.date} format={format} />
            </button>
          )) : <p role="status">{events ? t.empty : t.unavailable}</p>)}
          {panel === "pulls" && (requests?.length ? requests.map((pull) => (
            <button type="button" key={pull.path} className="github-event" onClick={() => open(pull.path)}>
              <span className="github-pull-state" data-status={pull.status} title={t.pullStatus[pull.status]} aria-label={t.pullStatus[pull.status]} role="img"><GithubIcon /></span>
              <span className="github-event-text">
                <strong title={pull.title}>{pull.title}</strong>
                <span>{pull.repo} #{pull.number}</span>
              </span>
              <Stamp date={pull.date} format={format} />
            </button>
          )) : <p role="status">{requests === undefined ? t.loading : requests === null ? t.unavailable : t.noPulls}</p>)}
          {panel === "calendar" && (days ? <Calendar key={username} days={days} />
            : <p role="status">{days === undefined ? t.loading : t.unavailable}</p>)}
          {panel === "repositories" && (projects?.length ? projects.map((project) => (
            <button type="button" key={project.path} className="github-event" onClick={() => open(project.path)}>
              <GithubIcon />
              <span className="github-event-text">
                <strong title={project.path}>{project.name}</strong>
                <span>{[project.language, project.fork && t.fork, project.stars > 0 && t.stars(project.stars)].filter(Boolean).join(" · ")}</span>
              </span>
              {project.date && <Stamp date={project.date} format={format} />}
            </button>
          )) : <p role="status">{projects === undefined ? t.loading : projects === null ? t.unavailable : t.noRepos}</p>)}
          {panel === "contributors" && (roster ? <>
            {roster.users.map((person) => (
              <button type="button" key={person.login} className="github-event" onClick={() => open(person.login)}>
                <Avatar user={person} size={24} />
                <span className="github-event-text">
                  <strong>{person.name ?? person.login}</strong>
                  {person.name && <span>@{person.login}</span>}
                </span>
                {person.login.toLowerCase() === OWNER && <span className="github-owner">{t.maintainer}</span>}
              </button>
            ))}
            {!roster.complete && <p role="status">{t.rosterUnavailable}</p>}
          </> : <p role="status">{roster === undefined ? t.loading : t.unavailable}</p>)}
        </motion.div>
      </section>
    </div>
  );
}
