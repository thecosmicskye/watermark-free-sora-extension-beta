/**
 * Content script — injects setup and bulk download controls on sora.chatgpt.com.
 *
 * Route support:
 *   - /drafts
 *   - /drafts?allFeaturingMe=
 *   - /profile
 *   - /profile/:username
 *   - /profile/:username/drafts
 *
 * The bulk download scanner ports the same lower-page-limit fallback strategy
 * used by CosmiPostBot's profile bundle flow, and saves directly into a chosen
 * local folder with bounded parallel fetches instead of triggering browser
 * downloads for every file.
 */
(function () {
  "use strict";

  if (window.__wfsContentBooted) return;
  window.__wfsContentBooted = true;

  const core = globalThis.__wfsBulkDownloadCore;
  const headerCore = globalThis.__wfsSoraApiHeaders;
  if (!core || !headerCore) return;

  const ROOT_ID = "wfs-shell-root";
  const ACTION_HOST_ID = "wfs-actions-host";
  const SETUP_FAB_ID = "wfs-setup-fab";
  const PAGE_FETCH_BRIDGE_SOURCE = "wfs-page-fetch-bridge";
  const PAGE_FETCH_BRIDGE_SCRIPT_ID = "wfs-page-fetch-bridge-script";
  const PAGE_FETCH_TIMEOUT_MS = 20000;
  const ROUTE_POLL_MS = 750;
  const DEFAULT_PAGE_LIMIT = 50;
  const SHORT_PAGE_RETRY_LIMIT = 30;
  const EMPTY_PAGE_RETRY_LIMIT = 10;
  const MIN_PAGE_RETRY_LIMIT = 5;
  const MAX_EMPTY_PAGES = 3;
  const MAX_SCAN_PASSES = 3;
  const MAX_SCAN_PAGES = 200;
  const LARGE_COUNT_CONFIRM_THRESHOLD = 5000;
  const MAX_LOCAL_SAVE_ATTEMPTS = 3;
  const DISCOVERY_TIMEOUT_MS = 15000;
  const DRAFT_TAB_RE = /^drafts?(?:\b|\s|\(|$)/i;
  const POSTS_TAB_RE = /^posts?(?:\b|\s|\(|$)/i;
  const CAMEO_TAB_RE = /^(?:cameos?|cast\s+in)(?:\b|\s|\(|$)/i;

  const state = {
    root: null,
    shadow: null,
    actionsEl: null,
    overlayEl: null,
    setupFabEl: null,
    currentUrl: location.href,
    routeChangedAt: 0,
    activeActionId: "",
    routeButtonsKey: "",
    overlayState: null,
    downloadAbortController: null,
  };
  const pendingPageFetches = new Map();
  let pageFetchBridgeReady = null;
  let nextPageFetchId = 1;
  let observedPageApiHeaders = {};

  function sleep(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  function sendMsg(msg) {
    return new Promise((resolve) => chrome.runtime.sendMessage(msg, resolve));
  }

  window.addEventListener("message", function (event) {
    if (event.source !== window) return;
    const detail = event.data;
    if (!detail || detail.source !== PAGE_FETCH_BRIDGE_SOURCE || detail.type !== "fetch-result") {
      if (detail && detail.source === PAGE_FETCH_BRIDGE_SOURCE && detail.type === "observed-headers") {
        observedPageApiHeaders = {
          ...observedPageApiHeaders,
          ...(detail.headers || {}),
        };
      }
      return;
    }
    const pending = pendingPageFetches.get(detail.id);
    if (!pending) return;
    pendingPageFetches.delete(detail.id);
    window.clearTimeout(pending.timeoutId);
    if (detail.ok) {
      pending.resolve(detail);
      return;
    }
    pending.reject(
      new Error(
        detail.error ||
          `${pending.label || "Request"} failed (${detail.status || "network"})`
      )
    );
  });

  function formatCount(value) {
    if (!Number.isFinite(value)) return "unknown";
    return new Intl.NumberFormat().format(value);
  }

  const normalizeText = core.normalizeText;

  function sanitizeDownloadError(value) {
    return normalizeText(value || "Download failed");
  }

  const sanitizeFilenameSegment = core.sanitizeFilenameSegment;

  function parseCompactNumber(raw) {
    const text = normalizeText(raw).replace(/,/g, "");
    const match = text.match(/(-?\d+(?:\.\d+)?)\s*([kmb])?\b/i);
    if (!match) return null;
    let value = Number(match[1]);
    if (!Number.isFinite(value)) return null;
    const suffix = (match[2] || "").toLowerCase();
    if (suffix === "k") value *= 1e3;
    if (suffix === "m") value *= 1e6;
    if (suffix === "b") value *= 1e9;
    return Math.round(value);
  }

  function escapeHtml(value) {
    return String(value || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function buildStyles() {
    return `
      :host {
        all: initial;
      }

      .wfs-actions {
        position: fixed;
        right: 24px;
        bottom: 82px;
        z-index: 2147483642;
        display: grid;
        gap: 10px;
        justify-items: end;
        max-width: min(320px, calc(100vw - 32px));
        pointer-events: none;
      }

      .wfs-stack {
        pointer-events: auto;
        display: grid;
        gap: 10px;
        justify-items: end;
      }

      .wfs-button {
        appearance: none;
        border: none;
        border-radius: 999px;
        padding: 10px 14px;
        min-height: 40px;
        background: rgba(18, 34, 25, 0.08);
        color: #162219;
        font: 600 13px/1 "Avenir Next", "Segoe UI", ui-sans-serif, sans-serif;
        cursor: pointer;
        transition: transform 120ms ease, opacity 120ms ease, box-shadow 120ms ease;
        max-width: min(320px, calc(100vw - 32px));
        white-space: nowrap;
      }

      .wfs-button.route {
        min-width: 196px;
        justify-self: end;
      }

      .wfs-button:hover {
        transform: translateY(-1px);
        box-shadow: 0 10px 24px rgba(16, 24, 20, 0.12);
      }

      .wfs-button:disabled {
        cursor: wait;
        opacity: 0.58;
        transform: none;
        box-shadow: none;
      }

      .wfs-button.primary {
        background: linear-gradient(135deg, #0f7f5f, #165141);
        color: #f7fff9;
      }

      .wfs-button.warn {
        background: linear-gradient(135deg, #a63d32, #722822);
        color: #fff8f6;
      }

      .wfs-actions:empty {
        display: none;
      }

      .wfs-setup-fab {
        position: fixed;
        right: 24px;
        bottom: 24px;
        z-index: 2147483643;
        pointer-events: auto;
        appearance: none;
        border: none;
        border-radius: 999px;
        padding: 12px 20px;
        min-height: 46px;
        background: linear-gradient(135deg, #0f7f5f, #165141);
        color: #fff;
        font: 600 13px/1 "Avenir Next", "Segoe UI", ui-sans-serif, sans-serif;
        cursor: pointer;
        box-shadow: 0 18px 40px rgba(16, 24, 20, 0.22);
        opacity: 0.94;
        transition: opacity 120ms ease, transform 120ms ease, background 120ms ease;
      }

      .wfs-setup-fab:hover {
        opacity: 1;
        transform: translateY(-1px);
      }

      .wfs-overlay {
        position: fixed;
        inset: 0;
        z-index: 2147483646;
        display: none;
        place-items: center;
        background: rgba(16, 24, 20, 0.38);
        pointer-events: auto;
      }

      .wfs-overlay.visible {
        display: grid;
      }

      .wfs-overlay-card {
        width: min(560px, calc(100vw - 32px));
        max-height: min(80vh, 860px);
        overflow: auto;
        display: grid;
        gap: 14px;
        padding: 22px;
        border-radius: 28px;
        border: 1px solid rgba(20, 32, 23, 0.14);
        background:
          radial-gradient(circle at top right, rgba(227, 162, 33, 0.18), transparent 34%),
          linear-gradient(135deg, rgba(15, 127, 95, 0.12), rgba(255, 255, 255, 0.94)),
          rgba(255, 251, 243, 0.97);
        color: #162219;
        font: 14px/1.45 "Avenir Next", "Segoe UI", ui-sans-serif, sans-serif;
        box-shadow: 0 28px 72px rgba(16, 24, 20, 0.26);
      }

      .wfs-overlay-card h2 {
        margin: 0;
        font-size: 28px;
        line-height: 1.04;
      }

      .wfs-overlay-card p {
        margin: 0;
        color: #5e6d60;
      }

      .wfs-progress {
        display: grid;
        gap: 8px;
      }

      .wfs-progress-line {
        padding: 10px 12px;
        border-radius: 16px;
        background: rgba(255, 255, 255, 0.62);
        border: 1px solid rgba(20, 32, 23, 0.08);
        color: #445246;
        white-space: pre-wrap;
      }

      .wfs-overlay-actions {
        display: flex;
        flex-wrap: wrap;
        gap: 10px;
      }
    `;
  }

  function buildShell() {
    const root = document.createElement("div");
    root.id = ROOT_ID;
    const shadow = root.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>${buildStyles()}</style>
      <div class="wfs-actions" id="${ACTION_HOST_ID}"></div>
      <button class="wfs-setup-fab" id="${SETUP_FAB_ID}" type="button" hidden>Setup Watermark-Free</button>
      <div class="wfs-overlay" id="wfs-overlay">
        <div class="wfs-overlay-card" role="dialog" aria-modal="true"></div>
      </div>
    `;
    document.documentElement.appendChild(root);
    state.root = root;
    state.shadow = shadow;
    state.actionsEl = shadow.getElementById(ACTION_HOST_ID);
    state.overlayEl = shadow.getElementById("wfs-overlay");
    state.setupFabEl = shadow.getElementById(SETUP_FAB_ID);

    state.setupFabEl.addEventListener("mouseenter", function () {
      state.setupFabEl.style.opacity = "1";
    });
    state.setupFabEl.addEventListener("mouseleave", function () {
      state.setupFabEl.style.opacity = "0.94";
    });
    state.setupFabEl.addEventListener("click", async function () {
      const resp = await sendMsg({ type: "openSetupPage" });
      if (!resp || resp.error) {
        state.setupFabEl.textContent = "Open the extension popup";
        state.setupFabEl.style.background = "linear-gradient(135deg, #a63d32, #722822)";
        window.setTimeout(function () {
          refreshSetupState();
        }, 4000);
      }
    });

    state.overlayEl.addEventListener("click", function (event) {
      if (event.target === state.overlayEl && state.overlayState?.dismissable) {
        const onDismiss = state.overlayState?.onDismiss;
        hideOverlay();
        if (typeof onDismiss === "function") {
          onDismiss();
        }
      }
    });
  }

  function ensureShell() {
    if (!state.root) {
      buildShell();
    }
  }

  function setActionStackOffset(showSetupFab) {
    ensureShell();
    state.actionsEl.style.bottom = showSetupFab ? "82px" : "24px";
  }

  function setSetupIdle() {
    ensureShell();
    setActionStackOffset(true);
    state.setupFabEl.hidden = false;
    state.setupFabEl.textContent = "Setup Watermark-Free";
    state.setupFabEl.style.background = "linear-gradient(135deg, #0f7f5f, #165141)";
  }

  function setSetupDone() {
    ensureShell();
    setActionStackOffset(false);
    state.setupFabEl.hidden = true;
  }

  async function refreshSetupState() {
    ensureShell();
    const status = await sendMsg({ type: "getAuthStatus" });
    if (status?.hasToken && !status?.expired) {
      setSetupDone();
    } else {
      setSetupIdle();
    }
  }

  function setOverlayState(nextState) {
    ensureShell();
    state.overlayState = nextState;
    renderOverlay();
  }

  function hideOverlay() {
    setOverlayState(null);
  }

  function renderOverlay() {
    const card = state.overlayEl.querySelector(".wfs-overlay-card");
    const overlay = state.overlayEl;
    const overlayState = state.overlayState;
    if (!overlayState) {
      overlay.classList.remove("visible");
      card.innerHTML = "";
      return;
    }

    const lines = Array.isArray(overlayState.lines) ? overlayState.lines : [];
    const buttons = Array.isArray(overlayState.buttons) ? overlayState.buttons : [];
    card.innerHTML = `
      <div class="wfs-label">${escapeHtml(overlayState.eyebrow || "Watermark-Free Sora")}</div>
      <h2>${escapeHtml(overlayState.title || "")}</h2>
      <p>${escapeHtml(overlayState.body || "")}</p>
      <div class="wfs-progress">
        ${lines.map((line) => `<div class="wfs-progress-line">${escapeHtml(line)}</div>`).join("")}
      </div>
      <div class="wfs-overlay-actions">
        ${buttons.map((button, index) => `
          <button
            type="button"
            class="wfs-button ${button.primary ? "primary" : button.warn ? "warn" : ""}"
            data-action-index="${index}"
          >${escapeHtml(button.label || "OK")}</button>
        `).join("")}
      </div>
    `;
    overlay.classList.add("visible");
    Array.from(card.querySelectorAll("[data-action-index]")).forEach(function (node) {
      node.addEventListener("click", function () {
        const actionIndex = Number(node.getAttribute("data-action-index"));
        const button = buttons[actionIndex];
        if (!button) return;
        if (typeof button.onClick === "function") {
          button.onClick();
        } else {
          hideOverlay();
        }
      });
    });
  }

  function getFolderSaveUnsupportedMessage() {
    if (!window.isSecureContext) {
      return "Folder saves require desktop Brave or Chrome on the secure sora.chatgpt.com page.";
    }
    if (typeof window.showDirectoryPicker !== "function") {
      return "This browser does not expose folder saves here. Use desktop Brave or Chrome.";
    }
    return "";
  }

  function getFolderWritePermissionMessage() {
    return "Brave needs permission to view and edit files in the folder you picked. When Brave asks, click Allow and try the download again.";
  }

  async function ensureFolderWritePermission(rootHandle) {
    if (!rootHandle) return rootHandle;

    const options = { mode: "readwrite" };

    try {
      if (typeof rootHandle.queryPermission === "function") {
        const status = await rootHandle.queryPermission(options);
        if (status === "granted") {
          return rootHandle;
        }
      }

      if (typeof rootHandle.requestPermission === "function") {
        const status = await rootHandle.requestPermission(options);
        if (status === "granted") {
          return rootHandle;
        }
        if (status === "denied") {
          throw new Error(getFolderWritePermissionMessage());
        }
      }
    } catch (error) {
      if (
        error?.name === "AbortError" ||
        error?.name === "NotAllowedError" ||
        /permission/i.test(String(error?.message || ""))
      ) {
        throw new Error(getFolderWritePermissionMessage());
      }
      throw error;
    }

    return rootHandle;
  }

  async function requestDownloadRoot(kindLabel, count) {
    const unsupportedMessage = getFolderSaveUnsupportedMessage();
    if (unsupportedMessage) {
      throw new Error(unsupportedMessage);
    }

    const pickDirectory = async function () {
      try {
        hideOverlay();
        const handle = await window.showDirectoryPicker({
          id: "watermark-free-sora",
          mode: "readwrite",
        });
        return await ensureFolderWritePermission(handle);
      } catch (error) {
        hideOverlay();
        if (error?.name === "AbortError") {
          return null;
        }
        throw error;
      }
    };

    if (!Number.isFinite(count) || count <= LARGE_COUNT_CONFIRM_THRESHOLD) {
      return pickDirectory();
    }

    return new Promise(function (resolve, reject) {
      setOverlayState({
        dismissable: true,
        title: "Are you crazy?",
        body: `This is about ${formatCount(count)} ${kindLabel}.`,
        lines: [
          "Watermark-Free Sora will scan and save in parallel straight into a folder you choose.",
          "Press Yes to pick the folder and start immediately.",
        ],
        buttons: [
          {
            label: "Yes",
            primary: true,
            onClick: function () {
              pickDirectory().then(resolve, reject);
            },
          },
        ],
        onDismiss: function () {
          resolve(null);
        },
      });
    });
  }

  function setBusyAction(actionId) {
    state.activeActionId = actionId || "";
    renderRouteActions();
  }

  function updateRunOverlay(config) {
    setOverlayState({
      dismissable: false,
      eyebrow: config.eyebrow || "Bulk Download",
      title: config.title || "Working…",
      body: config.body || "",
      lines: config.lines || [],
      buttons: config.buttons || [],
    });
  }

  function finishRunOverlay(config) {
    setOverlayState({
      dismissable: true,
      eyebrow: config.eyebrow || "Bulk Download",
      title: config.title || "Done",
      body: config.body || "",
      lines: config.lines || [],
      buttons: [
        {
          label: config.buttonLabel || "Close",
          primary: true,
          onClick: hideOverlay,
        },
      ],
    });
  }

  function getRouteContext() {
    return core.getRouteContext(location.href);
  }

  function getClickableText(node) {
    if (!node) return "";
    return normalizeText(
      node.getAttribute("aria-label") ||
      node.getAttribute("title") ||
      node.innerText ||
      node.textContent ||
      ""
    );
  }

  function findTabElement(labelMatcher, root) {
    const scope = root || document;
    const matcher = labelMatcher instanceof RegExp
      ? labelMatcher
      : new RegExp(String(labelMatcher), "i");
    const nodes = scope.querySelectorAll('a[href], button, [role="tab"], [data-state]');
    for (const node of nodes) {
      const text = getClickableText(node);
      if (matcher.test(text)) {
        return node;
      }
    }
    return null;
  }

  function extractCountFromText(text, labelMatcher) {
    const normalized = normalizeText(text);
    const matcher = labelMatcher instanceof RegExp
      ? labelMatcher
      : new RegExp(String(labelMatcher), "i");
    if (!matcher.test(normalized)) {
      return null;
    }
    const labelMatch = normalized.match(new RegExp(`${matcher.source}[^\\d]*([\\d.,]+(?:\\s*[kmb])?)`, "i"));
    if (labelMatch && labelMatch[1]) {
      return parseCompactNumber(labelMatch[1]);
    }
    return parseCompactNumber(normalized);
  }

  function extractTabCount(labelMatcher, root) {
    const scope = root || document;
    const nodes = scope.querySelectorAll('a[href], button, [role="tab"], h1, h2, h3, h4, span, div');
    for (const node of nodes) {
      const count = extractCountFromText(getClickableText(node), labelMatcher);
      if (Number.isFinite(count)) {
        return count;
      }
    }
    return null;
  }

  function inferSelfUsernameFromDom(root) {
    const scope = root || document;
    const canonical = scope.querySelector('link[rel="canonical"]');
    if (canonical?.href) {
      try {
        const canonicalUrl = new URL(canonical.href, location.origin);
        const match = canonicalUrl.pathname.match(/^\/profile\/([^/]+)(?:\/drafts)?$/i);
        if (match) {
          return decodeURIComponent(match[1]).replace(/^@/, "").toLowerCase();
        }
      } catch (_) {}
    }

    const anchors = scope.querySelectorAll('a[href^="/profile/"]');
    for (const node of anchors) {
      const href = node.getAttribute("href") || "";
      const match = href.match(/^\/profile\/([^/]+)\/drafts(?:[/?#].*)?$/i);
      if (match) {
        return decodeURIComponent(match[1]).replace(/^@/, "").toLowerCase();
      }
    }

    for (const node of anchors) {
      const href = node.getAttribute("href") || "";
      const match = href.match(/^\/profile\/([^/?#]+)(?:[/?#].*)?$/i);
      if (!match) continue;
      const username = decodeURIComponent(match[1]).replace(/^@/, "").toLowerCase();
      if (username && username !== "profile") {
        return username;
      }
    }
    return "";
  }

  function listObservedResources(targetWindow) {
    try {
      return targetWindow.performance.getEntriesByType("resource").map(function (entry) {
        return {
          name: entry.name,
          startTime: Number(entry.startTime) || 0,
        };
      });
    } catch (_) {
      return [];
    }
  }

  function listObservedResourcesMatching(matcher, targetWindow, minStartTime) {
    const urls = listObservedResources(targetWindow);
    const matches = [];
    const seen = new Set();
    const threshold = Number(minStartTime) || 0;
    for (let index = urls.length - 1; index >= 0; index -= 1) {
      const entry = urls[index];
      const url = entry?.name || "";
      if (!url || entry.startTime < threshold || !matcher.test(url) || seen.has(url)) {
        continue;
      }
      seen.add(url);
      matches.push(url);
    }
    return matches;
  }

  function listRouteResourceCandidates(matcher, targetWindow) {
    const recent = listObservedResourcesMatching(matcher, targetWindow, state.routeChangedAt);
    if (recent.length) {
      return recent;
    }
    return listObservedResourcesMatching(matcher, targetWindow);
  }

  function findLatestObservedResource(matcher, targetWindow) {
    return listObservedResourcesMatching(matcher, targetWindow)[0] || "";
  }

  async function discoverResourceFromIframe(options) {
    const matcher = options.matcher;
    const pageUrl = options.pageUrl || location.href;
    const clickMatcher = options.clickMatcher || null;
    const timeoutMs = options.timeoutMs || DISCOVERY_TIMEOUT_MS;
    const iframe = document.createElement("iframe");
    iframe.setAttribute("aria-hidden", "true");
    iframe.tabIndex = -1;
    iframe.style.position = "fixed";
    iframe.style.left = "-10000px";
    iframe.style.top = "-10000px";
    iframe.style.width = "1280px";
    iframe.style.height = "900px";
    iframe.style.opacity = "0";
    iframe.style.pointerEvents = "none";

    return new Promise(function (resolve) {
      let resolved = false;
      let clicked = false;
      let cleanupTimer = null;
      let postClickStartTime = 0;

      function finish(value) {
        if (resolved) return;
        resolved = true;
        if (cleanupTimer) {
          window.clearInterval(cleanupTimer);
        }
        iframe.remove();
        resolve(Array.isArray(value) ? value : []);
      }

      iframe.addEventListener("load", function () {
        const startedAt = Date.now();
        cleanupTimer = window.setInterval(function () {
          if (Date.now() - startedAt > timeoutMs) {
            finish([]);
            return;
          }

          const win = iframe.contentWindow;
          const doc = iframe.contentDocument;
          if (!win || !doc) {
            return;
          }

          if (!clicked && clickMatcher) {
            const tab = findTabElement(clickMatcher, doc);
            if (tab) {
              clicked = true;
              postClickStartTime = listObservedResources(win).reduce(function (maxValue, entry) {
                const value = Number(entry?.startTime) || 0;
                return value > maxValue ? value : maxValue;
              }, 0);
              if (tab.tagName === "A" && tab.href) {
                try {
                  win.location.href = tab.href;
                } catch (_) {
                  tab.click();
                }
              } else {
                tab.click();
              }
            }
          }

          const found = listObservedResourcesMatching(
            matcher,
            win,
            clickMatcher ? postClickStartTime : 0
          );
          if (found.length) {
            finish(found);
          }
        }, 350);
      }, { once: true });

      iframe.src = pageUrl;
      document.body.appendChild(iframe);
      window.setTimeout(function () {
        finish([]);
      }, timeoutMs + 500);
    });
  }

  async function fetchJson(url, label) {
    const requestLabel = label || "Request";
    const requestOptions = {
      credentials: "include",
      cache: "no-store",
      headers: {
        accept: "application/json, text/plain, */*",
      },
    };
    const parseJson = function (text) {
      try {
        return JSON.parse(text);
      } catch (_) {
        throw new Error(`${requestLabel} returned invalid JSON`);
      }
    };

    if (headerCore.isSoraBackendUrl(url)) {
      await ensurePageFetchBridge();
      if (!headerCore.hasCapturedAuth(observedPageApiHeaders)) {
        await sleep(1500);
      }
      if (!headerCore.hasCapturedAuth(observedPageApiHeaders)) {
        throw new Error(
          "Watermark-Free needs to see one Sora page request first. Refresh this page once, wait for it to finish loading, then try again."
        );
      }
      const pageResult = await fetchJsonViaPage(url, requestLabel, {
        ...requestOptions,
        headers: {
          ...requestOptions.headers,
          ...observedPageApiHeaders,
        },
      });
      return parseJson(pageResult.text);
    }

    try {
      const response = await fetch(url, requestOptions);
      const text = await response.text();
      if (!response.ok) {
        throw new Error(`${requestLabel} failed (${response.status})`);
      }
      return parseJson(text);
    } catch (error) {
      throw error;
    }
  }

  function ensurePageFetchBridge() {
    if (pageFetchBridgeReady) {
      return pageFetchBridgeReady;
    }
    pageFetchBridgeReady = new Promise(function (resolve, reject) {
      const existing = document.getElementById(PAGE_FETCH_BRIDGE_SCRIPT_ID);
      if (existing) {
        resolve();
        return;
      }
      const script = document.createElement("script");
      script.id = PAGE_FETCH_BRIDGE_SCRIPT_ID;
      script.src = chrome.runtime.getURL("page-fetch-bridge.js");
      script.onload = function () {
        script.remove();
        resolve();
      };
      script.onerror = function () {
        pageFetchBridgeReady = null;
        reject(new Error("Could not load the page fetch bridge."));
      };
      (document.head || document.documentElement).appendChild(script);
    });
    return pageFetchBridgeReady;
  }

  async function fetchJsonViaPage(url, label, options) {
    await ensurePageFetchBridge();
    const requestId = nextPageFetchId++;
    return new Promise(function (resolve, reject) {
      const timeoutId = window.setTimeout(function () {
        pendingPageFetches.delete(requestId);
        reject(new Error(`${label || "Request"} timed out`));
      }, PAGE_FETCH_TIMEOUT_MS);
      pendingPageFetches.set(requestId, {
        resolve,
        reject,
        label,
        timeoutId,
      });
      window.postMessage(
        {
          source: PAGE_FETCH_BRIDGE_SOURCE,
          type: "fetch-request",
          id: requestId,
          url,
          options: options || {},
        },
        location.origin
      );
    });
  }

  function normalizeProfilePayload(data) {
    if (data?.user_id) return data;
    if (data?.profile?.user_id) return data.profile;
    return null;
  }

  async function fetchProfileByUsername(username) {
    const cleanUsername = String(username || "").trim().replace(/^@/, "").toLowerCase();
    if (!cleanUsername) return null;
    const data = await fetchJson(
      `${location.origin}/backend/project_y/profile/username/${encodeURIComponent(cleanUsername)}`,
      "Profile lookup"
    );
    return normalizeProfilePayload(data);
  }

  async function fetchSelfProfile() {
    const candidatePaths = [
      "/backend/project_y/v2/me",
      "/backend/project_y/profile/self",
      "/backend/project_y/profile",
      "/backend/project_y/profile/me",
      "/backend/project_y/me",
    ];
    for (const path of candidatePaths) {
      try {
        const profile = normalizeProfilePayload(await fetchJson(`${location.origin}${path}`, "Profile lookup"));
        if (profile?.user_id) {
          return profile;
        }
      } catch (_) {}
    }

    const inferredUsername = inferSelfUsernameFromDom(document);
    if (inferredUsername) {
      return fetchProfileByUsername(inferredUsername);
    }
    return null;
  }

  async function resolveProfileForRoute(route) {
    if (route.kind !== "profile" && route.kind !== "profile-drafts") {
      return null;
    }
    if (route.username) {
      return fetchProfileByUsername(route.username);
    }
    return fetchSelfProfile();
  }

  function buildProfileFeedTemplate(userId) {
    return core.buildProfileFeedTemplate(location.origin, userId, DEFAULT_PAGE_LIMIT);
  }

  function buildSelfProfileFeedTemplate() {
    return core.buildProfileFeedTemplate(location.origin, "me", DEFAULT_PAGE_LIMIT);
  }

  function buildTemplateFromObservedUrl(rawUrl) {
    return core.buildTemplateFromObservedUrl(rawUrl, location.origin);
  }

  function looksLikeFeedResponse(data) {
    if (!data || typeof data !== "object") {
      return false;
    }
    for (const key of ["items", "posts", "drafts", "results", "generations"]) {
      if (Object.prototype.hasOwnProperty.call(data, key) && Array.isArray(data[key])) {
        return true;
      }
    }
    if (extractItems(data).length > 0) {
      return true;
    }
    if (extractCursor(data)) {
      return true;
    }
    return false;
  }

  function scoreFeedCandidate(rawUrl) {
    return core.scoreFeedCandidate(rawUrl, location.origin);
  }

  function isExplicitCameoCandidate(rawUrl) {
    return /^https:\/\/sora\.chatgpt\.com\/backend\/project_y\/profile_feed\/[^/?#]+.*(?:[?&]cut=appearances)\b/i.test(String(rawUrl || ""));
  }

  function scoreValidatedFeedPage(page, options) {
    if (options?.mode !== "cameos") {
      return 0;
    }
    const currentOwner = core.cleanUsername(options.ownerUsername || "");
    if (!currentOwner || currentOwner === "self") {
      return 0;
    }
    const items = extractItems(page).slice(0, 12);
    if (!items.length) {
      return 0;
    }
    let selfOwnedCount = 0;
    let cameoOwnedCount = 0;
    for (const item of items) {
      const record = extractRecord(item);
      const entryOwner = core.cleanUsername(extractOwnerUsername(record, item, ""));
      if (!entryOwner) {
        continue;
      }
      if (entryOwner === currentOwner) {
        selfOwnedCount += 1;
      } else {
        cameoOwnedCount += 1;
      }
    }
    if (cameoOwnedCount && !selfOwnedCount) {
      return 60 + cameoOwnedCount;
    }
    if (cameoOwnedCount > selfOwnedCount) {
      return 30 + (cameoOwnedCount * 2) - selfOwnedCount;
    }
    if (selfOwnedCount && !cameoOwnedCount) {
      return -60 - selfOwnedCount;
    }
    return (cameoOwnedCount - selfOwnedCount) * 4;
  }

  async function resolveFeedTemplateFromCandidates(candidates, label, options) {
    const unique = [];
    const seen = new Set();
    for (const candidate of candidates) {
      try {
        const template = buildTemplateFromObservedUrl(candidate);
        const key = buildTemplateUrl(template, {
          limit: getInitialPageLimit(template),
        });
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        unique.push({
          rawUrl: candidate,
          template,
          score: scoreFeedCandidate(candidate),
        });
      } catch (_) {}
    }

    unique.sort(function (left, right) {
      return right.score - left.score;
    });

    const explicitFallback = options?.mode === "cameos"
      ? unique.find(function (entry) {
          return isExplicitCameoCandidate(entry.rawUrl);
        }) || null
      : null;

    let lastError = null;
    let bestMatch = null;
    for (const entry of unique) {
      try {
        const page = await fetchJson(
          buildTemplateUrl(entry.template, {
            limit: getInitialPageLimit(entry.template),
          }),
          `${label} feed validation`
        );
        if (looksLikeFeedResponse(page)) {
          const pageScore = scoreValidatedFeedPage(page, options);
          if (
            options?.mode === "cameos" &&
            pageScore <= 0 &&
            !isExplicitCameoCandidate(entry.rawUrl)
          ) {
            continue;
          }
          const validatedScore = entry.score + pageScore;
          if (!bestMatch || validatedScore > bestMatch.score) {
            bestMatch = {
              pageScore,
              score: validatedScore,
              template: entry.template,
            };
          }
        }
      } catch (error) {
        lastError = error;
      }
    }

    if (bestMatch) {
      return bestMatch.template;
    }

    if (explicitFallback) {
      return explicitFallback.template;
    }

    if (lastError) {
      throw lastError;
    }
    throw new Error(`Could not validate the ${label.toLowerCase()} feed endpoint on this page.`);
  }

  function buildTemplateUrl(template, options) {
    const url = new URL(template.pathname, template.origin || location.origin);
    const params = new URLSearchParams(template.params || "");
    if (options && Number.isFinite(options.limit) && options.limit > 0) {
      params.set("limit", String(options.limit));
    }
    if (options && options.cursor) {
      params.set("cursor", options.cursor);
    } else {
      params.delete("cursor");
    }
    const query = params.toString();
    url.search = query ? `?${query}` : "";
    return url.toString();
  }

  function cloneTemplateWithParams(template, overrides) {
    const params = new URLSearchParams(template?.params || "");
    for (const [key, value] of Object.entries(overrides || {})) {
      if (value == null || value === "") {
        params.delete(key);
      } else {
        params.set(key, String(value));
      }
    }
    params.delete("cursor");
    return {
      origin: template?.origin || location.origin,
      pathname: template?.pathname || "",
      params,
    };
  }

  function getInitialPageLimit(template) {
    return DEFAULT_PAGE_LIMIT;
  }

  function getAdaptivePageLimits(pageLimit) {
    const normalized = Number(pageLimit);
    if (!Number.isFinite(normalized) || normalized <= 0) {
      return [DEFAULT_PAGE_LIMIT, SHORT_PAGE_RETRY_LIMIT, EMPTY_PAGE_RETRY_LIMIT, MIN_PAGE_RETRY_LIMIT];
    }
    const limits = [normalized];
    for (const candidate of [SHORT_PAGE_RETRY_LIMIT, EMPTY_PAGE_RETRY_LIMIT, MIN_PAGE_RETRY_LIMIT]) {
      if (candidate > 0 && candidate < limits[limits.length - 1]) {
        limits.push(candidate);
      }
    }
    return limits;
  }

  function getPersistentPageLimit(currentPageLimit, selectedPageLimit) {
    const current = Number(currentPageLimit);
    const selected = Number(selectedPageLimit);
    if (!Number.isFinite(current) || !Number.isFinite(selected)) {
      return currentPageLimit;
    }
    if (current > SHORT_PAGE_RETRY_LIMIT && selected < current) {
      return SHORT_PAGE_RETRY_LIMIT;
    }
    return current;
  }

  function extractItems(data) {
    if (Array.isArray(data?.items)) return data.items;
    if (Array.isArray(data?.posts)) return data.posts;
    if (Array.isArray(data?.drafts)) return data.drafts;
    if (Array.isArray(data?.results)) return data.results;
    if (Array.isArray(data?.generations)) return data.generations;
    return [];
  }

  function extractCursor(data) {
    const candidates = [
      data?.cursor,
      data?.next_cursor,
      data?.nextCursor,
      data?.pagination?.cursor,
      data?.pagination?.next_cursor,
      data?.pagination?.nextCursor,
    ];
    return candidates.find(function (value) {
      return typeof value === "string" && value;
    }) || "";
  }

  function extractCountHint(data, fallback) {
    const candidates = [
      fallback,
      data?.total_count,
      data?.totalCount,
      data?.count,
      data?.draft_count,
      data?.draftCount,
      data?.post_count,
      data?.postCount,
      data?.cameo_count,
      data?.cameoCount,
      data?.profile?.post_count,
      data?.profile?.postCount,
      data?.profile?.draft_count,
      data?.profile?.draftCount,
      data?.profile?.cameo_count,
      data?.profile?.cameoCount,
    ];
    for (const candidate of candidates) {
      const value = Number(candidate);
      if (Number.isFinite(value) && value >= 0) {
        return value;
      }
    }
    return null;
  }

  function extractRecord(item) {
    if (item?.post && typeof item.post === "object") return item.post;
    if (item?.draft && typeof item.draft === "object") return item.draft;
    if (item?.generation && typeof item.generation === "object") return item.generation;
    return item;
  }

  function extractOwnerUsername(record, item, fallback) {
    const candidates = [
      record?.profile?.username,
      item?.profile?.username,
      record?.owner_profile?.username,
      item?.owner_profile?.username,
      fallback,
    ];
    for (const candidate of candidates) {
      const clean = String(candidate || "").trim().replace(/^@/, "").toLowerCase();
      if (clean) return clean;
    }
    return "";
  }

  function extractRecordId(record, item, index) {
    const candidates = [
      record?.id,
      record?.post_id,
      record?.generation_id,
      item?.id,
      item?.post_id,
    ];
    for (const candidate of candidates) {
      const clean = normalizeText(candidate);
      if (clean) return clean;
    }
    return `item-${index + 1}`;
  }

  function extractStableItemKey(record, item, index) {
    const explicitId = extractRecordId(record, item, index);
    if (!/^item-\d+$/i.test(explicitId)) {
      return explicitId;
    }

    const permalink = normalizeText(record?.permalink || item?.permalink);
    if (permalink) {
      return `permalink:${permalink}`;
    }

    const videoUrl = core.findDownloadableVideoUrl(record) || core.findDownloadableVideoUrl(item);
    if (videoUrl) {
      return `video:${videoUrl}`;
    }

    const text = extractRecordText(record, item);
    const timestamp = extractRecordTimestamp(record, item);
    if (text || timestamp) {
      return `meta:${timestamp}:${text}`;
    }

    return explicitId;
  }

  function extractRecordText(record, item) {
    const candidates = [
      record?.text,
      record?.caption,
      record?.prompt,
      record?.title,
      item?.text,
      item?.caption,
      item?.prompt,
      item?.title,
    ];
    for (const candidate of candidates) {
      const clean = normalizeText(candidate);
      if (clean) return clean;
    }
    return "";
  }

  function extractRecordTimestamp(record, item) {
    const candidates = [
      record?.posted_at,
      record?.created_at,
      record?.updated_at,
      item?.posted_at,
      item?.created_at,
      item?.updated_at,
    ];
    for (const candidate of candidates) {
      const value = Number(candidate);
      if (Number.isFinite(value) && value > 0) {
        return value;
      }
    }
    return 0;
  }

  function buildPermalink(record, id, mode) {
    if (record?.permalink) return record.permalink;
    const cleanId = encodeURIComponent(id);
    if (mode === "drafts" || /^gen_/i.test(id)) {
      return `${location.origin}/d/${cleanId}`;
    }
    return `${location.origin}/p/${cleanId}`;
  }

  function buildDownloadFilename(entry, folderPath, index) {
    const extension = core.inferVideoExtension(entry.videoUrl, location.origin);
    const postedDate = entry.postedAt
      ? new Date(entry.postedAt * 1000).toISOString().slice(0, 10)
      : "undated";
    const ownerPart = sanitizeFilenameSegment(entry.ownerUsername || "sora", 24) || "sora";
    const textPart = sanitizeFilenameSegment(entry.text, 42);
    const idPart = sanitizeFilenameSegment(entry.id, 48) || `video-${index + 1}`;
    const prefix = String(index + 1).padStart(4, "0");
    const fileName = [prefix, ownerPart, postedDate, idPart].concat(textPart ? [textPart] : []).join("_") + extension;
    return folderPath ? `${folderPath}/${fileName}` : fileName;
  }

  function normalizeDownloadEntry(item, options) {
    const record = extractRecord(item);
    const id = extractRecordId(record, item, options.index);
    const videoUrl = core.findDownloadableVideoUrl(record) || core.findDownloadableVideoUrl(item);
    if (!videoUrl) {
      return null;
    }
    return {
      id,
      videoUrl,
      permalink: buildPermalink(record, id, options.mode),
      postedAt: extractRecordTimestamp(record, item),
      text: extractRecordText(record, item),
      ownerUsername: extractOwnerUsername(record, item, options.ownerUsername),
    };
  }

  async function scanDownloadFeed(template, options) {
    let pageLimit = getInitialPageLimit(template);
    const seenItemKeys = new Set();
    const seenVideoIds = new Set();
    const videos = [];
    const usedPageLimits = new Set([pageLimit]);
    let totalItemsSeen = 0;
    let pageCount = 0;
    let totalEstimate = Number.isFinite(options.totalEstimate) ? options.totalEstimate : null;
    let previousItemsSeen = -1;
    let scanPassCount = 0;

    while (scanPassCount < MAX_SCAN_PASSES) {
      scanPassCount += 1;
      let cursor = "";
      let emptyPages = 0;
      let passPageLimit = pageLimit;
      const seenCursors = new Set();

      while (pageCount < MAX_SCAN_PAGES) {
        pageCount += 1;
        const adaptiveLimits = getAdaptivePageLimits(passPageLimit);
        let selected = null;

        for (const attemptLimit of adaptiveLimits) {
          const pageUrl = buildTemplateUrl(template, {
            cursor,
            limit: attemptLimit,
          });
          const page = await fetchJson(pageUrl, `${options.kindLabel} page`);
          const items = extractItems(page);
          const nextCursor = extractCursor(page);
          const countHint = extractCountHint(page, totalEstimate);
          if (Number.isFinite(countHint)) {
            totalEstimate = countHint;
          }
          usedPageLimits.add(attemptLimit);
          const attempt = {
            items,
            nextCursor,
            page,
            activePageLimit: attemptLimit,
          };
          if (!selected || items.length > selected.items.length) {
            selected = attempt;
          }
          if (items.length >= attemptLimit) {
            selected = attempt;
            break;
          }
        }

        const items = selected?.items || [];
        const nextCursor = selected?.nextCursor || "";
        const activePageLimit = selected?.activePageLimit || passPageLimit;
        const persistentPageLimit = getPersistentPageLimit(passPageLimit, activePageLimit);
        if (persistentPageLimit !== passPageLimit) {
          passPageLimit = persistentPageLimit;
        }

        if (items.length === 0) {
          emptyPages += 1;
          if (typeof options.onProgress === "function") {
            await options.onProgress({
              stage: "scanning",
              pageCount,
              postsScanned: totalItemsSeen,
              videosFound: videos.length,
              activePageLimit,
              totalEstimate,
              emptyPages,
            });
          }
          if (nextCursor && !seenCursors.has(nextCursor) && emptyPages < MAX_EMPTY_PAGES) {
            seenCursors.add(nextCursor);
            cursor = nextCursor;
            continue;
          }
          break;
        }

        emptyPages = 0;
        for (const item of items) {
          const record = extractRecord(item);
          const itemKey = extractStableItemKey(record, item, totalItemsSeen);
          if (seenItemKeys.has(itemKey)) {
            continue;
          }
          seenItemKeys.add(itemKey);
          totalItemsSeen += 1;
          const queueIndex = videos.length;
          const entry = normalizeDownloadEntry(item, {
            index: queueIndex,
            mode: options.mode,
            ownerUsername: options.ownerUsername,
          });
          if (!entry || seenVideoIds.has(entry.id)) {
            continue;
          }
          seenVideoIds.add(entry.id);
          entry.queueIndex = queueIndex;
          videos.push(entry);
          if (typeof options.onEntry === "function") {
            await options.onEntry(entry);
          }
        }

        if (typeof options.onProgress === "function") {
          await options.onProgress({
            stage: "scanning",
            pageCount,
            postsScanned: totalItemsSeen,
            videosFound: videos.length,
            activePageLimit,
            totalEstimate,
            emptyPages,
          });
        }

        if (!nextCursor || seenCursors.has(nextCursor)) {
          break;
        }
        seenCursors.add(nextCursor);
        cursor = nextCursor;
      }

      pageLimit = passPageLimit;
      if (!Number.isFinite(totalEstimate) || totalEstimate === null) {
        break;
      }
      if (totalItemsSeen >= totalEstimate || totalItemsSeen <= previousItemsSeen) {
        break;
      }
      previousItemsSeen = totalItemsSeen;
      await sleep(500 * scanPassCount);
    }

    return {
      videos,
      pageCount,
      totalItemsSeen,
      totalEstimate,
      usedPageLimits: Array.from(usedPageLimits),
      scanPassCount,
    };
  }

  async function ensureDirectoryPath(rootHandle, folderPath) {
    const segments = String(folderPath || "")
      .split("/")
      .map((segment) => segment.trim())
      .filter(Boolean);
    let currentHandle = rootHandle;
    for (const segment of segments) {
      currentHandle = await currentHandle.getDirectoryHandle(segment, { create: true });
    }
    return currentHandle;
  }

  function splitFilename(filename) {
    const match = String(filename || "").match(/^(.*?)(\.[^./]+)?$/);
    return {
      stem: match?.[1] || "download",
      extension: match?.[2] || "",
    };
  }

  async function getUniqueFileHandle(targetHandle, filename) {
    const parts = splitFilename(filename);
    let attempt = 0;
    while (attempt < 5000) {
      const candidate = attempt === 0
        ? filename
        : `${parts.stem} (${attempt})${parts.extension}`;
      try {
        await targetHandle.getFileHandle(candidate);
        attempt += 1;
      } catch (error) {
        if (error?.name === "NotFoundError") {
          return targetHandle.getFileHandle(candidate, { create: true });
        }
        throw error;
      }
    }
    throw new Error(`Could not create a unique file name for ${filename}.`);
  }

  async function writeResponseToFile(response, writable, signal) {
    if (response.body && writable) {
      await response.body.pipeTo(writable, signal ? { signal } : undefined);
      return;
    }
    const blob = await response.blob();
    if (signal?.aborted) {
      throw signal.reason || new Error("Download cancelled.");
    }
    await writable.write(blob);
    await writable.close();
  }

  function buildStreamingOverlay(kindLabel, scanProgress, saveProgress, ownerUsername) {
    const currentFile = saveProgress.currentFile || "";
    return {
      eyebrow: kindLabel,
      title: `Scanning and saving ${kindLabel.toLowerCase()}`,
      body: "Files save directly into the folder you picked while the scanner keeps walking the feed.",
      lines: [
        ownerUsername ? `Profile: @${ownerUsername}` : "",
        `Pages scanned: ${formatCount(scanProgress.pageCount || 0)}`,
        `Items seen: ${formatCount(scanProgress.postsScanned || 0)}`,
        `Videos found: ${formatCount(scanProgress.videosFound || saveProgress.discovered || 0)}`,
        `Saved: ${formatCount(saveProgress.succeeded || 0)}`,
        `Failed: ${formatCount(saveProgress.failed || 0)}`,
        `Active downloads: ${formatCount(saveProgress.active || 0)}`,
        `Queued / pending: ${formatCount(saveProgress.pending || 0)}`,
        Number.isFinite(scanProgress.activePageLimit)
          ? `Current page size: ${formatCount(scanProgress.activePageLimit)}`
          : "",
        scanProgress.totalEstimate != null
          ? `Estimated total: ${formatCount(scanProgress.totalEstimate)}`
          : "",
        currentFile ? `Current file: ${currentFile}` : "",
      ].filter(Boolean),
    };
  }

  function buildPreparingOverlay(kindLabel, ownerUsername, totalEstimate) {
    return {
      eyebrow: kindLabel,
      title: `Preparing ${kindLabel.toLowerCase()} scan`,
      body: "Resolving the feed and warming up the first page before downloads start streaming into your folder.",
      lines: [
        ownerUsername ? `Profile: @${ownerUsername}` : "",
        Number.isFinite(totalEstimate)
          ? `Estimated total: ${formatCount(totalEstimate)}`
          : "",
        "This should switch into live scan/save progress as soon as the feed is resolved.",
      ].filter(Boolean),
    };
  }

  function createEmptySaveProgress() {
    return {
      discovered: 0,
      completed: 0,
      succeeded: 0,
      failed: 0,
      active: 0,
      pending: 0,
      currentFile: "",
    };
  }

  function createFolderSaveSession(options) {
    const signal = options.abortController?.signal || null;
    const pending = [];
    const failures = [];
    const workerCount = core.getLocalSaveWorkerCount(options.totalEstimate);
    const stats = {
      discovered: 0,
      completed: 0,
      succeeded: 0,
      failed: 0,
      active: 0,
      pending: 0,
      currentFile: "",
      workerCount,
    };
    let closed = false;
    const waitResolvers = [];
    let targetHandlePromise = null;

    function throwIfAborted() {
      if (signal?.aborted) {
        throw signal.reason || new Error("Download cancelled.");
      }
    }

    function wakeWorkers(count) {
      let remaining = Number.isFinite(count) ? count : waitResolvers.length;
      while (remaining > 0 && waitResolvers.length) {
        const resolve = waitResolvers.shift();
        resolve();
        remaining -= 1;
      }
    }

    async function emitProgress() {
      if (typeof options.onProgress === "function") {
        await options.onProgress({
          ...stats,
          failures: failures.slice(),
        });
      }
    }

    async function ensureTargetHandleOnce() {
      if (!targetHandlePromise) {
        targetHandlePromise = ensureDirectoryPath(options.rootHandle, options.folderPath);
      }
      return targetHandlePromise;
    }

    async function downloadEntry(entry) {
      const filename = buildDownloadFilename(entry, "", entry.queueIndex || 0);
      let lastError = null;

      for (let attempt = 1; attempt <= MAX_LOCAL_SAVE_ATTEMPTS; attempt += 1) {
        let writable = null;
        try {
          throwIfAborted();
          const response = await fetch(entry.videoUrl, {
            credentials: "same-origin",
            cache: "no-store",
            signal: signal || undefined,
          });
          if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
          }
          const targetHandle = await ensureTargetHandleOnce();
          const fileHandle = await getUniqueFileHandle(targetHandle, filename);
          writable = await fileHandle.createWritable();
          await writeResponseToFile(response, writable, signal);
          return { ok: true, filename };
        } catch (error) {
          lastError = error;
          if (writable) {
            try {
              await writable.abort();
            } catch (_) {}
          }
          throwIfAborted();
          if (attempt < MAX_LOCAL_SAVE_ATTEMPTS) {
            await sleep(core.buildRetryDelayMs(attempt));
            continue;
          }
        }
      }

      return {
        ok: false,
        filename,
        error: sanitizeDownloadError(lastError?.message || lastError),
      };
    }

    async function nextEntry() {
      while (true) {
        throwIfAborted();
        if (pending.length) {
          const value = pending.shift();
          stats.pending = pending.length;
          return value;
        }
        if (closed) {
          return null;
        }
        await new Promise(function (resolve) {
          waitResolvers.push(resolve);
        });
      }
    }

    async function runWorker(workerId) {
      while (true) {
        const entry = await nextEntry();
        if (!entry) return;
        const filename = buildDownloadFilename(entry, "", entry.queueIndex || 0);
        stats.active += 1;
        stats.currentFile = `worker ${workerId}: ${filename}`;
        await emitProgress();
        let result = null;
        try {
          result = await downloadEntry(entry);
        } finally {
          stats.active -= 1;
          stats.completed += 1;
          stats.currentFile = filename;
        }

        if (result?.ok) {
          stats.succeeded += 1;
        } else {
          stats.failed += 1;
          failures.push(`${entry.id}: ${sanitizeDownloadError(result?.error || "Download failed")}`);
        }
        await emitProgress();
      }
    }

    const workerPromises = Array.from({ length: workerCount }, function (_, index) {
      return runWorker(index + 1);
    });

    return {
      async enqueue(entry) {
        throwIfAborted();
        pending.push(entry);
        stats.discovered += 1;
        stats.pending = pending.length;
        await emitProgress();
        wakeWorkers(1);
      },
      async close() {
        closed = true;
        wakeWorkers();
        const settled = await Promise.allSettled(workerPromises);
        const rejected = settled.find((item) => item.status === "rejected");
        if (rejected) {
          throw rejected.reason;
        }
        return {
          ...stats,
          failures,
        };
      },
      abort(reason) {
        if (signal?.aborted) return;
        options.abortController?.abort(reason || new Error("Download cancelled."));
        closed = true;
        wakeWorkers();
      },
    };
  }

  function buildFolderPath(route, mode, ownerUsername) {
    const safeOwner = sanitizeFilenameSegment(ownerUsername || route.username || "self", 32) || "self";
    if (mode === "drafts") {
      if (route.kind === "profile-drafts") {
        return `Watermark-Free Sora/profile-${safeOwner}/drafts`;
      }
      if (route.search && route.search.includes("allFeaturingMe")) {
        return "Watermark-Free Sora/drafts/all-featuring-me";
      }
      return "Watermark-Free Sora/drafts";
    }
    if (mode === "cameos") {
      return `Watermark-Free Sora/profile-${safeOwner}/cameos`;
    }
    return `Watermark-Free Sora/profile-${safeOwner}/posts`;
  }

  async function discoverDraftTemplate(route) {
    const matcher = /^https:\/\/sora\.chatgpt\.com\/backend\/project_y\/.*draft/i;
    const candidates = listRouteResourceCandidates(matcher, window);
    const discovered = await discoverResourceFromIframe({
      pageUrl: location.href,
      matcher,
    });
    return resolveFeedTemplateFromCandidates(
      candidates.concat(discovered || []),
      route.search.includes("allFeaturingMe") ? "all-featuring-me drafts" : "drafts"
    );
  }

  async function discoverCameoTemplate(route, ownerUsername, profile) {
    const derivedCandidates = [];
    const seenDerived = new Set();
    function addDerivedCandidate(rawUrl) {
      try {
        const baseTemplate = buildTemplateFromObservedUrl(rawUrl);
        const cameoTemplate = cloneTemplateWithParams(baseTemplate, {
          cut: "appearances",
        });
        const candidateUrl = buildTemplateUrl(cameoTemplate, {
          limit: getInitialPageLimit(cameoTemplate),
        });
        if (seenDerived.has(candidateUrl)) {
          return;
        }
        seenDerived.add(candidateUrl);
        derivedCandidates.push(candidateUrl);
      } catch (_) {}
    }

    if (route?.isSelf) {
      const selfCameoTemplate = cloneTemplateWithParams(buildSelfProfileFeedTemplate(), {
        cut: "appearances",
      });
      const selfCandidateUrl = buildTemplateUrl(selfCameoTemplate, {
        limit: getInitialPageLimit(selfCameoTemplate),
      });
      if (!seenDerived.has(selfCandidateUrl)) {
        seenDerived.add(selfCandidateUrl);
        derivedCandidates.push(selfCandidateUrl);
      }
    }

    const currentProfileFeedMatcher = /^https:\/\/sora\.chatgpt\.com\/backend\/project_y\/profile_feed\/[^/?#]+/i;
    for (const rawUrl of listRouteResourceCandidates(currentProfileFeedMatcher, window)) {
      addDerivedCandidate(rawUrl);
    }

    if (profile?.user_id) {
      const baseTemplate = buildProfileFeedTemplate(profile.user_id);
      const cameoTemplate = cloneTemplateWithParams(baseTemplate, {
        cut: "appearances",
      });
      const candidateUrl = buildTemplateUrl(cameoTemplate, {
        limit: getInitialPageLimit(cameoTemplate),
      });
      if (!seenDerived.has(candidateUrl)) {
        seenDerived.add(candidateUrl);
        derivedCandidates.push(candidateUrl);
      }
    }

    if (derivedCandidates.length) {
      try {
        return await resolveFeedTemplateFromCandidates(derivedCandidates, "cameos", {
          mode: "cameos",
          ownerUsername,
        });
      } catch (_) {}
    }

    const tabTriggeredMatcher = /^https:\/\/sora\.chatgpt\.com\/backend\/project_y\/profile_feed\/[^/?#]+.*(?:[?&]cut=appearances)\b/i;
    const fallbackMatcher = /^https:\/\/sora\.chatgpt\.com\/backend\/project_y\/profile_feed\/[^/?#]+.*(?:[?&]cut=appearances)\b/i;
    const discovered = await discoverResourceFromIframe({
      pageUrl: location.href,
      matcher: tabTriggeredMatcher,
      clickMatcher: CAMEO_TAB_RE,
    });
    if (discovered.length) {
      try {
        return await resolveFeedTemplateFromCandidates(discovered, "cameos", {
          mode: "cameos",
          ownerUsername,
        });
      } catch (_) {}
    }
    const candidates = listRouteResourceCandidates(fallbackMatcher, window);
    return resolveFeedTemplateFromCandidates(candidates.concat(discovered || []), "cameos", {
      mode: "cameos",
      ownerUsername,
    });
  }

  async function discoverProfilePostsContext(route, profile) {
    const matcher = /^https:\/\/sora\.chatgpt\.com\/backend\/project_y\/profile_feed\/[^/?#]+/i;
    const candidates = listRouteResourceCandidates(matcher, window);
    const discovered = await discoverResourceFromIframe({
      pageUrl: location.href,
      matcher,
    });
    const urls = candidates.concat(discovered || []);
    if (urls.length) {
      try {
        return {
          template: await resolveFeedTemplateFromCandidates(urls, "profile posts"),
          userId: profile?.user_id || urls.map((rawUrl) => core.extractProfileFeedUserId(rawUrl, location.origin)).find(Boolean) || "",
        };
      } catch (_) {}
    }
    if (route?.isSelf) {
      return {
        template: buildSelfProfileFeedTemplate(),
        userId: "me",
      };
    }
    if (profile?.user_id) {
      return {
        template: buildProfileFeedTemplate(profile.user_id),
        userId: profile.user_id,
      };
    }
    throw new Error("Could not resolve the profile feed for this page.");
  }

  async function runDownloadAction(actionId) {
    const route = getRouteContext();
    if (state.downloadAbortController) {
      state.downloadAbortController.abort(new Error("A newer download run replaced this one."));
    }
    const abortController = new AbortController();
    state.downloadAbortController = abortController;
    setBusyAction(actionId);

    try {
      if (actionId === "download-drafts") {
        const draftCount = extractTabCount(DRAFT_TAB_RE) || null;
        const rootHandle = await requestDownloadRoot("drafts", draftCount);
        if (!rootHandle) {
          finishRunOverlay({
            title: "Download cancelled",
            body: "No folder was selected.",
            lines: [],
          });
          return;
        }
        const ownerUsername = route.username || inferSelfUsernameFromDom(document);
        updateRunOverlay(buildPreparingOverlay("Drafts", ownerUsername, draftCount));
        const template = await discoverDraftTemplate(route);
        const folderPath = buildFolderPath(route, "drafts", ownerUsername);
        const scanProgress = {
          pageCount: 0,
          postsScanned: 0,
          videosFound: 0,
          activePageLimit: null,
          totalEstimate: draftCount,
        };
        let latestSaveProgress = createEmptySaveProgress();
        const saveSession = createFolderSaveSession({
          abortController,
          rootHandle,
          folderPath,
          totalEstimate: draftCount,
          onProgress: async function (saveProgress) {
            latestSaveProgress = saveProgress;
            updateRunOverlay(buildStreamingOverlay("Drafts", scanProgress, latestSaveProgress, ownerUsername));
          },
        });

        const collection = await scanDownloadFeed(template, {
          kindLabel: "Drafts",
          mode: "drafts",
          ownerUsername,
          totalEstimate: draftCount,
          onEntry: async function (entry) {
            await saveSession.enqueue(entry);
          },
          onProgress: async function (progress) {
            Object.assign(scanProgress, progress);
            updateRunOverlay(buildStreamingOverlay("Drafts", scanProgress, latestSaveProgress, ownerUsername));
          },
        });
        const saveSummary = await saveSession.close();

        if (!collection.videos.length) {
          finishRunOverlay({
            title: "No downloadable drafts found",
            body: "The page did not expose any draft videos with downloadable assets.",
            lines: [
              `Pages scanned: ${formatCount(collection.pageCount)}`,
              `Items seen: ${formatCount(collection.totalItemsSeen)}`,
            ],
          });
          return;
        }
        finishRunOverlay({
          eyebrow: "Drafts",
          title: "Draft downloads saved",
          body: `Saved ${formatCount(saveSummary.succeeded)} draft videos into the folder you picked.`,
          lines: [
            `Pages scanned: ${formatCount(collection.pageCount)}`,
            `Items seen: ${formatCount(collection.totalItemsSeen)}`,
            `Videos found: ${formatCount(collection.videos.length)}`,
            `Saved: ${formatCount(saveSummary.succeeded)}`,
            saveSummary.failures.length
              ? `Failures: ${formatCount(saveSummary.failures.length)}`
              : "Failures: 0",
          ].concat(saveSummary.failures.slice(0, 8)),
        });
        return;
      }

      if (actionId === "download-posts" || actionId === "download-cameos") {
        const isCameos = actionId === "download-cameos";
        const initialOwner = route.username || inferSelfUsernameFromDom(document) || "self";
        const profile = await resolveProfileForRoute(route).catch(function () {
          return null;
        });
        const ownerUsername = profile?.username || initialOwner;
        const initialEstimate = isCameos
          ? extractTabCount(CAMEO_TAB_RE) || Number(profile?.cameo_count) || null
          : extractTabCount(POSTS_TAB_RE) || Number(profile?.post_count) || null;
        const rootHandle = await requestDownloadRoot(
          isCameos ? "cameos" : "posts",
          initialEstimate
        );
        if (!rootHandle) {
          finishRunOverlay({
            title: "Download cancelled",
            body: "No folder was selected.",
            lines: [],
          });
          return;
        }
        const totalEstimate = isCameos
          ? extractTabCount(CAMEO_TAB_RE) || Number(profile?.cameo_count) || initialEstimate
          : extractTabCount(POSTS_TAB_RE) || Number(profile?.post_count) || initialEstimate;
        updateRunOverlay(buildPreparingOverlay(isCameos ? "Cameos" : "Posts", ownerUsername, totalEstimate));

        const profilePostsContext = isCameos
          ? null
          : await discoverProfilePostsContext(route, profile);
        const template = isCameos
          ? await discoverCameoTemplate(route, ownerUsername, profile)
          : profilePostsContext.template;
        const folderPath = buildFolderPath(route, isCameos ? "cameos" : "posts", ownerUsername);
        const scanProgress = {
          pageCount: 0,
          postsScanned: 0,
          videosFound: 0,
          activePageLimit: null,
          totalEstimate,
        };
        let latestSaveProgress = createEmptySaveProgress();
        const saveSession = createFolderSaveSession({
          abortController,
          rootHandle,
          folderPath,
          totalEstimate,
          onProgress: async function (saveProgress) {
            latestSaveProgress = saveProgress;
            updateRunOverlay(
              buildStreamingOverlay(isCameos ? "Cameos" : "Posts", scanProgress, latestSaveProgress, ownerUsername)
            );
          },
        });
        const collection = await scanDownloadFeed(template, {
          kindLabel: isCameos ? "Cameos" : "Posts",
          mode: isCameos ? "cameos" : "posts",
          ownerUsername,
          totalEstimate,
          onEntry: async function (entry) {
            await saveSession.enqueue(entry);
          },
          onProgress: async function (progress) {
            Object.assign(scanProgress, progress);
            updateRunOverlay(
              buildStreamingOverlay(isCameos ? "Cameos" : "Posts", scanProgress, latestSaveProgress, ownerUsername)
            );
          },
        });
        const saveSummary = await saveSession.close();

        if (!collection.videos.length) {
          finishRunOverlay({
            eyebrow: isCameos ? "Cameos" : "Posts",
            title: "No downloadable videos found",
            body: "The feed scanned successfully, but none of the items exposed downloadable video assets.",
            lines: [
              `Pages scanned: ${formatCount(collection.pageCount)}`,
              `Items seen: ${formatCount(collection.totalItemsSeen)}`,
            ],
          });
          return;
        }
        finishRunOverlay({
          eyebrow: isCameos ? "Cameos" : "Posts",
          title: isCameos ? "Cameo downloads saved" : "Post downloads saved",
          body: `Saved ${formatCount(saveSummary.succeeded)} videos for @${ownerUsername || "unknown"}.`,
          lines: [
            `Pages scanned: ${formatCount(collection.pageCount)}`,
            `Items seen: ${formatCount(collection.totalItemsSeen)}`,
            `Videos found: ${formatCount(collection.videos.length)}`,
            `Saved: ${formatCount(saveSummary.succeeded)}`,
            saveSummary.failures.length
              ? `Failures: ${formatCount(saveSummary.failures.length)}`
              : "Failures: 0",
          ].concat(saveSummary.failures.slice(0, 8)),
        });
        return;
      }

      throw new Error(`Unsupported action: ${actionId}`);
    } catch (error) {
      if (abortController.signal.aborted && state.downloadAbortController !== abortController) {
        return;
      }
      if (abortController && !abortController.signal.aborted) {
        abortController.abort(error);
      }
      finishRunOverlay({
        title: "Download failed",
        body: sanitizeDownloadError(error?.message || error),
        lines: [],
      });
    } finally {
      if (state.downloadAbortController === abortController) {
        state.downloadAbortController = null;
      }
      setBusyAction("");
    }
  }

  function getRouteButtons(route) {
    return core.getRouteButtons(route, {
      hasCameos: Boolean(findTabElement(CAMEO_TAB_RE, document)),
    });
  }

  function renderRouteActions() {
    ensureShell();
    const route = getRouteContext();
    const buttons = getRouteButtons(route);
    const nextKey = `${route.key}:${buttons.map((button) => button.id).join(",")}:${state.activeActionId}`;
    if (nextKey === state.routeButtonsKey) {
      return;
    }
    state.routeButtonsKey = nextKey;

    if (!buttons.length) {
      state.actionsEl.innerHTML = "";
      return;
    }

    state.actionsEl.innerHTML = `
      <div class="wfs-stack" aria-label="Watermark-Free Sora bulk download actions">
        ${buttons.map(function (button) {
          const busy = state.activeActionId === button.id;
          return `
            <button
              type="button"
              class="wfs-button primary route"
              data-wfs-action="${button.id}"
              ${busy ? "disabled" : ""}
              title="${escapeHtml(button.description)}"
            >${escapeHtml(busy ? "Working…" : button.label)}</button>
          `;
        }).join("")}
      </div>
    `;

    Array.from(state.actionsEl.querySelectorAll("[data-wfs-action]")).forEach(function (node) {
      node.addEventListener("click", function () {
        const actionId = node.getAttribute("data-wfs-action");
        if (!actionId || state.activeActionId) return;
        runDownloadAction(actionId);
      });
    });
  }

  function refreshUiForRoute() {
    const nextUrl = location.href;
    if (nextUrl !== state.currentUrl) {
      state.currentUrl = nextUrl;
      state.routeChangedAt = performance.now();
      state.routeButtonsKey = "";
    }
    renderRouteActions();
  }

  ensureShell();
  ensurePageFetchBridge().catch(function () {});
  refreshSetupState().catch(function () {
    setSetupIdle();
  });
  renderRouteActions();

  chrome.storage.onChanged.addListener(function (changes, areaName) {
    if (areaName !== "local") return;
    if (!Object.prototype.hasOwnProperty.call(changes, "androidToken")) return;
    if (changes.androidToken.newValue) {
      setSetupDone();
    } else {
      setSetupIdle();
    }
  });

  const observer = new MutationObserver(function () {
    window.clearTimeout(observer._timer);
    observer._timer = window.setTimeout(refreshUiForRoute, 150);
  });
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
  });

  window.setInterval(function () {
    refreshUiForRoute();
  }, ROUTE_POLL_MS);
})();
