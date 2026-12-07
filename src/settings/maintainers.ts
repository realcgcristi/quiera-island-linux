import local from "../../.github/MAINTAINERS.json";

export const LINUX_SLUG = "realcgcristi/quiera-island-linux";
const api = "https://api.github.com";
export const LINUX_REPOSITORY = `https://github.com/${LINUX_SLUG}`;

export interface Maintainer {
  login: string;
  name: string | null;
  avatar: string | null;
  repos?: number;
  followers?: number;
}

let cache: { until: number; profiles: Promise<Maintainer[]> } | null = null;

const loginPattern = /^[a-z\d][a-z\d-]{0,38}$/i;
export const githubLogin = (value: unknown): value is string => typeof value === "string" && loginPattern.test(value);

async function roster(): Promise<string[]> {
  const response = await fetch(`${api}/repos/${LINUX_SLUG}/contents/.github/MAINTAINERS.json`, {
    headers: { Accept: "application/vnd.github.raw+json" },
    credentials: "omit",
    signal: AbortSignal.timeout(4500),
  });
  if (!response.ok) return local.maintainers;
  const document: { maintainers?: unknown } = await response.json();
  if (!Array.isArray(document.maintainers)) return local.maintainers;
  const names = document.maintainers.filter(githubLogin);
  return names.length ? names : local.maintainers;
}

export async function profile(login: string): Promise<Maintainer> {
  const response = await fetch(`${api}/users/${login}`, {
    credentials: "omit",
    signal: AbortSignal.timeout(4500),
  });
  if (!response.ok) return { login, name: null, avatar: null };
  const entry: { login?: unknown; name?: unknown; avatar_url?: unknown; public_repos?: unknown; followers?: unknown } = await response.json();
  const avatar = typeof entry.avatar_url === "string" && entry.avatar_url.startsWith("https://avatars.githubusercontent.com/")
    ? entry.avatar_url : null;
  return {
    login: githubLogin(entry.login) ? entry.login : login,
    name: typeof entry.name === "string" && entry.name.trim() ? entry.name : null,
    avatar,
    repos: typeof entry.public_repos === "number" ? entry.public_repos : undefined,
    followers: typeof entry.followers === "number" ? entry.followers : undefined,
  };
}

export function maintainers(): Promise<Maintainer[]> {
  if (cache && cache.until > Date.now()) return cache.profiles;
  const profiles = roster().catch(() => local.maintainers).then((names) =>
    Promise.all([...new Set(names.map((name) => name.toLowerCase()))].slice(0, 12).map((login) =>
      profile(login).catch(() => ({ login, name: null, avatar: null })),
    )),
  );
  cache = { until: Date.now() + 5 * 60_000, profiles };
  return profiles;
}
