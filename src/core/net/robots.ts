import { sleep } from './ratelimit';
import { assertFetchable } from './ssrf';

/**
 * A small robots.txt implementation: group directives by user-agent, then match
 * the longest applicable rule. Fetched once per origin and cached for the run.
 * If robots.txt cannot be fetched we allow the crawl (the standard's own
 * "unavailable means allowed" reading), but a 401/403 on it means disallow.
 */

interface Rule {
  allow: boolean;
  path: string;
}
interface RobotsFile {
  rules: Rule[];
  crawlDelayMs: number;
  allowAll: boolean;
}

const cache = new Map<string, Promise<RobotsFile>>();
const USER_AGENT_TOKEN = 'interviewprepkit';
const MAX_ROBOTS_REDIRECTS = 4;

export function robotsCacheClear(): void {
  cache.clear();
}

export function parseRobots(body: string, agent = USER_AGENT_TOKEN): RobotsFile {
  const lines = body.split(/\r?\n/);
  const groups: { agents: string[]; rules: Rule[]; crawlDelay?: number }[] = [];
  let current: { agents: string[]; rules: Rule[]; crawlDelay?: number } | null = null;
  let lastWasAgent = false;

  for (const raw of lines) {
    const line = raw.split('#')[0].trim();
    if (!line) continue;
    const idx = line.indexOf(':');
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [] };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    if (!current) continue;
    lastWasAgent = false;
    if (field === 'disallow') current.rules.push({ allow: false, path: value });
    else if (field === 'allow') current.rules.push({ allow: true, path: value });
    else if (field === 'crawl-delay') {
      const n = Number(value);
      if (Number.isFinite(n)) current.crawlDelay = n;
    }
  }

  const specific = groups.filter((g) => g.agents.some((a) => a.includes(agent)));
  const wildcard = groups.filter((g) => g.agents.includes('*'));
  const chosen = specific.length ? specific : wildcard;
  const rules = chosen.flatMap((g) => g.rules).filter((r) => r.path !== '');
  const crawlDelay = chosen.find((g) => g.crawlDelay !== undefined)?.crawlDelay ?? 0;

  return {
    rules,
    crawlDelayMs: Math.min(10_000, Math.max(0, crawlDelay * 1000)),
    allowAll: chosen.length === 0,
  };
}

function matches(rulePath: string, urlPath: string): boolean {
  // Supports the * wildcard and the $ end-anchor.
  if (!rulePath.includes('*') && !rulePath.endsWith('$')) return urlPath.startsWith(rulePath);
  const escaped = rulePath
    .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\\\$$/, '$');
  return new RegExp(`^${escaped}`).test(urlPath);
}

export function isAllowedBy(robots: RobotsFile, urlPath: string): boolean {
  if (robots.allowAll) return true;
  let best: Rule | null = null;
  for (const rule of robots.rules) {
    if (!matches(rule.path, urlPath)) continue;
    if (!best || rule.path.length > best.path.length ||
        (rule.path.length === best.path.length && rule.allow && !best.allow)) {
      best = rule;
    }
  }
  return best ? best.allow : true;
}

/** Check each destination before fetching; robots redirects are untrusted just like page redirects. */
async function requestRobots(origin: string): Promise<Response> {
  const signal = AbortSignal.timeout(6000);
  let url = new URL('/robots.txt', origin);

  for (let hop = 0; ; hop++) {
    url = await assertFetchable(url.toString());
    const res = await fetch(url, {
      signal,
      headers: { 'user-agent': USER_AGENT_TOKEN },
      redirect: 'manual',
    });
    const location = res.headers.get('location');
    if (res.status < 300 || res.status >= 400 || !location) return res;

    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_ROBOTS_REDIRECTS) throw new Error('Too many robots.txt redirects');
    url = new URL(location, url);
  }
}

async function loadRobots(origin: string): Promise<RobotsFile> {
  try {
    const res = await requestRobots(origin);
    if (res.status === 401 || res.status === 403) {
      return { rules: [{ allow: false, path: '/' }], crawlDelayMs: 0, allowAll: false };
    }
    if (!res.ok) return { rules: [], crawlDelayMs: 0, allowAll: true };
    const body = (await res.text()).slice(0, 200_000);
    return parseRobots(body);
  } catch {
    return { rules: [], crawlDelayMs: 0, allowAll: true };
  }
}

export async function robotsFor(url: URL): Promise<RobotsFile> {
  const origin = url.origin;
  let entry = cache.get(origin);
  if (!entry) {
    entry = loadRobots(origin);
    cache.set(origin, entry);
  }
  return entry;
}

export async function isCrawlAllowed(url: URL): Promise<{ allowed: boolean; crawlDelayMs: number }> {
  if (process.env.RESPECT_ROBOTS === 'false') return { allowed: true, crawlDelayMs: 0 };
  const robots = await robotsFor(url);
  return { allowed: isAllowedBy(robots, url.pathname + url.search), crawlDelayMs: robots.crawlDelayMs };
}

export async function applyCrawlDelay(url: URL): Promise<void> {
  const { crawlDelayMs } = await isCrawlAllowed(url);
  if (crawlDelayMs > 0) await sleep(crawlDelayMs);
}
