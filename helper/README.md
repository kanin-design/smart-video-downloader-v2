# Smart Video Downloader Cookies

A small macOS app that reads Chrome's cookies (or another Chromium browser's) for the extension, so neither Raycast nor yt-dlp needs access to your browser.

## Why it exists

On macOS 27, Chrome's, Brave's and Edge's data folders can only be read by apps with **Full Disk Access**. Chrome encrypts its cookies with a key kept in the Keychain ("Chrome Safe Storage"). yt-dlp's `--cookies-from-browser` runs as part of Raycast, so it needs Raycast to have Full Disk Access. It also exports every cookie in the browser.

This app holds both permissions instead, and uses them narrowly:

| | yt-dlp from Raycast | This app |
|---|---|---|
| Full Disk Access | Raycast (every extension) | This app only |
| Chrome's Keychain key | `security`, so anything that runs it with "Always Allow" | This app only, by its signature |
| Asks you each time | Keychain password, unless "Always Allow" | Touch ID (or your password) |
| Cookies decrypted | All (3,000+ on a typical profile) | Only the rows for the one site that asked you to sign in |
| Runs other code | Python and yt-dlp, updated by Homebrew | No: Swift, Apple frameworks only |

## When it runs

Only when a site asks you to sign in. A download (or loading a video's details) first runs without cookies. If yt-dlp reports a sign-in error, the extension starts this app for that site alone (`youtube.com`, or `x.com` and `twitter.com` for X), uses the file for one yt-dlp run, and deletes it. Nothing is kept between downloads.

## What a run does

1. The extension starts it with `open -W -n -g -a "Smart Video Downloader Cookies" --args …`. Starting it with `open` makes macOS treat it as its own app, not as part of Raycast.
2. It checks it can read the browser's folder. If it can't, it reports `blocked` before asking for anything.
3. It asks for Touch ID, naming the browser and the sites.
4. It copies the cookie database and queries only rows whose host is the site or a subdomain of it. It takes up to four plain domains and refuses `*` or patterns, so it can't be used to export a whole profile.
5. It reads the browser's Safe Storage key from the Keychain, only if a row is encrypted. The first time, macOS asks: choose **Always Allow**, which trusts this app alone.
6. It decrypts those rows (PBKDF2-SHA1 + AES-128-CBC, as Chrome does on macOS) and writes an owner-only Netscape cookies file.
7. It writes the result to a status file, which the extension reads. `open -W` doesn't pass on exit codes.

yt-dlp then only ever gets that file, through `--cookies`.

## Install

```bash
helper/build.sh
```

It builds, signs with your Apple Development certificate (so permissions survive rebuilds) and installs to `~/Applications`. Then:

1. System Settings → Privacy & Security → Full Disk Access: add **Smart Video Downloader Cookies** (+, then ⇧⌘G `~/Applications`).
2. Turn Full Disk Access off for **Raycast**.
3. The first time a site asks you to sign in: Touch ID, then the one-time Keychain prompt for "Chrome Safe Storage": **Always Allow**. After that, each read is one Touch ID.

The extension uses this app for Chromium browsers whenever it is installed in `~/Applications` or `/Applications`. Firefox and Safari are still read by yt-dlp, which needs Raycast to have Full Disk Access.

## Testing

Build with `-D TEST_HOOKS` to get `--test-root` (a fake Application Support folder) and `--test-password` (skips Touch ID and the Keychain). The installed app is built without them.
