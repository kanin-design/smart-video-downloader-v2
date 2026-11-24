import { readdirSync } from "fs";

// When a site needs sign-in cookies, and why reading them failed, worked out
// from yt-dlp's and the cookie reader's output. Kept free of Raycast imports so
// it can be checked outside Raycast.

export interface CookieFailure {
  kind:
    | "blocked"
    | "keychain"
    | "timeout"
    | "not-installed"
    | "no-cookies"
    | "no-browser"
    | "cancelled"
    | "still-blocked"
    | "other";
  title: string;
  message: string;
}

// yt-dlp errors that sign-in cookies can fix: YouTube's bot and age checks,
// private and members-only videos, and every extractor's "Use --cookies" hint.
// Written for both JavaScript and `grep -iE`, so no \b or lookarounds.
export const SIGN_IN_ERROR_PATTERN =
  "sign in|(^|[^a-z])log ?in|--cookies|members[- ]only|join this channel|private video|video is private|age[- ]restricted|registered users|not a bot";

const SIGN_IN_ERROR = new RegExp(SIGN_IN_ERROR_PATTERN, "i");

/** Whether yt-dlp failed because the site wants the user signed in. */
export function isSignInError(output: string): boolean {
  return output
    .split("\n")
    .some((l) => l.startsWith("ERROR:") && SIGN_IN_ERROR.test(l));
}

/** The site named in messages: "x.com" for ["x.com", "twitter.com"]. */
export function siteLabel(sites: string[]): string {
  return sites[0] ?? "this site";
}

// yt-dlp prints this when Chrome's Safe Storage key could not be read from the
// Keychain. It still writes a cookies file, but every encrypted cookie is
// missing from it, so the file is useless.
const KEYCHAIN_FAILED = /find-generic-password failed|no key found/;

// macOS denies reading some browsers' data folders (Safari always; Chrome,
// Brave and Edge on macOS 27) unless the app that runs yt-dlp has Full Disk
// Access. yt-dlp skips a folder it can't read and reports a missing database,
// so the folder itself is checked to tell "blocked" from "not installed".
const DATABASE_NOT_FOUND = /could not find \S+ cookies database in "([^"]+)"/;
const ACCESS_DENIED = /Operation not permitted|Permission denied/;

type FolderState = "readable" | "blocked" | "missing";

function folderState(dir: string): FolderState {
  try {
    readdirSync(dir);
    return "readable";
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM" || code === "EACCES" ? "blocked" : "missing";
  }
}

// yt-dlp always ends with this error when run without a URL, as extraction is.
const NO_URL_ERROR = "You must provide at least one URL";
const EXTRACTED_COUNT = /Extracted (\d+) cookies from/;

export const READER_APP_NAME = "Smart Video Downloader Cookies";

// Chromium browsers: their cookie key is in the Keychain, and the cookie reader
// app can read them.
const KEYCHAIN_BROWSERS = new Set([
  "Chrome",
  "Brave",
  "Chromium",
  "Edge",
  "Opera",
  "Vivaldi",
  "Whale",
]);

// The Keychain item is "<name> Safe Storage"; Edge's name differs from ours.
function keychainName(browser: string): string {
  return browser === "Edge" ? "Microsoft Edge" : browser;
}

export function isChromiumBrowser(browser: string): boolean {
  return KEYCHAIN_BROWSERS.has(browser);
}

function lastErrorLine(output: string): string | null {
  const lines = output
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.startsWith("ERROR:") && !l.includes(NO_URL_ERROR));
  const last = lines.at(-1);
  if (!last) return null;
  const text = last.replace(/^ERROR:\s*/, "");
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

// yt-dlp runs as part of Raycast, so it is Raycast that macOS blocks. Chromium
// browsers are better read by the cookie reader app than by giving Raycast
// Full Disk Access.
function blockedFailure(browser: string): CookieFailure {
  return {
    kind: "blocked",
    title: `macOS blocked access to ${browser}`,
    message: isChromiumBrowser(browser)
      ? `Give Raycast Full Disk Access, or install ${READER_APP_NAME}.`
      : "Give Raycast Full Disk Access, then restart Raycast.",
  };
}

/** What the cookie reader app writes to its status file. */
export interface ReaderStatus {
  ok: boolean;
  kind: string;
  message: string;
  count: number;
  failed: number;
}

/** Returns why the cookie reader failed, or null when it succeeded. */
export function readerFailure(
  browser: string,
  sites: string[],
  status: ReaderStatus | null,
): CookieFailure | null {
  if (status?.ok) return null;
  const keyName = keychainName(browser);
  switch (status?.kind) {
    case "blocked":
      return {
        kind: "blocked",
        title: `macOS blocked access to ${browser}`,
        message: `Give ${READER_APP_NAME} Full Disk Access.`,
      };
    case "not-installed":
      return {
        kind: "not-installed",
        title: `${browser} not found`,
        message: `No ${browser} profile on this Mac.`,
      };
    case "no-database":
      return {
        kind: "no-cookies",
        title: `No ${browser} cookies found`,
        message: `Open ${browser} once, then try again.`,
      };
    case "no-cookies":
      return notSignedInFailure(browser, sites);
    case "auth-cancelled":
      return {
        kind: "cancelled",
        title: "Touch ID cancelled",
        message: `${siteLabel(sites)} needs you signed in. Try again to use your ${browser} cookies.`,
      };
    case "auth-failed":
    case "auth-unavailable":
      return {
        kind: "other",
        title: "Touch ID failed",
        message: status.message || "Try again.",
      };
    case "keychain-denied":
      return {
        kind: "keychain",
        title: "Keychain access denied",
        message: `Choose Always Allow for “${keyName} Safe Storage” when macOS asks.`,
      };
    case "keychain-missing":
      return {
        kind: "keychain",
        title: `${browser} key not in Keychain`,
        message: `Open ${browser} once, then try again.`,
      };
    case "decrypt-failed":
      return {
        kind: "other",
        title: `Could not decrypt ${browser} cookies`,
        message: status.message,
      };
    case "timeout":
      return {
        kind: "timeout",
        title: "Touch ID not answered",
        message: "Try again and answer the prompt.",
      };
    default:
      return {
        kind: "other",
        title: "Could not read cookies",
        message: status?.message || `${READER_APP_NAME} gave no result.`,
      };
  }
}

export function timeoutFailure(browser: string): CookieFailure {
  return KEYCHAIN_BROWSERS.has(browser)
    ? {
        kind: "timeout",
        title: "Keychain prompt not answered",
        message: "Try again and answer the macOS password prompt.",
      }
    : {
        kind: "timeout",
        title: "Reading cookies timed out",
        message: `yt-dlp did not finish reading ${browser} cookies.`,
      };
}

/**
 * Returns why extraction failed, or null if yt-dlp's output shows no failure.
 * `fileWritten` is whether yt-dlp produced a non-trivial cookies file.
 */
export function findCookieFailure(
  browser: string,
  output: string,
  fileWritten: boolean,
): CookieFailure | null {
  if (KEYCHAIN_FAILED.test(output)) {
    return {
      kind: "keychain",
      title: "Keychain access denied",
      message: `Allow access to “${keychainName(browser)} Safe Storage” when macOS asks.`,
    };
  }

  const notFound = output.match(DATABASE_NOT_FOUND);
  if (notFound) {
    const state = folderState(notFound[1]);
    if (state === "blocked") return blockedFailure(browser);
    if (state === "missing") {
      return {
        kind: "not-installed",
        title: `${browser} not found`,
        message: `No ${browser} profile on this Mac.`,
      };
    }
    return {
      kind: "no-cookies",
      title: `No ${browser} cookies found`,
      message: `Open ${browser} once, then try again.`,
    };
  }

  if (ACCESS_DENIED.test(output)) return blockedFailure(browser);

  const count = output.match(EXTRACTED_COUNT);
  if (count && Number(count[1]) === 0) {
    return {
      kind: "no-cookies",
      title: `No ${browser} cookies found`,
      message: `Sign in to the site in ${browser}, then try again.`,
    };
  }

  if (fileWritten) return null;

  return {
    kind: "other",
    title: "Could not read cookies",
    message: lastErrorLine(output) ?? "yt-dlp wrote no cookies.",
  };
}

export function notSignedInFailure(
  browser: string,
  sites: string[],
): CookieFailure {
  return {
    kind: "no-cookies",
    title: `Not signed in to ${siteLabel(sites)}`,
    message: `Sign in to ${siteLabel(sites)} in ${browser}, then try again.`,
  };
}

/** The site still refused after getting the browser's cookies. */
export function stillBlockedFailure(
  browser: string,
  sites: string[],
  output: string,
): CookieFailure {
  return {
    kind: "still-blocked",
    title: `${siteLabel(sites)} refused your ${browser} sign-in`,
    message:
      lastErrorLine(output) ??
      `Sign in to ${siteLabel(sites)} in ${browser} again, then try again.`,
  };
}

/** No browser to read cookies from: Cookies From is Off, or unknown. */
export function noBrowserFailure(sites: string[], off: boolean): CookieFailure {
  return {
    kind: "no-browser",
    title: `${siteLabel(sites)} needs you signed in`,
    message: off
      ? "Choose a browser in Cookies From to use its sign-in."
      : "Your default browser isn't supported. Choose one in Cookies From.",
  };
}
