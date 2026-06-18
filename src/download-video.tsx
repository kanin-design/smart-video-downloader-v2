import {
  Action,
  ActionPanel,
  Color,
  Detail,
  getPreferenceValues,
  Icon,
  showHUD,
  showToast,
  Toast,
  useNavigation,
} from "@raycast/api";
import { useCallback, useEffect, useRef, useState } from "react";
import { getActiveTabUrl } from "./active-url.js";
import { CookieSection } from "./components/CookieSection.js";
import {
  startMetadataFetch,
  startDownload,
  type CancelFetch,
} from "./downloader.js";
import { ensureInitialized } from "./store.js";
import type {
  ExtensionPreferences,
  JobRecord,
  VideoMetadata,
  YtDlpFormat,
} from "./types.js";
import {
  audioActionTitle,
  CODEC_NAMES,
  deduplicateFormats,
  formatActionTitle,
  formatDuration,
  formatFileSize,
  formatUploadDate,
  getAudioCodecColor,
  getCodecColor,
  getFriendlyAudioCodecName,
  getFriendlyCodecName,
  getResolutionColor,
  getResolutionLabel,
  selectBestAudioFormat,
  selectBestFormat,
  truncateTitle,
  urlHasPlaylist,
} from "./utils.js";
import CookieSettings from "./cookie-settings.js";

type VideoState =
  | { type: "init" }
  | { type: "loading"; url: string }
  | { type: "noVideo" }
  | { type: "cookieError" }
  | { type: "error"; message: string }
  | {
      type: "loaded";
      url: string;
      meta: VideoMetadata;
      allFormats: YtDlpFormat[];
      bestFormat: YtDlpFormat | null;
      audioFormat: YtDlpFormat | null;
    };

// ── Playlist ribbon compositing ───────────────────────────────────────────────

// Read intrinsic pixel dimensions straight from the image header bytes so the
// ribbon SVG can match the thumbnail's real aspect ratio (no stretching).
// Supports JPEG, PNG, GIF and WebP — the formats yt-dlp serves for thumbnails.
function readImageSize(buf: Buffer): { w: number; h: number } | null {
  if (buf.length >= 24 && buf[0] === 0x89 && buf[1] === 0x50) {
    return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) }; // PNG
  }
  if (buf.length >= 10 && buf[0] === 0x47 && buf[1] === 0x49) {
    return { w: buf.readUInt16LE(6), h: buf.readUInt16LE(8) }; // GIF
  }
  if (
    buf.length >= 30 &&
    buf.toString("ascii", 0, 4) === "RIFF" &&
    buf.toString("ascii", 8, 12) === "WEBP"
  ) {
    const fmt = buf.toString("ascii", 12, 16);
    if (fmt === "VP8 ") {
      return {
        w: buf.readUInt16LE(26) & 0x3fff,
        h: buf.readUInt16LE(28) & 0x3fff,
      };
    }
    if (fmt === "VP8L") {
      const b = buf.readUInt32LE(21);
      return { w: (b & 0x3fff) + 1, h: ((b >> 14) & 0x3fff) + 1 };
    }
    if (fmt === "VP8X") {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { w, h };
    }
  }
  if (buf.length >= 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let o = 2; // JPEG: walk segments to the start-of-frame marker
    while (o + 9 < buf.length) {
      if (buf[o] !== 0xff) {
        o++;
        continue;
      }
      const marker = buf[o + 1];
      const isSOF =
        (marker >= 0xc0 && marker <= 0xc3) ||
        (marker >= 0xc5 && marker <= 0xc7) ||
        (marker >= 0xc9 && marker <= 0xcb) ||
        (marker >= 0xcd && marker <= 0xcf);
      if (isSOF) {
        return { h: buf.readUInt16BE(o + 5), w: buf.readUInt16BE(o + 7) };
      }
      o += 2 + buf.readUInt16BE(o + 2);
    }
  }
  return null;
}

// Build a self-contained SVG: the thumbnail (inlined as a data URI) with a
// purple corner ribbon scaled to the image's own dimensions. Returns a data
// URI ready for an <img src>.
function buildRibbonThumbnail(imgUri: string, w: number, h: number): string {
  const s = Math.min(w, h);
  const t = Math.round(s * 0.12); // band thickness
  const fs = Math.round(t * 0.55); // font size
  const spacing = Math.max(1, Math.round(fs * 0.18));
  const ear = Math.round(s * 0.36); // leg length from the corner along each edge
  const halfW = Math.round(ear * 1.42); // half band length (clipped by image bounds)
  const cx = w - Math.round(ear / 2);
  const cy = Math.round(ear / 2);

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">` +
    `<defs>` +
    `<clipPath id="c"><rect width="${w}" height="${h}"/></clipPath>` +
    `<linearGradient id="r" gradientUnits="userSpaceOnUse" x1="${cx - halfW}" y1="${cy - halfW}" x2="${cx + halfW}" y2="${cy + halfW}">` +
    `<stop offset="0%" stop-color="#7F77DD"/><stop offset="100%" stop-color="#4840B8"/>` +
    `</linearGradient>` +
    `</defs>` +
    `<image href="${imgUri}" x="0" y="0" width="${w}" height="${h}"/>` +
    `<g clip-path="url(#c)">` +
    `<g transform="translate(${cx},${cy}) rotate(45)">` +
    `<rect x="${-halfW}" y="${-t / 2}" width="${halfW * 2}" height="${t}" fill="url(#r)"/>` +
    `<text x="0" y="0" text-anchor="middle" dominant-baseline="middle" fill="white" ` +
    `font-size="${fs}" font-weight="700" font-family="-apple-system,BlinkMacSystemFont,sans-serif" ` +
    `letter-spacing="${spacing}">PLAYLIST</text>` +
    `</g>` +
    `</g>` +
    `</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
}

export default function DownloadVideo() {
  const prefs = getPreferenceValues<ExtensionPreferences>();
  const { push } = useNavigation();

  const [videoState, setVideoState] = useState<VideoState>({ type: "init" });
  const [url, setUrl] = useState<string | null>(null);
  const [refetchCount, setRefetchCount] = useState(0);
  const fetchRef = useRef<CancelFetch | null>(null);
  const [compositeThumbnail, setCompositeThumbnail] = useState<string | null>(
    null,
  );

  // On mount: get the URL from the frontmost browser tab — once
  useEffect(() => {
    async function start() {
      await ensureInitialized();
      let activeUrl: string | null = null;
      try {
        activeUrl = await getActiveTabUrl();
      } catch {
        setVideoState({
          type: "error",
          message:
            "Allow Raycast to control your browser in System Settings → Privacy → Automation",
        });
        return;
      }
      if (!activeUrl) {
        setVideoState({ type: "noVideo" });
        return;
      }
      setUrl(activeUrl);
    }
    start();
  }, []);

  // Fetch metadata whenever we have a URL (or cookies are re-extracted)
  useEffect(() => {
    if (!url) return;

    fetchRef.current?.cancel();
    setVideoState({ type: "loading", url });

    fetchRef.current = startMetadataFetch(
      url,
      prefs,
      (meta) => {
        const allFormats = deduplicateFormats(meta.formats);
        const bestFormat = selectBestFormat(
          allFormats,
          prefs.maxQuality,
          prefs.preferredCodec,
        );
        const audioFormat = selectBestAudioFormat(meta.formats);
        setVideoState({
          type: "loaded",
          url,
          meta,
          allFormats,
          bestFormat,
          audioFormat,
        });
      },
      (msg, isCookie) => {
        setVideoState(
          isCookie ? { type: "cookieError" } : { type: "error", message: msg },
        );
      },
    );

    return () => {
      fetchRef.current?.cancel();
    };
  }, [url, refetchCount]);

  // When a playlist video loads, fetch the thumbnail and bake the ribbon in.
  // Fetching inline avoids the cross-origin block that SVG <image href="url"> hits.
  const loadedThumbnailUrl =
    videoState.type === "loaded" ? videoState.meta.thumbnail : null;
  const loadedUrl = videoState.type === "loaded" ? videoState.url : null;

  useEffect(() => {
    setCompositeThumbnail(null);
    if (!loadedUrl || !loadedThumbnailUrl || !urlHasPlaylist(loadedUrl)) return;

    let cancelled = false;
    (async () => {
      try {
        const res = await fetch(loadedThumbnailUrl);
        const arr = await res.arrayBuffer();
        if (cancelled) return;
        const buf = Buffer.from(arr);
        const size = readImageSize(buf) ?? { w: 320, h: 180 };
        const mime = res.headers.get("content-type") ?? "image/jpeg";
        const imgUri = `data:${mime};base64,${buf.toString("base64")}`;
        setCompositeThumbnail(buildRibbonThumbnail(imgUri, size.w, size.h));
      } catch {
        // fetch failed — falls back to plain thumbnail automatically
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [loadedUrl, loadedThumbnailUrl]);

  const onCookiesExtracted = useCallback(
    () => setRefetchCount((c) => c + 1),
    [],
  );

  function pushCookieSettings() {
    push(<CookieSettings onSuccess={onCookiesExtracted} />);
  }

  async function doDownload(
    format: JobRecord["format"],
    meta: VideoMetadata,
    currentUrl: string,
    playlistMode?: boolean,
  ) {
    try {
      startDownload(
        currentUrl,
        meta.id,
        meta.title,
        meta.thumbnail,
        format,
        prefs,
        meta.uploader,
        playlistMode,
      );
      const label = playlistMode
        ? "Downloading playlist…"
        : `⬇ Downloading "${truncateTitle(meta.title, 40)}"`;
      showHUD(label, { clearRootSearch: true });
    } catch (err) {
      await showToast({
        style: Toast.Style.Failure,
        title: "Could not start download",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ── Markdown ───────────────────────────────────────────────────────────────

  let markdown = "";

  if (videoState.type === "init") {
    markdown = `# Loading…`;
  } else if (videoState.type === "noVideo") {
    markdown = `# No Video Found\n\n*Open a video in your browser, then run this command.*`;
  } else if (videoState.type === "loading") {
    markdown = `# Loading…\n\n*Fetching video metadata…*`;
  } else if (videoState.type === "cookieError") {
    markdown = `# Cookies Required\n\n*Open the Actions menu to set up cookies for this site.*`;
  } else if (videoState.type === "error") {
    markdown = `# Could not load video\n\n*${videoState.message.replace(/\n/g, "  \n")}*`;
  } else if (videoState.type === "loaded") {
    const { meta, url: currentUrl } = videoState;
    const dur = meta.duration ? formatDuration(meta.duration) : null;
    const dateLabel = formatUploadDate(meta.upload_date);
    const subtitleParts: string[] = [];
    if (meta.uploader) subtitleParts.push(`**${meta.uploader}**`);
    if (dateLabel) subtitleParts.push(dateLabel);
    if (dur) subtitleParts.push(dur);
    if (urlHasPlaylist(currentUrl)) subtitleParts.push("Playlist");
    const sections = [`# ${meta.title}`];
    if (subtitleParts.length > 0) sections.push(subtitleParts.join(" · "));
    const thumbSrc = compositeThumbnail ?? meta.thumbnail;
    sections.push(`<img src="${thumbSrc}" height="180" />`);
    markdown = sections.join("\n\n");
  }

  // ── Actions ────────────────────────────────────────────────────────────────

  const cookieSection = (
    <CookieSection
      onCookiesExtracted={onCookiesExtracted}
      pushCookieSettings={pushCookieSettings}
    />
  );

  function buildActions(): React.ReactNode {
    if (videoState.type !== "loaded") {
      return <ActionPanel>{cookieSection}</ActionPanel>;
    }

    const {
      meta,
      allFormats,
      bestFormat,
      audioFormat,
      url: currentUrl,
    } = videoState;

    const formatType: JobRecord["format"] = bestFormat
      ? {
          type: "specific",
          format: bestFormat,
          hasAudio: !!(bestFormat.acodec && bestFormat.acodec !== "none"),
        }
      : { type: "best" };

    const hasPlaylist = urlHasPlaylist(currentUrl);

    return (
      <ActionPanel>
        <Action
          title="Download"
          icon={Icon.Download}
          onAction={() => doDownload(formatType, meta, currentUrl)}
        />
        {hasPlaylist && (
          <Action
            title="Download Full Playlist"
            icon={Icon.List}
            shortcut={{ modifiers: ["cmd", "shift"], key: "p" }}
            onAction={() =>
              doDownload({ type: "best" }, meta, currentUrl, true)
            }
          />
        )}
        {audioFormat && (
          <Action
            title={audioActionTitle(audioFormat)}
            icon={Icon.Music}
            shortcut={{ modifiers: ["cmd", "shift"], key: "a" }}
            onAction={() => doDownload({ type: "audio" }, meta, currentUrl)}
          />
        )}
        {allFormats.length > 0 && (
          <ActionPanel.Section title="Specific Format">
            {allFormats.map((f) => (
              <Action
                key={f.format_id}
                title={formatActionTitle(f)}
                icon={Icon.Download}
                onAction={() => {
                  const hasAudio = !!(f.acodec && f.acodec !== "none");
                  doDownload(
                    { type: "specific", format: f, hasAudio },
                    meta,
                    currentUrl,
                  );
                }}
              />
            ))}
          </ActionPanel.Section>
        )}
        {cookieSection}
      </ActionPanel>
    );
  }

  // ── Metadata sidebar ───────────────────────────────────────────────────────

  function renderLoadedMetadata(s: Extract<VideoState, { type: "loaded" }>) {
    const { meta, bestFormat, audioFormat, allFormats, url: currentUrl } = s;

    const constraintParts: string[] = [];
    if (prefs.maxQuality !== "best")
      constraintParts.push(
        `≤${prefs.maxQuality === "2160" ? "4K" : prefs.maxQuality + "p"}`,
      );
    if (prefs.preferredCodec !== "best")
      constraintParts.push(CODEC_NAMES[prefs.preferredCodec]);
    const selectedLabel =
      constraintParts.length > 0
        ? `Selected Format (${constraintParts.join(", ")})`
        : "Selected Format";

    const estVideoSize = bestFormat?.filesize ?? bestFormat?.filesize_approx;
    const estAudioSize = audioFormat?.filesize ?? audioFormat?.filesize_approx;
    const estSize =
      estVideoSize && estAudioSize
        ? formatFileSize(estVideoSize + estAudioSize)
        : estVideoSize
          ? formatFileSize(estVideoSize)
          : "—";

    let hostname = currentUrl;
    try {
      hostname = new URL(currentUrl).hostname.replace(/^www\./, "");
    } catch {
      /* leave as raw URL */
    }

    const uploadedLabel = formatUploadDate(meta.upload_date);

    const uniqueByHeight = [
      ...new Map(
        allFormats
          .filter((f) => (f.height ?? 0) >= 480)
          .map((f) => [f.height ?? 0, f]),
      ).values(),
    ].slice(0, 6);

    return (
      <Detail.Metadata>
        <Detail.Metadata.TagList title={selectedLabel}>
          {bestFormat ? (
            <>
              <Detail.Metadata.TagList.Item
                text={getResolutionLabel(bestFormat.height ?? 0)}
                color={getResolutionColor(bestFormat.height ?? 0)}
              />
              <Detail.Metadata.TagList.Item
                text={getFriendlyCodecName(bestFormat.vcodec ?? "")}
                color={getCodecColor(bestFormat.vcodec ?? "")}
              />
              {bestFormat.acodec && bestFormat.acodec !== "none" && (
                <Detail.Metadata.TagList.Item
                  text={getFriendlyAudioCodecName(bestFormat.acodec)}
                  color={getAudioCodecColor(bestFormat.acodec)}
                />
              )}
            </>
          ) : (
            <Detail.Metadata.TagList.Item text="Best" color={Color.Blue} />
          )}
        </Detail.Metadata.TagList>
        <Detail.Metadata.Separator />
        <Detail.Metadata.Label title="Download size" text={estSize} />
        {uploadedLabel && (
          <Detail.Metadata.Label title="Uploaded" text={uploadedLabel} />
        )}
        {meta.channel_url && meta.uploader ? (
          <Detail.Metadata.Link
            title="Channel"
            target={meta.channel_url}
            text={meta.uploader}
          />
        ) : meta.uploader ? (
          <Detail.Metadata.Label title="Channel" text={meta.uploader} />
        ) : null}
        <Detail.Metadata.Link
          title="Source"
          target={currentUrl}
          text={hostname}
        />
        <Detail.Metadata.Separator />
        <Detail.Metadata.TagList title="Also Available">
          {uniqueByHeight.map((f) => (
            <Detail.Metadata.TagList.Item
              key={f.format_id}
              text={getResolutionLabel(f.height ?? 0)}
              color={getResolutionColor(f.height ?? 0)}
            />
          ))}
          {audioFormat && (
            <Detail.Metadata.TagList.Item
              text="Audio"
              color={Color.SecondaryText}
            />
          )}
          {urlHasPlaylist(currentUrl) && (
            <Detail.Metadata.TagList.Item
              text="Playlist"
              color={Color.Purple}
            />
          )}
        </Detail.Metadata.TagList>
      </Detail.Metadata>
    );
  }

  return (
    <Detail
      isLoading={videoState.type === "init" || videoState.type === "loading"}
      markdown={markdown}
      actions={buildActions()}
      metadata={
        videoState.type === "loaded"
          ? renderLoadedMetadata(videoState)
          : undefined
      }
    />
  );
}
