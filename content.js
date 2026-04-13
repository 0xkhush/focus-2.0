// Content script for YouTube Content Filter
// Scrapes channel name, title, and description from YouTube pages
// and sends them to the background script for ML classification

let currentVideoId = null;
let currentChannelId = null;
let checkTimeout = null;
let isChecking = false;

// ─── EXTENSION CONTEXT GUARD ────────────────────────────────────────────────
// Prevents "Extension context invalidated" errors after extension reload

function isExtensionValid() {
  try {
    return !!(chrome.runtime && chrome.runtime.id);
  } catch (e) {
    return false;
  }
}

function safeSendMessage(message, callback) {
  if (!isExtensionValid()) {
    console.log("[YT Filter] Extension context invalidated — stopping.");
    cleanup();
    return;
  }
  try {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        console.warn("[YT Filter] Message error:", chrome.runtime.lastError.message);
        if (callback) callback(null);
        return;
      }
      if (callback) callback(response);
    });
  } catch (e) {
    console.log("[YT Filter] Extension disconnected.");
    cleanup();
  }
}

function cleanup() {
  // Stop all timers and observers when extension context dies
  if (checkTimeout) clearTimeout(checkTimeout);
  if (typeof feedScanTimer !== "undefined" && feedScanTimer) clearInterval(feedScanTimer);
  try { urlObserver.disconnect(); } catch (e) {}
}

// ─── URL HELPERS ─────────────────────────────────────────────────────────────

function isYouTubeShort(url) {
  return url.includes("/shorts/");
}

function getVideoIdFromUrl(url) {
  try {
    const shortsMatch = url.match(/\/shorts\/([a-zA-Z0-9_-]+)/);
    if (shortsMatch) return shortsMatch[1];

    const urlParams = new URLSearchParams(new URL(url).search);
    return urlParams.get("v");
  } catch (e) {
    return null;
  }
}

// ─── SCRAPE VIDEO METADATA FROM PAGE ─────────────────────────────────────────

function getChannelIdFromPage() {
  // Method 1: ytInitialData
  try {
    if (window.ytInitialData) {
      const paths = [
        window.ytInitialData?.contents?.twoColumnWatchNextResults?.results?.results?.contents?.[1]?.videoSecondaryInfoRenderer?.owner?.videoOwnerRenderer,
        window.ytInitialData?.contents?.twoColumnWatchNextResults?.results?.results?.contents?.[0]?.videoPrimaryInfoRenderer?.owner?.videoOwnerRenderer,
      ];
      for (const renderer of paths) {
        if (renderer?.navigationEndpoint?.browseEndpoint?.browseId) {
          return renderer.navigationEndpoint.browseEndpoint.browseId;
        }
      }
    }
  } catch (e) {}

  // Method 2: DOM selectors
  const selectors = [
    "ytd-video-owner-renderer a.yt-simple-endpoint",
    "ytd-channel-name a",
    "#owner a",
    "#channel-name a",
    'a[href*="/channel/"]',
    'a[href*="/@"]'
  ];

  for (const selector of selectors) {
    const element = document.querySelector(selector);
    if (element && element.href) {
      const channelMatch = element.href.match(/\/channel\/(UC[a-zA-Z0-9_-]+)/);
      if (channelMatch) return channelMatch[1];

      const usernameMatch = element.href.match(/\/@([^\/\?]+)/);
      if (usernameMatch) return `@${usernameMatch[1]}`;
    }
  }

  // Method 3: Meta tags
  const metaTag = document.querySelector('link[itemprop="url"]');
  if (metaTag && metaTag.href) {
    const match = metaTag.href.match(/\/(channel|c|user)\/([^\/\?]+)/);
    if (match) return match[2];
  }

  // Method 4: Player data
  try {
    const ytPlayer = document.getElementById("movie_player");
    if (ytPlayer && ytPlayer.getVideoData) {
      const videoData = ytPlayer.getVideoData();
      if (videoData && videoData.author) {
        return `@${videoData.author.replace(/\s+/g, '')}`;
      }
    }
  } catch (e) {}

  return null;
}

// Get the channel display name from the page
function getChannelNameFromPage() {
  // Method 1: Channel name link text
  const selectors = [
    "ytd-video-owner-renderer #channel-name a",
    "ytd-channel-name a",
    "#channel-name a",
    "#owner #channel-name .yt-formatted-string",
    "ytd-video-owner-renderer .ytd-channel-name a",
  ];

  for (const selector of selectors) {
    const el = document.querySelector(selector);
    if (el && el.textContent.trim()) {
      return el.textContent.trim();
    }
  }

  // Method 2: Player API
  try {
    const ytPlayer = document.getElementById("movie_player");
    if (ytPlayer && ytPlayer.getVideoData) {
      const videoData = ytPlayer.getVideoData();
      if (videoData && videoData.author) {
        return videoData.author;
      }
    }
  } catch (e) {}

  // Method 3: Meta tag
  const metaAuthor = document.querySelector('span[itemprop="author"] link[itemprop="name"]');
  if (metaAuthor) return metaAuthor.getAttribute("content");

  return "";
}

// Get the video title from the page
function getVideoTitleFromPage() {
  // Method 1: h1 title
  const h1 = document.querySelector("h1.ytd-watch-metadata yt-formatted-string");
  if (h1 && h1.textContent.trim()) return h1.textContent.trim();

  // Method 2: ytd-watch-metadata title
  const meta = document.querySelector("h1.ytd-watch-metadata");
  if (meta && meta.textContent.trim()) return meta.textContent.trim();

  // Method 3: og:title meta tag
  const ogTitle = document.querySelector('meta[property="og:title"]');
  if (ogTitle) return ogTitle.getAttribute("content") || "";

  // Method 4: document title
  const docTitle = document.title.replace(" - YouTube", "").trim();
  if (docTitle) return docTitle;

  // Method 5: Player API
  try {
    const ytPlayer = document.getElementById("movie_player");
    if (ytPlayer && ytPlayer.getVideoData) {
      const videoData = ytPlayer.getVideoData();
      if (videoData && videoData.title) return videoData.title;
    }
  } catch (e) {}

  return "";
}

// Get the video description from the page
function getVideoDescriptionFromPage() {
  // Method 1: Expanded description
  const descSelectors = [
    "ytd-text-inline-expander #plain-snippet-text",
    "ytd-text-inline-expander .snippet-text",
    "#description-inline-expander yt-attributed-string span",
    "#description-inline-expander",
    "ytd-text-inline-expander",
    "#description yt-formatted-string",
    "#description .content",
    'meta[property="og:description"]',
  ];

  for (const selector of descSelectors) {
    if (selector.startsWith("meta")) {
      const meta = document.querySelector(selector);
      if (meta) return meta.getAttribute("content") || "";
    }
    const el = document.querySelector(selector);
    if (el && el.textContent.trim().length > 10) {
      return el.textContent.trim();
    }
  }

  // Method 2: og:description
  const ogDesc = document.querySelector('meta[property="og:description"]');
  if (ogDesc) return ogDesc.getAttribute("content") || "";

  return "";
}

// Wait for metadata to be available on the page
async function waitForMetadata(maxAttempts = 15, delay = 300) {
  for (let i = 0; i < maxAttempts; i++) {
    const channelId = getChannelIdFromPage();
    const title = getVideoTitleFromPage();
    if (channelId && title) {
      return { channelId, title };
    }
    await new Promise(resolve => setTimeout(resolve, delay));
  }
  return {
    channelId: getChannelIdFromPage(),
    title: getVideoTitleFromPage(),
  };
}

// ─── BLOCK / UNBLOCK UI ─────────────────────────────────────────────────────

function blockVideo(reason, title, category, channelTitle) {
  const isShort = isYouTubeShort(window.location.href);

  const player = isShort
    ? document.querySelector("ytd-shorts-player-manager") ||
      document.querySelector("#shorts-player") ||
      document.querySelector("ytd-reel-video-renderer[is-active]") ||
      document.querySelector("#movie_player") ||
      document.querySelector(".html5-video-player")
    : document.querySelector("#movie_player") ||
      document.querySelector(".html5-video-player");

  const shortsContainer = isShort
    ? document.querySelector("ytd-shorts") ||
      document.querySelector("#shorts-container") ||
      document.querySelector("ytd-reel-video-renderer[is-active]")
    : null;

  const targetElement = player || shortsContainer || document.querySelector("#content");

  if (targetElement) {
    // Pause all videos
    const videos = document.querySelectorAll("video");
    videos.forEach(video => {
      video.pause();
      video.currentTime = 0;
      video.muted = true;
    });

    let overlay = document.getElementById("content-filter-overlay");
    if (!overlay) {
      overlay = document.createElement("div");
      overlay.id = "content-filter-overlay";
      overlay.style.cssText = `
        position: ${isShort ? 'fixed' : 'absolute'};
        top: 0;
        left: 0;
        width: 100%;
        height: 100%;
        background: linear-gradient(145deg, rgba(15, 15, 35, 0.98), rgba(20, 20, 50, 0.98));
        display: flex;
        flex-direction: column;
        justify-content: center;
        align-items: center;
        z-index: 99999;
        color: white;
        font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
        text-align: center;
        padding: 20px;
        box-sizing: border-box;
      `;

      const infoMessage = isShort ? `
        <div style="margin-top: 24px; padding: 16px; background: rgba(239, 68, 68, 0.1); border-radius: 10px; border: 1px solid rgba(239, 68, 68, 0.3);">
          <p style="font-size: 13px; color: #ef4444; margin: 0;">All YouTube Shorts are blocked to help you stay focused</p>
        </div>
      ` : `
        <div style="margin-top: 24px; padding: 16px; background: rgba(74, 222, 128, 0.1); border-radius: 10px; border: 1px solid rgba(74, 222, 128, 0.2);">
          <p style="font-size: 13px; color: #4ade80; margin: 0;">Allowed: Education, Music, Study, News, Science & Tech</p>
        </div>
      `;

      overlay.innerHTML = `
        <div style="max-width: 500px;">
          <div style="width: 80px; height: 80px; background: linear-gradient(135deg, #ef4444, #dc2626); border-radius: 50%; display: flex; align-items: center; justify-content: center; margin: 0 auto 24px; font-size: 40px;">${isShort ? '!' : 'X'}</div>
          <h1 style="font-size: 28px; margin-bottom: 12px; font-weight: 700;">${isShort ? 'Shorts Blocked' : 'Video Blocked'}</h1>
          <p style="font-size: 16px; margin-bottom: 20px; opacity: 0.8;">${isShort ? 'YouTube Shorts are not allowed.' : 'This content has been identified as non-constructive.'}</p>
          <div style="margin: 20px 0; padding: 20px; background: rgba(255,255,255,0.08); border-radius: 12px; border: 1px solid rgba(255,255,255,0.1);">
            <p style="margin: 8px 0; font-size: 14px; text-align: left;"><span style="opacity: 0.6;">Channel:</span> <strong>${channelTitle || "Unknown"}</strong></p>
            <p style="margin: 8px 0; font-size: 14px; text-align: left;"><span style="opacity: 0.6;">Category:</span> <strong>${category || "Unknown"}</strong></p>
            <p style="margin: 8px 0; font-size: 14px; text-align: left;"><span style="opacity: 0.6;">Reason:</span> <strong>${reason}</strong></p>
          </div>
          ${infoMessage}
          <p style="font-size: 12px; margin-top: 16px; opacity: 0.5;">You can change this in the extension settings</p>
        </div>
      `;

      if (isShort) {
        document.body.appendChild(overlay);
      } else {
        targetElement.appendChild(overlay);
      }
    }

    overlay.style.display = "flex";
  }
}

function unblockVideo() {
  const overlay = document.getElementById("content-filter-overlay");
  if (overlay) {
    overlay.remove();
  }
}

// ─── MAIN CHECK FUNCTION ────────────────────────────────────────────────────

async function checkCurrentVideo() {
  if (isChecking) return;

  const currentUrl = window.location.href;
  const videoId = getVideoIdFromUrl(currentUrl);

  if (!videoId) {
    unblockVideo();
    return;
  }

  if (videoId === currentVideoId) {
    return;
  }

  isChecking = true;
  currentVideoId = videoId;

  console.log(`[YT Filter] Checking video: ${videoId}`);

  try {
    // Check if filter is enabled
    const settings = await new Promise(resolve => {
      if (!isExtensionValid()) { resolve({}); return; }
      chrome.storage.local.get(["filterEnabled"], resolve);
    });

    if (settings.filterEnabled === false) {
      console.log("[YT Filter] Filter is disabled");
      unblockVideo();
      isChecking = false;
      return;
    }

    // Block all YouTube Shorts
    if (isYouTubeShort(currentUrl)) {
      console.log("[YT Filter] YouTube Short detected - BLOCKING");
      blockVideo("YouTube Shorts are blocked", "Short Video", "Shorts", "YouTube Shorts");
      try {
        chrome.storage.local.get(["blockedCount"], function (data) {
          chrome.storage.local.set({ blockedCount: (data.blockedCount || 0) + 1 });
        });
      } catch (e) {}
      isChecking = false;
      return;
    }

    // Wait for page metadata to load
    console.log("[YT Filter] Waiting for video metadata...");
    const metadata = await waitForMetadata(15, 300);

    // Guard: check extension is still valid after async wait
    if (!isExtensionValid()) { isChecking = false; return; }

    const channelId = metadata.channelId;
    const channelName = getChannelNameFromPage();
    const title = metadata.title || getVideoTitleFromPage();
    const description = getVideoDescriptionFromPage();

    currentChannelId = channelId;

    console.log(`[YT Filter] Scraped — Channel: "${channelName}", Title: "${title?.substring(0, 60)}...", Desc length: ${description?.length || 0}`);

    // Send to background script for ML classification
    safeSendMessage(
      {
        action: "checkVideo",
        channelId: channelId,
        channelName: channelName,
        title: title,
        description: description,
      },
      (response) => {
        isChecking = false;

        if (!response) {
          console.log("[YT Filter] No response from background");
          unblockVideo();
          return;
        }

        if (response.fromCache) {
          console.log(`[YT Filter] CACHE HIT - "${response.channelTitle}" is ${response.allowed ? "ALLOWED" : "BLOCKED"}`);
        } else if (response.error) {
          console.log(`[YT Filter] Error: ${response.error}`);
        } else {
          console.log(`[YT Filter] ML PREDICTION - "${response.channelTitle}" is ${response.allowed ? "ALLOWED" : "BLOCKED"} | ${response.reason}`);
        }

        if (response.allowed === false) {
          const cacheIndicator = response.fromCache ? " (Learned)" : "";
          blockVideo(
            response.reason + cacheIndicator,
            response.title,
            response.category,
            response.channelTitle
          );
          try {
            chrome.storage.local.get(["blockedCount"], function (data) {
              chrome.storage.local.set({ blockedCount: (data.blockedCount || 0) + 1 });
            });
          } catch (e) {}
        } else {
          unblockVideo();
          if (!response.error) {
            try {
              chrome.storage.local.get(["allowedCount"], function (data) {
                chrome.storage.local.set({ allowedCount: (data.allowedCount || 0) + 1 });
              });
            } catch (e) {}
          }
        }
      }
    );
  } catch (error) {
    if (error.message && error.message.includes("Extension context invalidated")) {
      console.log("[YT Filter] Extension reloaded — old script stopping.");
      cleanup();
    } else {
      console.error("[YT Filter] Error in checkCurrentVideo:", error);
    }
    isChecking = false;
    unblockVideo();
  }
}

// ─── URL CHANGE OBSERVER ────────────────────────────────────────────────────

let lastUrl = location.href;
const urlObserver = new MutationObserver(() => {
  const url = location.href;
  if (url !== lastUrl) {
    lastUrl = url;
    currentVideoId = null;
    currentChannelId = null;
    isChecking = false;
    unblockVideo();

    if (checkTimeout) clearTimeout(checkTimeout);
    checkTimeout = setTimeout(checkCurrentVideo, 800);
  }
});

urlObserver.observe(document, { subtree: true, childList: true });

// Initial check
setTimeout(checkCurrentVideo, 1000);

// YouTube SPA navigation
document.addEventListener("yt-navigate-finish", () => {
  console.log("[YT Filter] YouTube navigation finished");
  currentVideoId = null;
  currentChannelId = null;
  isChecking = false;
  unblockVideo();

  if (checkTimeout) clearTimeout(checkTimeout);
  checkTimeout = setTimeout(checkCurrentVideo, 500);
});

// Keep video paused if blocked
setInterval(() => {
  const overlay = document.getElementById("content-filter-overlay");
  if (overlay && overlay.style.display !== "none") {
    const video = document.querySelector("video");
    if (video && !video.paused) {
      video.pause();
      video.currentTime = 0;
    }
  }
}, 500);

// Re-check when channel cache changes
chrome.storage.onChanged.addListener((changes, namespace) => {
  if (!isExtensionValid()) return;
  if (namespace === "local" && changes.channelCache) {
    console.log("[YT Filter] Channel cache updated, rechecking...");
    currentVideoId = null;
    setTimeout(checkCurrentVideo, 300);
  }
});

// ─── HIDE SHORTS FROM FEED ──────────────────────────────────────────────────

function hideShortsFromFeed() {
  const style = document.createElement("style");
  style.id = "yt-filter-hide-shorts";
  style.textContent = `
    ytd-rich-shelf-renderer[is-shorts],
    ytd-reel-shelf-renderer,
    ytd-shorts-shelf-renderer { display: none !important; }
    ytd-video-renderer[is-shorts],
    ytd-grid-video-renderer[is-shorts] { display: none !important; }
    ytd-mini-guide-entry-renderer[aria-label="Shorts"],
    ytd-guide-entry-renderer:has(a[title="Shorts"]) { display: none !important; }
    ytd-compact-video-renderer:has(a[href*="/shorts/"]) { display: none !important; }
    ytd-rich-item-renderer:has(a[href*="/shorts/"]) { display: none !important; }
    ytd-rich-grid-row:has(ytd-rich-item-renderer[is-shorts]) { display: none !important; }
    a[href*="/shorts/"] { display: none !important; }
    #title-container:has(a[href*="/shorts/"]) { display: none !important; }
  `;

  if (!document.getElementById("yt-filter-hide-shorts")) {
    document.head.appendChild(style);
  }
}

function disableHoverToPlay() {
  const style = document.createElement("style");
  style.id = "yt-filter-disable-hover";
  style.textContent = `
    #mouseover-overlay,
    ytd-video-preview,
    #inline-preview-player {
      display: none !important;
      visibility: hidden !important;
      opacity: 0 !important;
      pointer-events: none !important;
    }
  `;

  if (!document.getElementById("yt-filter-disable-hover")) {
    document.head.appendChild(style);
  }
}

async function applyShortsHiding() {
  const settings = await new Promise(resolve => {
    chrome.storage.local.get(["filterEnabled"], resolve);
  });

  if (settings.filterEnabled !== false) {
    hideShortsFromFeed();
  } else {
    const style = document.getElementById("yt-filter-hide-shorts");
    if (style) style.remove();
  }
}

applyShortsHiding();
disableHoverToPlay();

chrome.storage.onChanged.addListener((changes, namespace) => {
  if (namespace === "local" && changes.filterEnabled) {
    applyShortsHiding();
  }
});

// ─── FEED PRE-SCANNER ───────────────────────────────────────────────────────
// Scan thumbnails in the feed and pre-classify them BEFORE user clicks.
// Results are cached so clicking a video gives instant classification.

const feedScanCache = new Set(); // Track already-scanned video IDs
let feedScanTimer = null;
let isFeedScanning = false;

function extractFeedVideos() {
  const videos = [];
  const renderers = document.querySelectorAll(
    "ytd-rich-item-renderer, ytd-video-renderer, ytd-compact-video-renderer, ytd-grid-video-renderer"
  );

  for (const renderer of renderers) {
    try {
      const link = renderer.querySelector("a#video-title-link, a#video-title, h3 a, a.ytd-thumbnail");
      if (!link || !link.href) continue;

      const match = link.href.match(/[?&]v=([a-zA-Z0-9_-]{11})/);
      if (!match) continue;

      const videoId = match[1];
      if (feedScanCache.has(videoId)) continue;

      const titleEl = renderer.querySelector("#video-title, yt-formatted-string#video-title, h3 a#video-title");
      const title = titleEl ? titleEl.textContent.trim() : "";

      const channelEl = renderer.querySelector(
        "ytd-channel-name #text a, ytd-channel-name #text, " +
        "yt-formatted-string.ytd-channel-name a, #channel-name #text, .ytd-channel-name a"
      );
      const channel = channelEl ? channelEl.textContent.trim() : "";

      if (title && title.length > 3) {
        videos.push({ videoId, title, channel, element: renderer });
      }
    } catch (e) {}
  }
  return videos;
}

async function scanFeedVideos() {
  if (isFeedScanning || !isExtensionValid()) return;
  isFeedScanning = true;

  try {
    const settings = await new Promise(resolve => {
      if (!isExtensionValid()) { resolve({}); return; }
      chrome.storage.local.get(["filterEnabled"], resolve);
    });
    if (settings.filterEnabled === false) { isFeedScanning = false; return; }

    const videos = extractFeedVideos();
    if (videos.length === 0) { isFeedScanning = false; return; }

    console.log(`[YT Filter] Feed scan: ${videos.length} new videos to classify`);

    safeSendMessage(
      {
        action: "batchClassify",
        videos: videos.map(v => ({ videoId: v.videoId, title: v.title, channel: v.channel })),
      },
      (response) => {
        isFeedScanning = false;
        if (!response || !response.results) return;

        let blocked = 0, allowed = 0;
        for (let i = 0; i < videos.length; i++) {
          const vid = videos[i];
          const result = response.results[i];
          if (!result) continue;

          feedScanCache.add(vid.videoId);

          if (result.constructive) {
            allowed++;
            vid.element.style.opacity = "";
            vid.element.style.border = "";
            vid.element.removeAttribute("data-yt-filter");
          } else {
            blocked++;
            vid.element.style.opacity = "0.3";
            vid.element.style.border = "2px solid rgba(239, 68, 68, 0.5)";
            vid.element.style.borderRadius = "12px";
            vid.element.style.transition = "opacity 0.3s ease";
            vid.element.setAttribute("data-yt-filter", "blocked");
          }
        }
        if (blocked > 0 || allowed > 0) {
          console.log(`[YT Filter] Feed pre-scan: ✅ ${allowed} allowed, ❌ ${blocked} blocked`);
        }
      }
    );
  } catch (e) { isFeedScanning = false; }
}

function startFeedScanner() {
  setTimeout(scanFeedVideos, 2000);
  feedScanTimer = setInterval(scanFeedVideos, 8000);
}

function shouldScanFeed() {
  const url = location.href;
  return (
    url === "https://www.youtube.com/" ||
    url.startsWith("https://www.youtube.com/?") ||
    url.includes("/results?") ||
    url.includes("/feed/") ||
    url.includes("/@") ||
    url.includes("/watch?")  // Also scan sidebar recommendations
  );
}

function updateFeedScanner() {
  if (shouldScanFeed()) {
    if (!feedScanTimer) startFeedScanner();
  } else {
    if (feedScanTimer) { clearInterval(feedScanTimer); feedScanTimer = null; }
  }
}

updateFeedScanner();
document.addEventListener("yt-navigate-finish", () => {
  feedScanCache.clear();
  updateFeedScanner();
});

console.log("[YT Filter] Content script loaded (ML-powered v3.0 — Feed Pre-Scanner)");
