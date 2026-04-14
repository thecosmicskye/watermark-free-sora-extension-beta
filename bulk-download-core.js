(function (root, factory) {
  const api = factory();
  root.__wfsBulkDownloadCore = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  function normalizeText(value) {
    return String(value || "").replace(/\s+/g, " ").trim();
  }

  function cleanUsername(value) {
    return String(value || "").trim().replace(/^@/, "").toLowerCase();
  }

  function getRouteContext(href) {
    const url = new URL(String(href || ""), "https://sora.chatgpt.com");
    const path = url.pathname.replace(/\/+$/, "") || "/";
    if (path === "/drafts") {
      return {
        key: `drafts:${url.search}`,
        kind: "drafts",
        label: "Drafts",
        pathname: path,
        search: url.search,
      };
    }
    if (path === "/profile") {
      return {
        key: "profile:self",
        kind: "profile",
        label: "Profile",
        pathname: path,
        search: url.search,
        isSelf: true,
        username: "",
      };
    }
    const profileDraftsMatch = path.match(/^\/profile\/([^/]+)\/drafts$/i);
    if (profileDraftsMatch) {
      return {
        key: `profile-drafts:${profileDraftsMatch[1]}`,
        kind: "profile-drafts",
        label: "Profile Drafts",
        pathname: path,
        search: url.search,
        isSelf: false,
        username: cleanUsername(decodeURIComponent(profileDraftsMatch[1])),
      };
    }
    const profileMatch = path.match(/^\/profile\/([^/]+)$/i);
    if (profileMatch) {
      return {
        key: `profile:${profileMatch[1]}`,
        kind: "profile",
        label: "Profile",
        pathname: path,
        search: url.search,
        isSelf: false,
        username: cleanUsername(decodeURIComponent(profileMatch[1])),
      };
    }
    return {
      key: `other:${path}${url.search}`,
      kind: "other",
      label: "Other",
      pathname: path,
      search: url.search,
    };
  }

  function getRouteButtons(route, options) {
    const hasCameos = Boolean(route && route.isSelf) || Boolean(options && options.hasCameos);
    if (route.kind === "drafts" || route.kind === "profile-drafts") {
      return [
        {
          id: "download-drafts",
          label: "Download All Drafts",
          description: route.search.includes("allFeaturingMe")
            ? "Queue every visible all-featuring-me draft to local downloads."
            : "Queue every draft this route exposes to local downloads.",
        },
      ];
    }
    if (route.kind === "profile") {
      const buttons = [
        {
          id: "download-posts",
          label: "Download Posts",
          description: "Walk the profile feed and queue every downloadable post locally.",
        },
      ];
      if (hasCameos) {
        buttons.push({
          id: "download-cameos",
          label: "Download Cameos",
          description: "Discover the Cameos tab feed and queue those videos locally.",
        });
      }
      return buttons;
    }
    return [];
  }

  function sanitizeFilenameSegment(value, maxLength) {
    const cleaned = String(value || "")
      .normalize("NFKD")
      .replace(/[^\x00-\x7F]/g, "")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, maxLength || 48);
    return cleaned || "";
  }

  function inferVideoExtension(videoUrl, baseOrigin) {
    let extension = ".mp4";
    try {
      const parsed = new URL(videoUrl, baseOrigin || "https://sora.chatgpt.com");
      const match = parsed.pathname.match(/\.([a-z0-9]{2,5})$/i);
      if (match) {
        extension = `.${match[1].toLowerCase()}`;
      }
    } catch (_) {}
    return extension;
  }

  function buildRetryDelayMs(attempt) {
    return Math.min(5000, 500 * (2 ** Math.max(0, Number(attempt || 1) - 1)));
  }

  function getLocalSaveWorkerCount(total) {
    if (total == null || total === "") {
      return 6;
    }
    const numericTotal = Number(total);
    if (!Number.isFinite(numericTotal)) {
      return 6;
    }
    if (numericTotal <= 1) {
      return 1;
    }
    return Math.min(6, Math.max(1, Math.floor(numericTotal)));
  }

  function isLikelyVideoUrl(value) {
    return typeof value === "string" && (
      /videos\.openai\.com/i.test(value) ||
      /\.(mp4|mov|m4v|webm)(?:[?#]|$)/i.test(value) ||
      /\/raw(?:[?#]|$)/i.test(value)
    );
  }

  function findDownloadableVideoUrl(value, depth, seen) {
    const currentDepth = Number(depth) || 0;
    const currentSeen = seen || new WeakSet();
    if (currentDepth > 5 || value == null) return "";
    if (typeof value === "string") {
      return isLikelyVideoUrl(value) ? value : "";
    }
    if (typeof value !== "object") return "";
    if (currentSeen.has(value)) return "";
    currentSeen.add(value);

    if (Array.isArray(value)) {
      for (const entry of value) {
        const match = findDownloadableVideoUrl(entry, currentDepth + 1, currentSeen);
        if (match) return match;
      }
      return "";
    }

    const encodings = value.encodings || {};
    const preferredCandidates = [
      value.download_urls?.no_watermark,
      value.download_urls?.noWatermark,
      value.downloadUrls?.no_watermark,
      value.downloadUrls?.noWatermark,
      encodings.source?.path,
      value.source_url,
      value.sourceUrl,
      value.downloadable_url,
      value.downloadableUrl,
      value.video_url,
      value.videoUrl,
      value.url,
      value.raw_url,
      value.rawUrl,
      encodings.hd?.path,
      encodings.mp4?.path,
      encodings.md?.path,
      encodings.source_wm?.path,
      value.download_urls?.watermark,
      value.downloadUrls?.watermark,
    ];
    for (const candidate of preferredCandidates) {
      if (isLikelyVideoUrl(candidate)) {
        return candidate;
      }
    }

    const prioritizedKeys = [
      "attachments",
      "media",
      "asset",
      "assets",
      "video",
      "videos",
      "output",
      "outputs",
      "generation",
      "draft",
      "post",
      "result",
      "results",
    ];
    for (const key of prioritizedKeys) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
      const match = findDownloadableVideoUrl(value[key], currentDepth + 1, currentSeen);
      if (match) return match;
    }
    for (const key of Object.keys(value)) {
      if (prioritizedKeys.includes(key)) continue;
      const match = findDownloadableVideoUrl(value[key], currentDepth + 1, currentSeen);
      if (match) return match;
    }
    return "";
  }

  function buildProfileFeedTemplate(origin, userId, pageLimit) {
    const encodedUserId = String(userId || "").trim() === "me"
      ? "me"
      : encodeURIComponent(String(userId || ""));
    return {
      origin,
      pathname: `/backend/project_y/profile_feed/${encodedUserId}`,
      params: new URLSearchParams({
        limit: String(pageLimit || 50),
        cut: "nf2",
      }),
    };
  }

  function buildTemplateFromObservedUrl(rawUrl, baseOrigin) {
    const url = new URL(rawUrl, baseOrigin || "https://sora.chatgpt.com");
    const params = new URLSearchParams(url.search);
    params.delete("cursor");
    return {
      origin: url.origin,
      pathname: url.pathname,
      params,
    };
  }

  function extractProfileFeedUserId(rawUrl, baseOrigin) {
    try {
      const url = new URL(rawUrl, baseOrigin || "https://sora.chatgpt.com");
      const match = url.pathname.match(/^\/backend\/project_y\/profile_feed\/([^/?#]+)/i);
      return match ? decodeURIComponent(match[1]) : "";
    } catch (_) {
      return "";
    }
  }

  function scoreFeedCandidate(rawUrl, baseOrigin) {
    let score = 0;
    try {
      const url = new URL(rawUrl, baseOrigin || "https://sora.chatgpt.com");
      const path = `${url.pathname}${url.search}`.toLowerCase();
      if (url.searchParams.has("limit")) score += 3;
      if (url.searchParams.has("cursor")) score += 2;
      if (/profile_feed|\/feed\b|\/drafts?\b|allfeaturingme|cameo|cast|appearances/.test(path)) score += 4;
      if (/preview|thumbnail|comment|like|delete|publish|save|update|mutation|report|share/.test(path)) {
        score -= 6;
      }
    } catch (_) {}
    return score;
  }

  return {
    buildProfileFeedTemplate,
    buildRetryDelayMs,
    buildTemplateFromObservedUrl,
    cleanUsername,
    extractProfileFeedUserId,
    findDownloadableVideoUrl,
    getLocalSaveWorkerCount,
    getRouteButtons,
    getRouteContext,
    inferVideoExtension,
    normalizeText,
    sanitizeFilenameSegment,
    scoreFeedCandidate,
  };
});
