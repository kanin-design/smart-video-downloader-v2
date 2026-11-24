import { getPreferenceValues, showToast, Toast } from "@raycast/api";
import { execa } from "execa";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { spawn } from "child_process";
import * as path from "path";
import { cookieSitesFor } from "./cookie-filter.js";
import {
  type CookieFailure,
  isSignInError,
  SIGN_IN_ERROR_PATTERN,
  siteLabel,
  stillBlockedFailure,
} from "./cookie-errors.js";
import {
  cookieBrowser,
  cookieRunPath,
  readSiteCookies,
  forgetCookies,
  rememberCookies,
  rememberedCookies,
  removeRunCookies,
  type SiteCookies,
  useReaderFor,
  writeRunCookies,
} from "./cookies.js";
import type {
  ExtensionPreferences,
  JobRecord,
  PlaylistMetadata,
  VideoMetadata,
} from "./types.js";
import {
  computeProgress,
  findExecutable,
  getEnv,
  getExpectedStreams,
  getFormatLabel,
  getLogDir,
  getResolutionLabel,
  isProcessRunning,
  killProcessByLogFile,
  newRunId,
  resolveDownloadPath,
  sanitizeTitle,
  shq,
} from "./utils.js";
import {
  addJob,
  completeJob,
  ensureLogDir,
  getJobById,
  getJobs,
  getProgress,
  isPolling,
  removeJob,
  setJobs,
  startPolling,
  stopPolling,
  updateJobMediaInfo,
  updateProgress,
} from "./store.js";

// ── Sign-in ──────────────────────────────────────────────────────────────────

// Every yt-dlp run starts without cookies. Only when the site asks the user to
// sign in are that site's cookies read from the browser (Touch ID with the
// cookie reader app), and the run is tried once more with them.

type FetchState = {
  cancelled: boolean;
  proc: { kill: () => void } | null;
};

type FetchOutcome =
  | { ok: true; stdout: string }
  | { ok: false; message: string; signIn: CookieFailure | null };

async function runFetch(
  ytdlp: string,
  args: string[],
  state: FetchState,
): Promise<{ exitCode: number; output: string; stdout: string }> {
  const proc = execa(ytdlp, args, { env: getEnv(), reject: false });
  state.proc = proc;
  const result = await proc;
  return {
    exitCode: result.exitCode ?? 1,
    output: result.stderr || result.stdout || "Unknown error",
    stdout: result.stdout,
  };
}

async function readCookiesWithToast(url: string): Promise<SiteCookies> {
  const { browser } = cookieBrowser();
  const toast = browser
    ? await showToast({
        style: Toast.Style.Animated,
        title: `Reading ${browser} cookies for ${siteLabel(cookieSitesFor(url))}…`,
      })
    : null;
  try {
    return await readSiteCookies(url);
  } finally {
    await toast?.hide();
  }
}

/**
 * Runs yt-dlp for a URL, adding the site's sign-in cookies only if the site
 * asks for them. Returns null when cancelled.
 */
async function fetchWithSignIn(
  url: string,
  makeArgs: (cookies: string | null) => string[],
  state: FetchState,
): Promise<FetchOutcome | null> {
  const ytdlp = findExecutable("yt-dlp");
  if (!ytdlp) {
    return { ok: false, message: "yt-dlp is not installed", signIn: null };
  }

  // Cookies read for this URL in the last few minutes (say, before Try Again)
  // are used from the start.
  const earlier = rememberedCookies(url);
  let cookieFile = earlier ? writeRunCookies(newRunId("fetch"), earlier) : null;
  try {
    let run = await runFetch(ytdlp, makeArgs(cookieFile), state);
    if (state.cancelled) return null;
    if (run.exitCode === 0) return { ok: true, stdout: run.stdout };
    if (!isSignInError(run.output)) {
      return { ok: false, message: run.output, signIn: null };
    }

    // Cookies from earlier that no longer work are dropped, then read fresh.
    if (earlier) forgetCookies(url);
    removeRunCookies(cookieFile);
    cookieFile = null;
    const read = await readCookiesWithToast(url);
    if (state.cancelled) return null;
    if (!read.ok) {
      return { ok: false, message: run.output, signIn: read.failure };
    }

    cookieFile = writeRunCookies(newRunId("fetch"), read.text);
    run = await runFetch(ytdlp, makeArgs(cookieFile), state);
    if (state.cancelled) return null;
    if (run.exitCode === 0) {
      rememberCookies(url, read.text);
      return { ok: true, stdout: run.stdout };
    }
    return {
      ok: false,
      message: run.output,
      signIn: isSignInError(run.output)
        ? stillBlockedFailure(read.browser, read.sites, run.output)
        : null,
    };
  } finally {
    removeRunCookies(cookieFile);
  }
}

function isCancelError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes("killed") || msg.includes("cancel");
}

// ── Metadata fetch ───────────────────────────────────────────────────────────

function buildMetadataArgs(
  url: string,
  prefs: ExtensionPreferences,
  cookies: string | null,
): string[] {
  const args: string[] = [];
  if (prefs.forceIpv4) args.push("--force-ipv4");
  if (cookies) args.push("--cookies", cookies);
  args.push("--no-playlist", "--dump-json", "--format-sort=res,ext,tbr", url);
  return args;
}

export type CancelFetch = { cancel: () => void };

/** `signIn` is set when the site needs sign-in and the cookies didn't help. */
export type FetchErrorHandler = (
  err: string,
  signIn: CookieFailure | null,
) => void;

export function startMetadataFetch(
  url: string,
  prefs: ExtensionPreferences,
  onSuccess: (meta: VideoMetadata) => void,
  onError: FetchErrorHandler,
): CancelFetch {
  const state: FetchState = { cancelled: false, proc: null };

  (async () => {
    try {
      const outcome = await fetchWithSignIn(
        url,
        (cookies) => buildMetadataArgs(url, prefs, cookies),
        state,
      );
      if (!outcome || state.cancelled) return;
      if (!outcome.ok) {
        onError(outcome.message, outcome.signIn);
        return;
      }
      onSuccess(JSON.parse(outcome.stdout) as VideoMetadata);
    } catch (err: unknown) {
      if (state.cancelled || isCancelError(err)) return;
      onError(err instanceof Error ? err.message : String(err), null);
    }
  })();

  return {
    cancel: () => {
      state.cancelled = true;
      state.proc?.kill();
    },
  };
}

// ── Playlist metadata fetch ───────────────────────────────────────────────────

export function startPlaylistFetch(
  url: string,
  prefs: ExtensionPreferences,
  onSuccess: (meta: PlaylistMetadata) => void,
  onError: FetchErrorHandler,
): CancelFetch {
  const state: FetchState = { cancelled: false, proc: null };

  (async () => {
    try {
      const outcome = await fetchWithSignIn(
        url,
        (cookies) => {
          const args: string[] = [];
          if (prefs.forceIpv4) args.push("--force-ipv4");
          if (cookies) args.push("--cookies", cookies);
          // --flat-playlist skips per-video requests; -J returns one JSON object.
          args.push("--flat-playlist", "-J", url);
          return args;
        },
        state,
      );
      if (!outcome || state.cancelled) return;
      if (!outcome.ok) {
        onError(
          outcome.message || "Could not fetch playlist info",
          outcome.signIn,
        );
        return;
      }
      const data = JSON.parse(outcome.stdout) as {
        id?: string;
        title?: string;
        playlist_count?: number;
        uploader?: string;
        thumbnail?: string;
        entries?: { thumbnail?: string }[];
      };
      onSuccess({
        id: String(data.id ?? ""),
        title: data.title ?? "Playlist",
        count: data.playlist_count ?? data.entries?.length ?? 0,
        uploader: data.uploader,
        thumbnail: data.entries?.[0]?.thumbnail ?? data.thumbnail,
      });
    } catch (err: unknown) {
      if (state.cancelled || isCancelError(err)) return;
      onError(err instanceof Error ? err.message : String(err), null);
    }
  })();

  return {
    cancel: () => {
      state.cancelled = true;
      state.proc?.kill();
    },
  };
}

// ── Log helpers ──────────────────────────────────────────────────────────────

function readLog(logFile: string): string {
  try {
    return readFileSync(logFile, "utf-8");
  } catch {
    return "";
  }
}

// ── Download spawning ────────────────────────────────────────────────────────

// Filename templates. Write the pattern as a plain string with $tag placeholders;
// fillTemplate substitutes them with whatever values you pass in. The same
// templates drive both the JS-rendered filename (view-mode) and the yt-dlp
// output template (headless), by passing different values for the same tags.
const FILENAME_TEMPLATE_WITH_UPLOADER = "$uploader — $title";
const FILENAME_TEMPLATE_TITLE_ONLY = "$title";
const ID_SUFFIX_TEMPLATE = " ($id)";

function fillTemplate(template: string, vars: Record<string, string>): string {
  return template.replace(/\$(\w+)/g, (match, key) => vars[key] ?? match);
}

function buildOutputPath(
  prefs: ExtensionPreferences,
  format: JobRecord["format"],
  title: string,
  videoId: string,
  uploader?: string,
  playlistMode?: boolean,
): string {
  const dir = resolveDownloadPath(prefs.downloadPath);
  const ext = format.type === "audio" ? "m4a" : "mp4";
  const isHeadless = format.type === "headless";

  // Playlist downloads use yt-dlp token templates so every video in the
  // playlist gets its own resolved filename. Videos are grouped into a
  // subfolder named after the playlist (%(playlist_title)s).
  if (playlistMode) {
    const vars = { uploader: "%(uploader)s", title: "%(title)s", id: "%(id)s" };
    const stemTemplate = prefs.prefixUploaderInFilename
      ? FILENAME_TEMPLATE_WITH_UPLOADER
      : FILENAME_TEMPLATE_TITLE_ONLY;
    const fullTemplate = prefs.includeIdInFilename
      ? stemTemplate + ID_SUFFIX_TEMPLATE
      : stemTemplate;
    return path.join(
      dir,
      "%(playlist_title)s",
      `${fillTemplate(fullTemplate, vars)}.${ext}`,
    );
  }

  // Headless passes literal yt-dlp tokens that get resolved at download time.
  // View-mode passes sanitized real strings.
  const vars: Record<string, string> = isHeadless
    ? { uploader: "%(uploader)s", title: "%(title)s", id: "%(id)s" }
    : {
        uploader: uploader ? sanitizeTitle(uploader) : "",
        title: sanitizeTitle(title),
        id: videoId,
      };

  // Include uploader if the pref is on AND a value is actually available.
  // Headless mode always has a value (the yt-dlp placeholder is non-empty).
  const includeUploader =
    prefs.prefixUploaderInFilename && (isHeadless || !!vars.uploader);
  const stemTemplate = includeUploader
    ? FILENAME_TEMPLATE_WITH_UPLOADER
    : FILENAME_TEMPLATE_TITLE_ONLY;
  const fullTemplate = prefs.includeIdInFilename
    ? stemTemplate + ID_SUFFIX_TEMPLATE
    : stemTemplate;

  return path.join(dir, `${fillTemplate(fullTemplate, vars)}.${ext}`);
}

function buildYtdlpArgs(
  job: JobRecord,
  prefs: ExtensionPreferences,
  cookieArgs: string[],
): string[] {
  const ytdlp = findExecutable("yt-dlp");
  const ffmpeg = findExecutable("ffmpeg");
  if (!ytdlp)
    throw new Error(
      "yt-dlp is not installed — open Download Manager to install it",
    );
  if (!ffmpeg)
    throw new Error(
      "ffmpeg is not installed — open Download Manager to install it",
    );
  const outputPath = buildOutputPath(
    prefs,
    job.format,
    job.title,
    job.id.slice(0, job.id.lastIndexOf("-")),
    job.uploader,
    job.playlistMode,
  );

  const base = [
    ytdlp,
    "--progress",
    "--newline",
    "--print",
    "after_move:filepath",
    "--ffmpeg-location",
    ffmpeg,
  ];

  if (prefs.forceIpv4) base.push("--force-ipv4");
  base.push(...cookieArgs);
  if (!job.playlistMode) base.push("--no-playlist");
  base.push("-o", outputPath);

  switch (job.format.type) {
    case "best":
      base.push(
        "--format",
        "bestvideo+bestaudio/best",
        "--merge-output-format",
        "mp4",
      );
      break;
    case "headless":
      base.push(
        "--format",
        job.format.selector,
        "--merge-output-format",
        "mp4",
      );
      break;
    case "audio":
      base.push("--format", "bestaudio", "-x", "--audio-format", "m4a");
      break;
    case "specific":
      if (job.format.hasAudio) {
        base.push(
          "--format",
          job.format.format.format_id,
          "--merge-output-format",
          "mp4",
        );
      } else {
        base.push(
          "--format",
          `${job.format.format.format_id}+bestaudio`,
          "--merge-output-format",
          "mp4",
        );
      }
      break;
  }

  base.push(job.url);
  return base;
}

// Strip every character that would break the AppleScript string literal or
// the single-line `osascript -e '...'` shell wrapping:
//   - Backslash, ASCII quotes, curly quotes (would close or escape the AS string)
//   - C0 control chars (\x00-\x1f) and DEL (\x7f)
//   - Unicode line/paragraph separators (U+2028, U+2029), NEL (U+0085) — JS
//     treats them as line terminators in strings and they break a single-line
//     `osascript -e '<one line>'` invocation.
/* eslint-disable no-control-regex */
const NOTIF_TITLE_STRIP_RE =
  /[\\"'\u201c\u201d\x00-\x1f\x7f\u0085\u2028\u2029]/g;
/* eslint-enable no-control-regex */

// The reader gives up on Touch ID after 110 s and always writes a status.
const READER_WAIT_SECONDS = 130;

// If the first attempt fails because the site wants the user signed in, the
// shell reads the site's cookies and tries once more. It runs in the shell, not
// here, because a download outlives Raycast and Quick Download has no view.
function buildSignInRetry(
  job: JobRecord,
  prefs: ExtensionPreferences,
): string[] {
  const sites = cookieSitesFor(job.url);
  const { browser } = cookieBrowser();
  if (!browser || sites.length === 0) return [];
  const log = shq(job.logFile);
  const lines = [
    `if [ $_code -ne 0 ] && grep '^ERROR' ${log} | tail -n 3 | grep -qiE ${shq(SIGN_IN_ERROR_PATTERN)}; then`,
    `  echo ${shq(`[cookies] Reading ${browser} cookies for ${siteLabel(sites)}`)} >> ${log}`,
  ];
  const reader = useReaderFor(browser);
  if (reader) {
    const base = cookieRunPath(`dl-${job.id}`);
    const out = shq(`${base}.txt`);
    const status = shq(`${base}.status.json`);
    const retry = buildYtdlpArgs(job, prefs, ["--cookies", `${base}.txt`]);
    lines.push(
      `  rm -f ${out} ${status}`,
      `  /usr/bin/open -W -n -g -a ${shq(reader)} --args --browser ${shq(browser.toLowerCase())} --sites ${shq(sites.join(","))} --out ${out} --status ${status} >> ${log} 2>&1`,
      // `open -W` can return before the app is done (or never block, if it
      // quits at once); the reader always ends by writing its status.
      `  _waited=0; while [ ! -s ${status} ] && [ $_waited -lt ${READER_WAIT_SECONDS} ]; do sleep 1; _waited=$((_waited+1)); done`,
      `  if grep -qE '"ok" *: *true' ${status} 2>/dev/null; then`,
      `    ${retry.map(shq).join(" ")} >> ${log} 2>&1`,
      `    _code=$?`,
      `  else`,
      `    echo "[cookies] $(cat ${status} 2>/dev/null || echo 'no result')" >> ${log}`,
      `  fi`,
      `  rm -f ${out} ${status}`,
    );
  } else {
    // yt-dlp reads the browser itself and keeps the cookies in memory: no
    // file is written.
    const retry = buildYtdlpArgs(job, prefs, [
      "--cookies-from-browser",
      browser.toLowerCase(),
    ]);
    lines.push(`  ${retry.map(shq).join(" ")} >> ${log} 2>&1`, `  _code=$?`);
  }
  lines.push("fi");
  return lines;
}

function buildShellCommand(
  job: JobRecord,
  prefs: ExtensionPreferences,
): string {
  // Cookies read while loading this video are used from the start. The shell
  // deletes their file once yt-dlp exits, since this process may be gone. If
  // the site still asks for sign-in, the retry reads fresh ones.
  const earlier = rememberedCookies(job.url);
  const cookieFile = earlier ? writeRunCookies(`dl-${job.id}`, earlier) : null;
  let args: string[];
  let retry: string[];
  try {
    args = buildYtdlpArgs(
      job,
      prefs,
      cookieFile ? ["--cookies", cookieFile] : [],
    );
    retry = buildSignInRetry(job, prefs);
  } catch (err) {
    removeRunCookies(cookieFile);
    throw err;
  }
  const quotedArgs = args.map(shq).join(" ");
  const logFile = shq(job.logFile);
  const notifTitle = job.title.replace(NOTIF_TITLE_STRIP_RE, "").slice(0, 100);

  // PATH is supplied via `env: getEnv()` on spawn — no need to re-export here.
  return [
    `${quotedArgs} >> ${logFile} 2>&1`,
    `_code=$?`,
    cookieFile ? `rm -f ${shq(cookieFile)}` : ":",
    ...retry,
    `echo "YTDLP_EXIT:$_code" >> ${logFile}`,
    `if [ $_code -eq 0 ]; then`,
    `  osascript -e 'display notification "${notifTitle}" with title "Download complete"' 2>/dev/null || true`,
    `else`,
    `  osascript -e 'display notification "${notifTitle}" with title "Download failed"' 2>/dev/null || true`,
    `fi`,
  ].join("\n");
}

function spawnDownload(job: JobRecord, prefs: ExtensionPreferences): void {
  try {
    ensureLogDir();
    mkdirSync(path.dirname(job.logFile), { recursive: true });
  } catch (err) {
    throw new Error(
      `Could not create log directory: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const shellCmd = buildShellCommand(job, prefs);
  const proc = spawn("/bin/sh", ["-c", shellCmd], {
    detached: true,
    stdio: "ignore",
    env: getEnv(),
  });
  proc.unref();
  beginPolling(job.id);
}

// ── Log polling ──────────────────────────────────────────────────────────────

function findOutputPath(lines: string[]): string | null {
  for (const l of lines) {
    const t = l.trim();
    if (
      t.startsWith("/") &&
      !t.startsWith("/dev") &&
      !/\.(part|ytdl|tmp)$/.test(t)
    ) {
      return t;
    }
  }
  return null;
}

function pollTick(jobId: string): void {
  const job = getJobById(jobId);
  if (!job || job.completedAt) {
    stopPolling(jobId);
    return;
  }

  const content = readLog(job.logFile);
  const lines = content.split("\n");

  // 1. Completion checks first so a sentinel/output line found alongside merge
  //    output still finalises immediately rather than waiting another tick.
  let exitCode: number | null = null;
  for (const l of lines) {
    const m = l.match(/YTDLP_EXIT:(\d+)/);
    if (m) {
      exitCode = parseInt(m[1]);
      break;
    }
  }

  const outputPath = findOutputPath(lines);

  if (outputPath && existsSync(outputPath)) {
    completeJob(jobId, outputPath);
    probeMediaInfoAsync(jobId, outputPath);
    return;
  }
  if (exitCode !== null) {
    removeJob(jobId);
    return;
  }

  // 2. Merge phase → pin to 99%.
  const inMerge = lines.some(
    (l) =>
      l.includes("[Merger]") ||
      l.includes("[ExtractAudio]") ||
      l.includes("[ffmpeg]"),
  );
  if (inMerge) {
    const prev = getProgress(jobId);
    updateProgress(jobId, {
      percent: 99,
      rawPercent: 100,
      speed: "",
      streamIndex: prev?.streamIndex ?? 0,
    });
    return;
  }

  // 3. Parse progress (scan lines in reverse for latest).
  const prev = getProgress(jobId);
  let currentStreamIndex = prev?.streamIndex ?? 0;
  const lastRawPercent = prev?.rawPercent ?? 0;
  let lastSpeed = prev?.speed ?? "";

  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i];
    const pm = l.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
    if (pm) {
      const rawPercent = parseFloat(pm[1]);
      if (rawPercent < 5 && lastRawPercent > 80) {
        currentStreamIndex = Math.min(
          currentStreamIndex + 1,
          job.expectedStreams - 1,
        );
      }
      const speedMatch = l.match(/at\s+([\d.]+\s*\w+\/s)/);
      if (speedMatch) lastSpeed = speedMatch[1];
      const displayPercent = computeProgress(
        rawPercent,
        job.expectedStreams,
        currentStreamIndex,
      );
      updateProgress(jobId, {
        percent: displayPercent,
        rawPercent,
        speed: lastSpeed,
        streamIndex: currentStreamIndex,
      });
      break;
    }
  }
}

function beginPolling(jobId: string): void {
  if (isPolling(jobId)) return;
  startPolling(jobId, () => pollTick(jobId));
}

// ── Cancel ───────────────────────────────────────────────────────────────────

export function cancelDownload(jobId: string): void {
  const job = getJobById(jobId);
  if (!job) return;
  killProcessByLogFile(job.logFile);
  removeJob(jobId);
}

// ── Media info probing ────────────────────────────────────────────────────────

async function probeMediaInfoAsync(
  jobId: string,
  filePath: string,
): Promise<void> {
  try {
    const ffprobe = findExecutable("ffprobe");
    if (!ffprobe) return;

    const result = await execa(
      ffprobe,
      [
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_streams",
        "-show_format",
        filePath,
      ],
      { env: getEnv(), reject: false },
    );
    if ((result.exitCode ?? 1) !== 0) return;

    interface FfprobeStream {
      codec_type: string;
      codec_name: string;
      width?: number;
      height?: number;
    }
    interface FfprobeFormat {
      bit_rate?: string;
      duration?: string;
    }
    const data: { streams?: FfprobeStream[]; format?: FfprobeFormat } =
      JSON.parse(result.stdout);
    const streams = data.streams ?? [];
    const fmt = data.format ?? {};

    const videoStream = streams.find((s) => s.codec_type === "video");
    const audioStream = streams.find((s) => s.codec_type === "audio");
    const height = videoStream?.height;
    const width = videoStream?.width;

    const resolution = height ? getResolutionLabel(height) : "Audio Only";

    updateJobMediaInfo(jobId, {
      resolution,
      width,
      height,
      videoCodec: videoStream?.codec_name,
      audioCodec: audioStream?.codec_name,
      bitrateMbps: fmt.bit_rate
        ? Math.round(parseInt(fmt.bit_rate) / 1000) / 1000
        : undefined,
      durationSecs: fmt.duration
        ? Math.round(parseFloat(fmt.duration))
        : undefined,
    });
  } catch {
    // non-fatal
  }
}

// ── Resume downloads ──────────────────────────────────────────────────────────

export async function resumeDownloads(): Promise<void> {
  let current = getJobs();

  // Prune completed jobs whose output file no longer exists
  current = current.filter(
    (j) => !(j.completedAt && j.filePath && !existsSync(j.filePath)),
  );

  // Deduplicate completed jobs with same output path — keep most recent
  const seenPaths = new Map<string, JobRecord>();
  for (const job of current) {
    if (!job.filePath || !job.completedAt) continue;
    const ex = seenPaths.get(job.filePath);
    if (!ex || job.completedAt > (ex.completedAt ?? 0))
      seenPaths.set(job.filePath, job);
  }
  current = current.filter((j) => {
    if (!j.filePath || !j.completedAt) return true;
    return seenPaths.get(j.filePath) === j;
  });

  const updated: JobRecord[] = [];

  for (const job of current) {
    if (job.completedAt) {
      updated.push(job);
      continue;
    }

    if (!existsSync(job.logFile)) continue; // ghost — discard

    const content = readLog(job.logFile);
    const lines = content.split("\n");

    const hasSentinel = lines.some((l) => /YTDLP_EXIT:\d+/.test(l));
    const outputLine = findOutputPath(lines);
    const outputExists = outputLine && existsSync(outputLine);

    if (hasSentinel || outputExists) {
      const filePath = outputExists ? outputLine : job.filePath;
      if (filePath) {
        updated.push({ ...job, filePath, completedAt: Date.now() });
        probeMediaInfoAsync(job.id, filePath);
      }
    } else if (isProcessRunning(job.logFile)) {
      // Re-seed rawPercent and streamIndex from log so progress is correct after resume
      let streamIndex = 0;
      let lastTransPct = 0;
      let rawPercent = 0;
      for (const l of lines) {
        const m = l.match(/\[download\]\s+(\d+(?:\.\d+)?)%/);
        if (m) {
          const pct = parseFloat(m[1]);
          if (pct < 5 && lastTransPct > 80) {
            streamIndex = Math.min(streamIndex + 1, job.expectedStreams - 1);
          }
          lastTransPct = pct;
          rawPercent = pct;
        }
      }
      updateProgress(job.id, {
        percent: computeProgress(rawPercent, job.expectedStreams, streamIndex),
        rawPercent,
        speed: "",
        streamIndex,
      });
      updated.push(job);
      beginPolling(job.id);
    } else {
      const prefs = getPreferenceValues<ExtensionPreferences>();
      try {
        spawnDownload(job, prefs);
        updated.push(job);
      } catch {
        // Spawn failed (e.g. missing executable) — drop job to avoid perpetual retry
      }
    }
  }

  setJobs(updated);
}

// ── Create / start a download ─────────────────────────────────────────────────

function createJob(
  url: string,
  videoId: string,
  title: string,
  thumbnail: string,
  format: JobRecord["format"],
  uploader?: string,
  playlistMode?: boolean,
): JobRecord {
  const id = `${videoId}-${Date.now()}`;
  return {
    id,
    url,
    format,
    logFile: path.join(getLogDir(), `${id}.log`),
    title,
    uploader,
    thumbnail,
    formatLabel: getFormatLabel(format),
    expectedStreams: getExpectedStreams(format),
    playlistMode,
  };
}

export function startDownload(
  url: string,
  videoId: string,
  title: string,
  thumbnail: string,
  format: JobRecord["format"],
  prefs: ExtensionPreferences,
  uploader?: string,
  playlistMode?: boolean,
): JobRecord {
  const existing = getJobs().find(
    (j) =>
      j.url === url &&
      j.playlistMode === playlistMode &&
      (!j.completedAt || (j.filePath != null && existsSync(j.filePath))),
  );
  if (existing) return existing;
  const job = createJob(
    url,
    videoId,
    title,
    thumbnail,
    format,
    uploader,
    playlistMode,
  );
  addJob(job);
  try {
    spawnDownload(job, prefs);
  } catch (err) {
    removeJob(job.id);
    throw err;
  }
  return job;
}
