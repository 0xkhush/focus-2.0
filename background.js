// Background service worker for YouTube Content Filter
// Uses custom ML server instead of YouTube Data API

// ─── CONFIG ──────────────────────────────────────────────────────────────────
// Server URL loaded from storage — configure in extension settings
const DEFAULT_API_URL = "http://161.118.170.116:8080/predict";

async function getApiUrl() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["mlServerUrl"], (result) => {
      resolve(result.mlServerUrl || DEFAULT_API_URL);
    });
  });
}

// ─── CHANNEL CACHE ───────────────────────────────────────────────────────────

async function getChannelCache() {
  return new Promise((resolve) => {
    chrome.storage.local.get(["channelCache"], (result) => {
      resolve(result.channelCache || {});
    });
  });
}

// Clean up duplicate channels from cache (run on startup)
async function cleanupDuplicateChannels() {
  const channelCache = await getChannelCache();
  const channelsByTitle = {};
  const cleanedCache = {};
  let duplicatesRemoved = 0;

  for (const [channelId, data] of Object.entries(channelCache)) {
    if (!data.channelTitle) {
      if (channelId.startsWith("UC") || channelId.startsWith("@")) {
        cleanedCache[channelId] = data;
      }
      continue;
    }

    const normalizedTitle = data.channelTitle.toLowerCase().trim();
    if (!channelsByTitle[normalizedTitle]) {
      channelsByTitle[normalizedTitle] = [];
    }
    channelsByTitle[normalizedTitle].push({ id: channelId, data: data });
  }

  for (const [title, entries] of Object.entries(channelsByTitle)) {
    if (entries.length === 1) {
      cleanedCache[entries[0].id] = entries[0].data;
    } else {
      duplicatesRemoved += entries.length - 1;
      const best = entries.reduce((best, current) => {
        if (current.data.manuallySet && !best.data.manuallySet) return current;
        if (best.data.manuallySet && !current.data.manuallySet) return best;
        if (current.id.startsWith("UC") && !best.id.startsWith("UC")) return current;
        if (best.id.startsWith("UC") && !current.id.startsWith("UC")) return best;
        return (current.data.learnedAt || 0) > (best.data.learnedAt || 0) ? current : best;
      });
      cleanedCache[best.id] = best.data;
    }
  }

  if (duplicatesRemoved > 0) {
    console.log(`[YT Filter BG] Removed ${duplicatesRemoved} duplicate channel entries`);
    await new Promise((resolve) => {
      chrome.storage.local.set({ channelCache: cleanedCache }, resolve);
    });
  }

  return cleanedCache;
}

// Run cleanup on extension startup
cleanupDuplicateChannels();

// ─── MESSAGE LISTENER ────────────────────────────────────────────────────────

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
  if (request.action === "checkVideo") {
    checkVideoContent(request.channelId, request.channelName, request.title, request.description)
      .then((result) => sendResponse(result))
      .catch((error) => sendResponse({ allowed: true, error: error.message }));
    return true;
  }

  if (request.action === "clearChannelCache") {
    chrome.storage.local.set({ channelCache: {} }, () => {
      console.log("Channel cache cleared");
      sendResponse({ success: true });
    });
    return true;
  }

  if (request.action === "getChannelCache") {
    chrome.storage.local.get(["channelCache"], (result) => {
      sendResponse({ cache: result.channelCache || {} });
    });
    return true;
  }

  if (request.action === "updateChannelStatus") {
    updateChannelStatus(request.channelId, request.allowed)
      .then(() => sendResponse({ success: true }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === "deleteChannel") {
    deleteChannelFromCache(request.channelId)
      .then(() => sendResponse({ success: true }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  if (request.action === "cleanupDuplicates") {
    cleanupDuplicateChannels()
      .then((cleanedCache) => sendResponse({ success: true, count: Object.keys(cleanedCache).length }))
      .catch((error) => sendResponse({ success: false, error: error.message }));
    return true;
  }

  // ── BATCH CLASSIFY (Feed Pre-Scanner) ──────────────────────────────────
  if (request.action === "batchClassify") {
    batchClassifyVideos(request.videos)
      .then((results) => sendResponse({ results }))
      .catch((error) => {
        console.error("[YT Filter BG] Batch classify error:", error);
        sendResponse({ results: [] });
      });
    return true;
  }
});

// ─── MAIN CHECK FUNCTION ─────────────────────────────────────────────────────

async function checkVideoContent(channelId, channelName, title, description) {
  try {
    console.log(`[YT Filter BG] ========== Checking video ==========`);
    console.log(`[YT Filter BG] Channel: ${channelName || channelId || "UNKNOWN"}`);
    console.log(`[YT Filter BG] Title: ${title || "NONE"}`);

    // STEP 1: Check cache FIRST
    const channelCache = await getChannelCache();
    const cacheSize = Object.keys(channelCache).length;
    console.log(`[YT Filter BG] Cache size: ${cacheSize} channels`);

    if (channelId && cacheSize > 0) {
      // Try exact match
      if (channelCache[channelId] !== undefined) {
        const cached = channelCache[channelId];
        // Skip auto-learned feed-prescan entries for BLOCKING (they may be inaccurate)
        // Only trust manual or full-video-page learnings for blocking
        if (cached.allowed || cached.source !== "feed-prescan") {
          console.log(`[YT Filter BG] CACHE HIT (exact): ${channelId}`);
          return {
            allowed: cached.allowed,
            reason: cached.allowed ? "Channel whitelisted (learned)" : "Channel blacklisted (learned)",
            title: cached.channelTitle || "Cached decision",
            category: cached.category || "Learned",
            channelTitle: cached.channelTitle,
            channelId: channelId,
            fromCache: true,
          };
        }
      }

      // Try EXACT channel name match only (no fuzzy matching)
      if (channelName) {
        for (const [cachedId, data] of Object.entries(channelCache)) {
          if (data.channelTitle &&
              data.channelTitle.toLowerCase().trim() === channelName.toLowerCase().trim() &&
              (data.allowed || data.source !== "feed-prescan")) {
            console.log(`[YT Filter BG] CACHE HIT (exact name): ${channelName}`);
            return {
              allowed: data.allowed,
              reason: data.allowed ? "Channel whitelisted (learned)" : "Channel blacklisted (learned)",
              title: data.channelTitle,
              category: data.category || "Learned",
              channelTitle: data.channelTitle,
              channelId: cachedId,
              fromCache: true,
            };
          }
        }
      }

      console.log(`[YT Filter BG] CACHE MISS: ${channelId} not found in cache`);
    }

    // STEP 2: Call our ML server
    console.log(`[YT Filter BG] Calling ML server for prediction...`);
    const API_URL = await getApiUrl();

    let response;
    try {
      response = await fetch(API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          channel: channelName || "",
          title: title || "",
          description: description || "",
        }),
      });
    } catch (fetchError) {
      console.error("[YT Filter BG] ML Server unreachable:", fetchError);
      // If server is down, allow the video (fail-open)
      return {
        allowed: true,
        error: "ML server unreachable. Please check your server is running.",
      };
    }

    if (!response.ok) {
      console.error("[YT Filter BG] ML Server error:", response.status);
      return { allowed: true, error: `ML server error: ${response.status}` };
    }

    const data = await response.json();
    console.log(`[YT Filter BG] ML prediction:`, data);

    const isConstructive = data.constructive === true;
    const confidence = data.confidence || 0;
    const category = isConstructive ? "Constructive" : "Non-constructive";

    // STEP 3: Save to cache
    const cacheKey = channelId || channelName || "unknown";
    if (cacheKey !== "unknown") {
      console.log(`[YT Filter BG] Saving to cache: ${channelName} = ${isConstructive ? "ALLOWED" : "BLOCKED"} (${(confidence * 100).toFixed(1)}%)`);
      await learnChannel(cacheKey, isConstructive, category, channelName || channelId);
    }

    return {
      allowed: isConstructive,
      reason: isConstructive
        ? `Constructive content (${(confidence * 100).toFixed(0)}% confidence)`
        : `Non-constructive content (${(confidence * 100).toFixed(0)}% confidence)`,
      title: title || "Unknown",
      category: category,
      channelId: cacheKey,
      channelTitle: channelName || channelId,
      fromCache: false,
    };
  } catch (error) {
    console.error("[YT Filter BG] Error checking video:", error);
    return { allowed: true, error: error.message };
  }
}

// ─── CACHE MANAGEMENT ────────────────────────────────────────────────────────

async function learnChannel(channelId, allowed, category, channelTitle) {
  if (!channelId) return;

  const channelCache = await getChannelCache();

  // Don't override manually set channels
  if (channelCache[channelId]?.manuallySet) {
    console.log(`[YT Filter BG] Channel ${channelId} was manually set, not overriding`);
    return;
  }

  channelCache[channelId] = {
    allowed: allowed,
    category: category,
    channelTitle: channelTitle,
    learnedAt: Date.now(),
    count: (channelCache[channelId]?.count || 0) + 1,
    manuallySet: false,
  };

  return new Promise((resolve) => {
    chrome.storage.local.set({ channelCache: channelCache }, () => {
      if (chrome.runtime.lastError) {
        console.error("[YT Filter BG] Error saving to cache:", chrome.runtime.lastError);
        resolve();
        return;
      }
      console.log(`[YT Filter BG] CACHED: ${channelTitle} (${channelId}) = ${allowed ? "ALLOWED" : "BLOCKED"}`);
      resolve();
    });
  });
}

async function updateChannelStatus(channelId, allowed) {
  if (!channelId) throw new Error("No channel ID provided");

  const channelCache = await getChannelCache();

  if (channelCache[channelId]) {
    channelCache[channelId].allowed = allowed;
    channelCache[channelId].learnedAt = Date.now();
    channelCache[channelId].manuallySet = true;

    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ channelCache: channelCache }, () => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
          return;
        }
        console.log(`Channel ${channelId} updated to ${allowed ? "ALLOWED" : "BLOCKED"}`);
        resolve();
      });
    });
  } else {
    throw new Error("Channel not found in cache");
  }
}

async function deleteChannelFromCache(channelId) {
  if (!channelId) throw new Error("No channel ID provided");

  const channelCache = await getChannelCache();

  if (channelCache[channelId]) {
    delete channelCache[channelId];

    return new Promise((resolve, reject) => {
      chrome.storage.local.set({ channelCache: channelCache }, () => {
        if (chrome.runtime.lastError) {
          reject(chrome.runtime.lastError);
          return;
        }
        console.log(`Channel ${channelId} deleted from cache`);
        resolve();
      });
    });
  } else {
    throw new Error("Channel not found in cache");
  }
}

// ─── BATCH CLASSIFY (Feed Pre-Scanner) ──────────────────────────────────────

async function batchClassifyVideos(videos) {
  if (!videos || videos.length === 0) return [];

  const API_URL = await getApiUrl();
  const batchUrl = API_URL.replace("/predict", "/predict/batch");

  try {
    const response = await fetch(batchUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        videos: videos.map(v => ({
          channel: v.channel || "",
          title: v.title || "",
          description: "",  // No description available from thumbnails
        })),
      }),
    });

    if (!response.ok) {
      console.error("[YT Filter BG] Batch API error:", response.status);
      return [];
    }

    const data = await response.json();
    const results = data.results || [];

    // Cache each channel's classification for instant future lookups
    const channelCache = await getChannelCache();
    let cacheUpdated = false;

    for (let i = 0; i < videos.length; i++) {
      const vid = videos[i];
      const result = results[i];
      if (!result || !vid.channel) continue;

      // Only cache if not already in cache
      const cacheKey = vid.channel.toLowerCase().trim();
      const alreadyCached = Object.values(channelCache).some(
        c => c.channelTitle && c.channelTitle.toLowerCase().trim() === cacheKey
      );

      if (!alreadyCached) {
        const key = `@${vid.channel.replace(/\s+/g, '')}`;
        channelCache[key] = {
          allowed: result.constructive,
          channelTitle: vid.channel,
          category: result.constructive ? "Constructive" : "Non-constructive",
          learnedAt: Date.now(),
          source: "feed-prescan",
        };
        cacheUpdated = true;
      }
    }

    if (cacheUpdated) {
      await new Promise(resolve => {
        chrome.storage.local.set({ channelCache }, resolve);
      });
    }

    console.log(`[YT Filter BG] Batch classified ${results.length} videos`);
    return results;

  } catch (error) {
    console.error("[YT Filter BG] Batch fetch error:", error);
    return [];
  }
}
