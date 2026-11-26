// @ts-check
// Reads one Chromium browser's cookies for a few sites and writes them as a
// Netscape cookies file for yt-dlp. Only the sites' rows are queried and
// decrypted; nothing else leaves the browser's database.
//
// It runs under Raycast's Node as a child of Raycast, so it reads the browser's
// folder with Raycast's Full Disk Access. The extension runs it when a site
// asks the user to sign in while a video loads; a download's shell runs it the
// same way when a site asks during the download.
//
// Usage: node read-cookies.cjs --browser chrome --sites youtube.com,x.com --out cookies.txt
// Prints one JSON line: {"ok":true,"kind":"ok","message":"","count":12,"failed":0}
"use strict";

const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Under the extension's own 2-minute limit, so a prompt left open still ends
// with a status.
const KEYCHAIN_TIMEOUT_MS = 110 * 1000;

/** @typedef {{ folder: string, keychainName: string, hasProfiles: boolean }} Browser */

/** @type {Record<string, Browser>} */
const BROWSERS = {
  chrome: { folder: "Google/Chrome", keychainName: "Chrome", hasProfiles: true },
  brave: { folder: "BraveSoftware/Brave-Browser", keychainName: "Brave", hasProfiles: true },
  chromium: { folder: "Chromium", keychainName: "Chromium", hasProfiles: true },
  edge: { folder: "Microsoft Edge", keychainName: "Microsoft Edge", hasProfiles: true },
  opera: { folder: "com.operasoftware.Opera", keychainName: "Opera", hasProfiles: false },
  vivaldi: { folder: "Vivaldi", keychainName: "Vivaldi", hasProfiles: true },
  whale: { folder: "Naver/Whale", keychainName: "Whale", hasProfiles: true },
};

class ReadError extends Error {
  /**
   * @param {string} kind
   * @param {string} [message]
   */
  constructor(kind, message = "") {
    super(message);
    this.kind = kind;
  }
}

/** A site is a plain domain such as youtube.com: never "*" or a pattern. */
function isPlainDomain(/** @type {string} */ site) {
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(site);
}

/** @returns {"readable" | "blocked" | "missing"} */
function folderState(/** @type {string} */ dir) {
  try {
    fs.readdirSync(dir);
    return "readable";
  } catch (err) {
    const code = /** @type {NodeJS.ErrnoException} */ (err).code;
    return code === "EPERM" || code === "EACCES" ? "blocked" : "missing";
  }
}

/** Newest "Cookies" database in the browser folder or its profiles, as yt-dlp picks. */
function newestCookieDatabase(/** @type {string} */ root, /** @type {boolean} */ hasProfiles) {
  const folders = [root];
  if (hasProfiles) {
    for (const entry of fs.readdirSync(root)) folders.push(path.join(root, entry));
  }
  /** @type {{ file: string, mtime: number } | null} */
  let best = null;
  for (const folder of folders) {
    for (const file of [path.join(folder, "Network", "Cookies"), path.join(folder, "Cookies")]) {
      try {
        const stat = fs.statSync(file);
        if (stat.isFile() && (!best || stat.mtimeMs > best.mtime)) {
          best = { file, mtime: stat.mtimeMs };
        }
      } catch {
        // not in this folder
      }
    }
  }
  return best?.file ?? null;
}

function escapeLike(/** @type {string} */ s) {
  return s.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * @typedef {{ host: string, name: string, value: string, encrypted: Uint8Array | null,
 *   path: string, expires: number, secure: boolean }} Row
 */

/**
 * Rows for the requested sites only: each site and its subdomains.
 * @returns {{ rows: Row[], metaVersion: number }}
 */
function readRows(/** @type {string} */ database, /** @type {string[]} */ sites) {
  const { DatabaseSync } = require("node:sqlite");
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    let metaVersion = 0;
    try {
      const meta = /** @type {Record<string, unknown> | undefined} */ (
        db.prepare("SELECT value FROM meta WHERE key = 'version'").get()
      );
      metaVersion = Number(meta?.value) || 0;
    } catch {
      // no meta table: an old database, values without the host hash
    }
    const columns = new Set(
      db
        .prepare("PRAGMA table_info(cookies)")
        .all()
        .map((c) => String(/** @type {Record<string, unknown>} */ (c).name)),
    );
    const secure = columns.has("is_secure") ? "is_secure" : "secure";
    // Chrome stores microseconds since 1601; Netscape files use Unix seconds
    // (0 = session). Converted here, as the raw value is too large for a JS number.
    const sql =
      "SELECT host_key, name, value, encrypted_value, path, " +
      "CASE WHEN expires_utc = 0 THEN 0 ELSE MAX(0, expires_utc / 1000000 - 11644473600) END AS expires, " +
      `${secure} AS secure FROM cookies WHERE ` +
      sites.map(() => "(host_key = ? OR host_key = ? OR host_key LIKE ? ESCAPE '\\')").join(" OR ");
    const params = sites.flatMap((s) => [s, `.${s}`, `%.${escapeLike(s)}`]);
    const rows = db
      .prepare(sql)
      .all(...params)
      .map((row) => {
        const r = /** @type {Record<string, unknown>} */ (row);
        return {
          host: String(r.host_key ?? ""),
          name: String(r.name ?? ""),
          value: String(r.value ?? ""),
          encrypted: r.encrypted_value instanceof Uint8Array ? r.encrypted_value : null,
          path: String(r.path ?? ""),
          expires: Number(r.expires ?? 0),
          secure: Number(r.secure ?? 0) !== 0,
        };
      });
    return { rows, metaVersion };
  } finally {
    db.close();
  }
}

/** The browser's "Safe Storage" password, which macOS asks the user to allow. */
function safeStoragePassword(/** @type {string} */ keychainName) {
  const result = spawnSync(
    "/usr/bin/security",
    ["find-generic-password", "-w", "-a", keychainName, "-s", `${keychainName} Safe Storage`],
    { encoding: "utf8", timeout: KEYCHAIN_TIMEOUT_MS },
  );
  if (result.error || result.signal) {
    throw new ReadError("timeout", "The Keychain prompt was not answered.");
  }
  if (result.status === 44) throw new ReadError("keychain-missing");
  if (result.status !== 0) {
    throw new ReadError("keychain-denied", (result.stderr || "").trim().slice(0, 200));
  }
  return result.stdout.replace(/\n$/, "");
}

/** Chrome on macOS: PBKDF2-SHA1(password, "saltysalt", 1003) → AES-128 key. */
function deriveKey(/** @type {string} */ password) {
  return crypto.pbkdf2Sync(password, "saltysalt", 1003, 16, "sha1");
}

const UTF8 = new TextDecoder("utf-8", { fatal: true });

/**
 * "v10" + AES-128-CBC (IV of 16 spaces, PKCS#7). Databases from version 24
 * prefix the plaintext with SHA-256 of the host, which is dropped.
 * @returns {string | null}
 */
function decrypt(
  /** @type {Uint8Array} */ encrypted,
  /** @type {Buffer} */ key,
  /** @type {boolean} */ hashPrefix,
) {
  const buf = Buffer.from(encrypted);
  try {
    if (buf.length <= 3 || buf.subarray(0, 3).toString("latin1") !== "v10") {
      // Anything without the v10 prefix is stored as plaintext.
      return UTF8.decode(buf);
    }
    const decipher = crypto.createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
    let plain = Buffer.concat([decipher.update(buf.subarray(3)), decipher.final()]);
    if (hashPrefix) {
      if (plain.length < 32) return null;
      plain = plain.subarray(32);
    }
    return UTF8.decode(plain);
  } catch {
    return null;
  }
}

/**
 * Reads the sites' cookies from a Chromium browser as Netscape cookies-file
 * text. Throws a ReadError saying why when it can't.
 * @param {{ browser: string, sites: string[], supportRoot?: string,
 *   password?: (keychainName: string) => string }} options
 *   supportRoot and password are for tests.
 * @returns {{ text: string, count: number, failed: number }}
 */
function readSiteCookies({
  browser: browserName,
  sites,
  supportRoot = path.join(os.homedir(), "Library", "Application Support"),
  password = safeStoragePassword,
}) {
  const browser = BROWSERS[browserName];
  if (!browser) throw new ReadError("bad-args", `Unknown browser “${browserName}”.`);
  if (sites.length === 0 || sites.length > 4 || !sites.every(isPlainDomain)) {
    throw new ReadError("bad-args", "--sites takes up to 4 domains, such as youtube.com.");
  }

  // 1. Check access before any prompt.
  const root = path.join(supportRoot, browser.folder);
  const state = folderState(root);
  if (state === "blocked") throw new ReadError("blocked");
  if (state === "missing") throw new ReadError("not-installed");
  const database = newestCookieDatabase(root, browser.hasProfiles);
  if (!database) throw new ReadError("no-database");

  // 2. Copy the database (the browser keeps it open) and read only the sites'
  //    rows. The copy holds encrypted values only and is deleted at once.
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "svd-cookies-"));
  /** @type {{ rows: Row[], metaVersion: number }} */
  let read;
  try {
    const copy = path.join(tempDir, "Cookies");
    fs.copyFileSync(database, copy);
    read = readRows(copy, sites);
  } catch (err) {
    throw new ReadError("error", `Could not read the cookie database: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  const { rows, metaVersion } = read;
  if (rows.length === 0) throw new ReadError("no-cookies");

  // 3. The Keychain key, only if a row is encrypted.
  /** @type {Buffer | null} */
  let key = null;
  if (rows.some((r) => r.value === "" && r.encrypted && r.encrypted.length > 0)) {
    key = deriveKey(password(browser.keychainName));
  }

  // 4. Decrypt and write Netscape lines.
  const lines = ["# Netscape HTTP Cookie File", "# Written by Smart Video Downloader. Do not edit.", ""];
  let written = 0;
  let failed = 0;
  let encryptedCount = 0;
  let encryptedFailed = 0;
  for (const row of rows) {
    /** @type {string | null} */
    let value;
    if (row.value !== "" || !row.encrypted || row.encrypted.length === 0 || !key) {
      value = row.value;
    } else {
      encryptedCount++;
      value = decrypt(row.encrypted, key, metaVersion >= 24);
      if (value === null) encryptedFailed++;
    }
    if (value === null || /[\t\n]/.test(row.name) || /[\t\n]/.test(value)) {
      failed++;
      continue;
    }
    lines.push(
      [
        row.host,
        row.host.startsWith(".") ? "TRUE" : "FALSE",
        row.path || "/",
        row.secure ? "TRUE" : "FALSE",
        String(row.expires),
        row.name,
        value,
      ].join("\t"),
    );
    written++;
  }
  key?.fill(0);

  // A wrong key fails every encrypted cookie; a file of only the plain ones is useless.
  if (written === 0 || (encryptedCount > 0 && encryptedFailed === encryptedCount)) {
    throw new ReadError(
      "decrypt-failed",
      `None of the ${encryptedCount} encrypted cookies could be decrypted.`,
    );
  }
  return { text: `${lines.join("\n")}\n`, count: written, failed };
}

function main() {
  /** @type {Record<string, string>} */
  const opts = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i + 1 < argv.length; i += 2) opts[argv[i].replace(/^--/, "")] = argv[i + 1];
  const sites = (opts.sites ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  /** @param {string} kind @param {string} message @param {number} count @param {number} failed */
  const report = (kind, message = "", count = 0, failed = 0) => {
    process.stdout.write(`${JSON.stringify({ ok: kind === "ok", kind, message, count, failed })}\n`);
    process.exitCode = kind === "ok" ? 0 : 1;
  };

  if (!opts.browser || !opts.out) {
    report("bad-args", "Needs --browser, --sites and --out.");
    return;
  }
  try {
    const result = readSiteCookies({ browser: opts.browser.toLowerCase(), sites });
    fs.writeFileSync(opts.out, result.text, { mode: 0o600 });
    report("ok", "", result.count, result.failed);
  } catch (err) {
    if (err instanceof ReadError) report(err.kind, err.message);
    else report("error", err instanceof Error ? err.message : String(err));
  }
}

module.exports = { readSiteCookies, ReadError };

if (require.main === module) main();
