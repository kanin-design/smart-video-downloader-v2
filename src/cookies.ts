import { environment, getPreferenceValues, LocalStorage } from "@raycast/api";
import { execa } from "execa";
import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import * as path from "path";
import { cookieSitesFor, filterCookies } from "./cookie-filter.js";
import {
  type CookieFailure,
  findCookieFailure,
  isChromiumBrowser,
  noBrowserFailure,
  notSignedInFailure,
  readerFailure,
  type ReaderStatus,
  timeoutFailure,
} from "./cookie-errors.js";
import type { ExtensionPreferences } from "./types.js";
import { findExecutable, getEnv, getLogDir, newRunId } from "./utils.js";

// Sign-in cookies are read only when a site asks the user to sign in, only for
// that site, and only into files that live as long as one yt-dlp run. Nothing
// is kept on disk between downloads.

// ── Which browser ─────────────────────────────────────────────────────────────

const BROWSER_BUNDLE_IDS: Record<string, string> = {
  "com.google.chrome": "Chrome",
  "com.brave.browser": "Brave",
  "com.microsoft.edgemac": "Edge",
  "org.chromium.chromium": "Chromium",
  "com.operasoftware.opera": "Opera",
  "com.vivaldi.vivaldi": "Vivaldi",
  "com.naver.whale": "Whale",
  "org.mozilla.firefox": "Firefox",
  "com.apple.safari": "Safari",
};

let defaultBrowserCache: string | null | undefined;

function defaultBrowser(): string | null {
  if (defaultBrowserCache !== undefined) return defaultBrowserCache;
  try {
    const bundleId = execFileSync(
      "/usr/bin/osascript",
      [
        "-l",
        "JavaScript",
        "-e",
        'ObjC.import("AppKit"); const u = $.NSWorkspace.sharedWorkspace.URLForApplicationToOpenURL($.NSURL.URLWithString("https://example.com")); u.isNil() ? "" : $.NSBundle.bundleWithURL(u).bundleIdentifier.js',
      ],
      { encoding: "utf-8", timeout: 5000 },
    ).trim();
    defaultBrowserCache = BROWSER_BUNDLE_IDS[bundleId.toLowerCase()] ?? null;
  } catch {
    defaultBrowserCache = null;
  }
  return defaultBrowserCache;
}

/** The browser to read sign-in cookies from; null when Off or unsupported. */
export function cookieBrowser(): { browser: string | null; off: boolean } {
  const choice =
    getPreferenceValues<ExtensionPreferences>().cookieBrowser ?? "default";
  if (choice === "off") return { browser: null, off: true };
  if (choice === "default") return { browser: defaultBrowser(), off: false };
  return { browser: choice, off: false };
}

// ── The cookie reader ─────────────────────────────────────────────────────────

// assets/read-cookies.cjs reads a Chromium browser's database itself and
// decrypts only the site's rows, where yt-dlp would decrypt every cookie in the
// browser. It runs under Raycast's own Node as a child of Raycast, so it has
// Raycast's Full Disk Access; a download's shell runs it the same way.

/**
 * The command that reads a site's cookies from a Chromium browser into
 * `outPath`, printing one JSON status line; null for other browsers, which
 * yt-dlp reads.
 */
export function cookieReaderCommand(
  browser: string,
  sites: string[],
  outPath: string,
): string[] | null {
  if (!isChromiumBrowser(browser)) return null;
  return [
    process.execPath,
    "--no-warnings",
    path.join(environment.assetsPath, "read-cookies.cjs"),
    "--browser",
    browser.toLowerCase(),
    "--sites",
    sites.join(","),
    "--out",
    outPath,
  ];
}

// ── Per-run cookie files ──────────────────────────────────────────────────────

// yt-dlp reads its cookies file when it starts, so a file left by a run that
// was killed is safe to delete soon after.
const STALE_RUN_FILE_MS = 60 * 60 * 1000;

function getCookieRunDir(): string {
  return path.join(environment.supportPath, "cookie-runs");
}

/** The owner-only folder for per-run cookie files; old leftovers are pruned. */
function ensureCookieRunDir(): string {
  const dir = getCookieRunDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    const cutoff = Date.now() - STALE_RUN_FILE_MS;
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      if (statSync(file).mtimeMs < cutoff) unlinkSync(file);
    }
  } catch {
    // ignore — leftovers are only clutter
  }
  return dir;
}

/** A path in the run folder for one run's cookies; nothing is written yet. */
export function cookieRunPath(runId: string): string {
  return path.join(ensureCookieRunDir(), `${runId.replace(/[^\w-]/g, "_")}`);
}

/** Writes cookies for one yt-dlp run, owner-only. Returns the file path. */
export function writeRunCookies(runId: string, text: string): string {
  const file = `${cookieRunPath(runId)}.txt`;
  writeFileSync(file, text, { mode: 0o600 });
  return file;
}

/** Deletes a per-run cookie file; ignores anything outside the run folder. */
export function removeRunCookies(file: string | null): void {
  if (!file || path.dirname(file) !== getCookieRunDir()) return;
  try {
    unlinkSync(file);
  } catch {
    // ignore — pruned later
  }
}

// ── Cookies read for a URL, kept in memory ────────────────────────────────────

// Cookies read while loading a video are used again when it is downloaded, so
// one read covers both. Kept in this process's memory only.
const REMEMBER_MS = 15 * 60 * 1000;
const remembered = new Map<string, { text: string; at: number }>();

export function rememberCookies(url: string, text: string): void {
  remembered.set(url, { text, at: Date.now() });
}

export function forgetCookies(url: string): void {
  remembered.delete(url);
}

export function rememberedCookies(url: string): string | null {
  const entry = remembered.get(url);
  if (!entry) return null;
  if (Date.now() - entry.at > REMEMBER_MS) {
    remembered.delete(url);
    return null;
  }
  return entry.text;
}

// ── Reading ───────────────────────────────────────────────────────────────────

const READ_TIMEOUT_MS = 2 * 60 * 1000;

// Keeps the output of the last read for troubleshooting: counts, errors and
// status, never cookie values.
function writeReadLog(
  label: string,
  exitCode: number | undefined,
  timedOut: boolean,
  output: string,
): void {
  try {
    mkdirSync(getLogDir(), { recursive: true });
    writeFileSync(
      path.join(getLogDir(), "cookie-read.log"),
      `${new Date().toISOString()} ${label} exit=${exitCode ?? "?"} timedOut=${timedOut}\n${output}\n`,
    );
  } catch {
    // ignore — the log is only for troubleshooting
  }
}

function removeQuietly(file: string): void {
  try {
    if (existsSync(file)) unlinkSync(file);
  } catch {
    // ignore
  }
}

async function readWithReader(
  command: string[],
  browser: string,
  sites: string[],
): Promise<CookieFailure | null> {
  const [node, ...args] = command;
  let status: ReaderStatus | null = null;
  let output = "";
  let timedOut = false;
  let exitCode: number | undefined;
  try {
    const result = await execa(node, args, {
      env: getEnv(),
      reject: false,
      // The reader ends a Keychain prompt left open at 110 s; this is a backstop.
      timeout: READ_TIMEOUT_MS,
    });
    output = result.stderr ?? "";
    timedOut = result.timedOut;
    exitCode = result.exitCode;
    const line = (result.stdout ?? "").trim().split("\n").at(-1) ?? "";
    status = line ? (JSON.parse(line) as ReaderStatus) : null;
  } catch (err) {
    output = err instanceof Error ? err.message : String(err);
  }
  writeReadLog(
    `${browser} ${sites.join(",")}`,
    exitCode,
    timedOut,
    `${JSON.stringify(status)}\n${output}`,
  );
  if (timedOut && !status) return timeoutFailure(browser);
  return readerFailure(browser, sites, status);
}

// Firefox and Safari: yt-dlp reads the browser itself and exports every
// cookie; the caller keeps only the site's. It runs as part of Raycast, so for
// protected browsers it needs Raycast to have Full Disk Access.
async function readWithYtdlp(
  browser: string,
  sites: string[],
  outPath: string,
): Promise<CookieFailure | null> {
  const ytdlp = findExecutable("yt-dlp");
  if (!ytdlp) {
    return {
      kind: "other",
      title: "yt-dlp not found",
      message: "Install yt-dlp with Homebrew, then try again.",
    };
  }

  // yt-dlp exits non-zero here because no URL is given — expected. Its output
  // says whether the cookies were actually read.
  let output = "";
  let timedOut = false;
  let exitCode: number | undefined;
  try {
    const result = await execa(
      ytdlp,
      ["--cookies-from-browser", browser.toLowerCase(), "--cookies", outPath],
      {
        env: getEnv(),
        reject: false,
        all: true,
        // A Keychain prompt left unanswered would otherwise hang forever.
        timeout: READ_TIMEOUT_MS,
      },
    );
    output = result.all ?? "";
    timedOut = result.timedOut;
    exitCode = result.exitCode;
  } catch (err) {
    output = err instanceof Error ? err.message : String(err);
  }
  writeReadLog(`${browser} ${sites.join(",")}`, exitCode, timedOut, output);

  let fileWritten = false;
  try {
    fileWritten = existsSync(outPath) && statSync(outPath).size > 100;
  } catch {
    fileWritten = false;
  }
  return timedOut
    ? timeoutFailure(browser)
    : findCookieFailure(browser, output, fileWritten);
}

export type SiteCookies =
  | { ok: true; text: string; count: number; browser: string; sites: string[] }
  | { ok: false; failure: CookieFailure };

// One read at a time per browser and site, so two views asking at once share
// one Keychain prompt.
const readsInFlight = new Map<string, Promise<SiteCookies>>();

/** Reads the sign-in cookies a URL's site needs from the chosen browser. */
export function readSiteCookies(url: string): Promise<SiteCookies> {
  const sites = cookieSitesFor(url);
  const { browser, off } = cookieBrowser();
  if (!browser || sites.length === 0) {
    return Promise.resolve({
      ok: false,
      failure: noBrowserFailure(sites, off),
    });
  }
  const key = `${browser}|${sites.join(",")}`;
  const inFlight = readsInFlight.get(key);
  if (inFlight) return inFlight;
  const read = (async () => {
    try {
      return await doReadSiteCookies(browser, sites);
    } finally {
      readsInFlight.delete(key);
    }
  })();
  readsInFlight.set(key, read);
  return read;
}

async function doReadSiteCookies(
  browser: string,
  sites: string[],
): Promise<SiteCookies> {
  let outPath: string;
  try {
    outPath = `${cookieRunPath(newRunId("read"))}.txt`;
    // Owner-only from the start. yt-dlp and the reader truncate an existing
    // file when they write, which keeps this mode.
    writeFileSync(outPath, "", { mode: 0o600 });
  } catch (err) {
    return {
      ok: false,
      failure: {
        kind: "other",
        title: "Could not read cookies",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }

  try {
    const reader = cookieReaderCommand(browser, sites, outPath);
    const failure = reader
      ? await readWithReader(reader, browser, sites)
      : await readWithYtdlp(browser, sites, outPath);
    if (failure) return { ok: false, failure };

    const filtered = filterCookies(readFileSync(outPath, "utf-8"), sites);
    if (filtered.kept === 0) {
      return { ok: false, failure: notSignedInFailure(browser, sites) };
    }
    return {
      ok: true,
      text: filtered.text,
      count: filtered.kept,
      browser,
      sites,
    };
  } catch (err) {
    return {
      ok: false,
      failure: {
        kind: "other",
        title: "Could not read cookies",
        message: err instanceof Error ? err.message : String(err),
      },
    };
  } finally {
    removeQuietly(outPath);
  }
}

// ── Cleanup of the old saved-cookies design ───────────────────────────────────

/** Deletes the cookies file earlier versions kept between downloads. */
export async function removeSavedCookies(): Promise<void> {
  for (const name of ["yt-cookies.txt", "yt-cookies.txt.new"]) {
    removeQuietly(path.join(environment.supportPath, name));
  }
  removeQuietly(path.join(getLogDir(), "cookie-extract.log"));
  await LocalStorage.removeItem("last-cookie-browser");
  await LocalStorage.removeItem("last-cookie-extracted-at");
}
