// Which sites' cookies a download needs, and filtering a cookies file down to
// them. Cookies are read for one site at a time, only when that site asks the
// user to sign in. Kept free of Raycast imports so it can be checked outside
// Raycast.

const HTTPONLY_PREFIX = "#HttpOnly_";

// Hosts whose videos are served, or whose sign-in cookies live, on another
// domain. yt-dlp's X extractor reads its cookies from api.x.com, including for
// twitter.com links.
const SITE_ALIASES: Record<string, string[]> = {
  "youtu.be": ["youtube.com"],
  "youtube-nocookie.com": ["youtube.com"],
  "twitter.com": ["x.com", "twitter.com"],
  "x.com": ["x.com", "twitter.com"],
};

// Second-level labels under a country code that are registries, not sites:
// "bbc.co.uk" is the site, not "co.uk".
const REGISTRY_LABELS = new Set([
  "co",
  "com",
  "net",
  "org",
  "gov",
  "ac",
  "edu",
]);

/** "www.m.youtube.com" → "youtube.com", "news.bbc.co.uk" → "bbc.co.uk". */
function siteOf(hostname: string): string {
  const labels = hostname.toLowerCase().replace(/\.$/, "").split(".");
  if (labels.length <= 2) return labels.join(".");
  const tld = labels[labels.length - 1];
  const second = labels[labels.length - 2];
  const take = tld.length === 2 && REGISTRY_LABELS.has(second) ? 3 : 2;
  return labels.slice(-take).join(".");
}

/** The sites whose cookies yt-dlp needs for a URL; empty for a non-web URL. */
export function cookieSitesFor(url: string): string[] {
  let host: string;
  try {
    const u = new URL(url);
    if (u.protocol !== "https:" && u.protocol !== "http:") return [];
    host = u.hostname;
  } catch {
    return [];
  }
  if (!host || /^[\d.]+$/.test(host) || host.includes(":")) return [];
  const site = siteOf(host);
  return SITE_ALIASES[site] ?? [site];
}

function cookieDomain(line: string): string {
  const field = line.startsWith(HTTPONLY_PREFIX)
    ? line.slice(HTTPONLY_PREFIX.length)
    : line;
  return field.split("\t")[0].toLowerCase().replace(/^\./, "");
}

function matchesSite(domain: string, sites: string[]): boolean {
  return sites.some((s) => domain === s || domain.endsWith(`.${s}`));
}

/** Filters a Netscape cookies file to the given sites and their subdomains. */
export function filterCookies(
  text: string,
  sites: string[],
): { text: string; kept: number; total: number } {
  const out: string[] = [];
  let kept = 0;
  let total = 0;
  for (const line of text.split("\n")) {
    const isCookie =
      line.startsWith(HTTPONLY_PREFIX) ||
      (line !== "" && !line.startsWith("#"));
    if (!isCookie) {
      out.push(line);
      continue;
    }
    total++;
    if (matchesSite(cookieDomain(line), sites)) {
      out.push(line);
      kept++;
    }
  }
  return { text: out.join("\n"), kept, total };
}
