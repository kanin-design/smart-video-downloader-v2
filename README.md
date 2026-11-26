# Smart Video Downloader

A Raycast extension that wraps [yt-dlp](https://github.com/yt-dlp/yt-dlp) with a native UI, persistent download state, and full background execution. Downloads survive Raycast — and your terminal — closing.

Supports YouTube, Vimeo, Twitter/X, TikTok, Instagram, and 1000+ other sites.

## Why this one

Most yt-dlp wrappers on Raycast need the separate Raycast Browser Extension installed before they can see what tab you're on, and none of them give you a true one-keystroke download.

- **No Browser Extension required.** Active-tab detection uses a native macOS Automation script (JXA), not the Raycast Browser Extension. One less thing to install, one less permission prompt to manage.
- **Quick Download.** Bind a global hotkey and download whatever video is in your active browser tab instantly — no window opens, no format picker, just a HUD confirmation.
- **Signs in only when a site asks.** Age-restricted, members-only and private videos, and YouTube's bot check, need you signed in. The extension then reads that one site's cookies from your browser for that download, and keeps nothing afterwards.
- **Smart filenames.** Optional channel-name prefixing and ID suffixing keep large download folders sorted and collision-free.

## Screenshots

### Download Manager
Paste a URL, pick a format, and track every download — in progress or completed.

![Download Manager](assets/screenshots/download-manager.png)

### Download Video
Detects the video playing in your active browser tab, previews its metadata, and lets you pick a specific quality or codec before downloading.

![Download Video](assets/screenshots/download-video.png)

## Commands

| Command | Mode | Purpose |
|---|---|---|
| **Download Manager** | view | Primary interface — paste a URL, pick a format, track all downloads |
| **Download Video** | view | Browser integration — detect the active tab's video, preview metadata, download |
| **Quick Download** | no-view | Instant global hotkey — download the active browser tab's video headlessly |

## Sign-in cookies

Downloads start without cookies. If a site asks you to sign in, the extension reads that site's cookies (for example only youtube.com's) from the browser set in **Cookies From** (your default browser unless you change it), and tries once more. The cookies are used for that download and then deleted.

- **Chrome, Brave, Edge and other Chromium browsers:** the extension reads the browser's cookie database itself and decrypts only the site's cookies. Each time, macOS asks for access to "Chrome Safe Storage" (or your browser's name) in the Keychain. Choose **Allow**: **Always Allow** would let any program read that key without asking.
- **Firefox and Safari:** yt-dlp reads the browser. It loads every cookie into its memory, as it has no filter, and the extension keeps only the site's.

macOS only lets apps with Full Disk Access read Chrome's, Brave's, Edge's and Safari's data, so Raycast needs Full Disk Access (System Settings → Privacy & Security → Full Disk Access). That access applies to every Raycast extension.

Set **Cookies From** to Off to never read cookies.

## Requirements

- [yt-dlp](https://github.com/yt-dlp/yt-dlp) and [ffmpeg](https://ffmpeg.org/) (the extension can install both via Homebrew if missing)
- macOS, with Raycast's Automation permission granted on first use (needed to read the active browser tab's URL — no separate extension install required)

## Preferences

- Download folder (default `~/Downloads`)
- Preferred video codec (AV1 / VP9 / HEVC / H.264 / Best)
- Max quality (up to 4K)
- Group downloads by channel name
- Append video ID to filenames
- Force IPv4 (helps on networks with broken IPv6)
