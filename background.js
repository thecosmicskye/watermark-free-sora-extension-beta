/**
 * Background service worker — manages token injection, file watcher,
 * and auth proxy startup via native messaging.
 *
 * Token sources:
 *   - Auth proxy (curl_cffi with Android TLS, saves to token.json)
 *   - Native messaging file watcher (push from ~/.config/sora-spoof/token.json)
 *   - Manual set/clear via popup
 *   - Refresh via the official local helper
 */

const AUTH_RULE_ID = 100;
const NATIVE_HOST = "ai.cosmi.sora_watermark_free.v1";
const AUTH_POPUP_WIDTH = 430;
const AUTH_POPUP_HEIGHT = 820;
const TOKEN_REFRESH_ALARM = "tokenRefresh";
const LICENSE_REFRESH_ALARM = "licenseRefresh";
const TOKEN_REFRESH_SKEW_MS = 10 * 60 * 1000;
const SETUP_WINDOW_WIDTH = 440;
const SETUP_WINDOW_HEIGHT = 900;
const SETUP_PAGE_URL = "https://www.skye.page/watermark-free-sora";
const LICENSE_STATUS_KEY = "licenseStatus";
const LICENSE_DEFAULTS = {
  enforceLicense: false,
  product: "watermark-free-sora",
  apiBaseUrl: "",
  getLicenseUrl: "",
  leasePublicKeyPem: "",
  refreshSkewSeconds: 21600,
};

let licenseConfigPromise = null;
let licenseKeyCache = { pem: "", key: null };

function bytesFromBase64Url(input) {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const padding = "=".repeat((4 - (normalized.length % 4 || 4)) % 4);
  const binary = atob(normalized + padding);
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

function bytesFromBase64(input) {
  const normalized = input.replace(/\s+/g, "");
  const padding = "=".repeat((4 - (normalized.length % 4 || 4)) % 4);
  const binary = atob(normalized + padding);
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

function parsePemBody(pem) {
  return pem.replace(/-----BEGIN PUBLIC KEY-----/g, "")
    .replace(/-----END PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");
}

async function loadLicenseConfig() {
  if (!licenseConfigPromise) {
    licenseConfigPromise = fetch(chrome.runtime.getURL("license-config.json"))
      .then((resp) => (resp.ok ? resp.json() : {}))
      .catch(() => ({}))
      .then((raw) => ({
        ...LICENSE_DEFAULTS,
        ...(raw || {}),
      }));
  }
  return licenseConfigPromise;
}

async function importLicenseKey(config) {
  const pem = String(config?.leasePublicKeyPem || "").trim();
  if (!pem) return null;
  if (licenseKeyCache.pem === pem && licenseKeyCache.key) {
    return licenseKeyCache.key;
  }
  const key = await crypto.subtle.importKey(
    "spki",
    bytesFromBase64(parsePemBody(pem)),
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["verify"]
  );
  licenseKeyCache = { pem, key };
  return key;
}

function decodeLeaseClaims(lease) {
  if (!lease || lease.split(".").length !== 3) {
    return null;
  }
  try {
    const payload = lease.split(".")[1];
    return JSON.parse(new TextDecoder().decode(bytesFromBase64Url(payload)));
  } catch (_) {
    return null;
  }
}

async function verifyLease(config, lease) {
  if (!config?.enforceLicense) {
    return { valid: true, claims: null };
  }
  if (!lease) {
    return { valid: false, error: "No lease returned by the license server." };
  }
  const parts = lease.split(".");
  if (parts.length !== 3) {
    return { valid: false, error: "Malformed license lease." };
  }
  try {
    const key = await importLicenseKey(config);
    if (!key) {
      return { valid: false, error: "Missing public key in license-config.json." };
    }
    const signedBytes = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
    const signature = bytesFromBase64Url(parts[2]);
    const verified = await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      key,
      signature,
      signedBytes
    );
    if (!verified) {
      return { valid: false, error: "License lease signature verification failed." };
    }
    const claims = decodeLeaseClaims(lease);
    if (!claims) {
      return { valid: false, error: "License lease payload could not be decoded." };
    }
    if (claims.product && config.product && claims.product !== config.product) {
      return { valid: false, error: "License lease is for the wrong product." };
    }
    if (claims.exp && claims.exp * 1000 <= Date.now()) {
      return { valid: false, error: "License lease has expired." };
    }
    return { valid: true, claims };
  } catch (error) {
    return { valid: false, error: error?.message || String(error) };
  }
}

async function scheduleLicenseRefresh(status) {
  await chrome.alarms.clear(LICENSE_REFRESH_ALARM);
  if (!status?.enforced || !status?.valid || !status?.expiresAt) {
    return;
  }
  const config = await loadLicenseConfig();
  const skewMs = Math.max(5 * 60 * 1000, Number(config.refreshSkewSeconds || 21600) * 1000);
  const when = Math.max(Date.now() + 60 * 1000, status.expiresAt * 1000 - skewMs);
  chrome.alarms.create(LICENSE_REFRESH_ALARM, { when });
}

function licenseErrorMessage(status) {
  if (!status?.enforced) {
    return "";
  }
  if (!status?.configured) {
    return "Licensing is enabled but license-config.json is incomplete.";
  }
  if (status?.verificationError) {
    return status.verificationError;
  }
  switch (status?.reason) {
    case "not_activated":
      return "Enter a license code before using the Android bridge.";
    case "expired":
      return "The current license lease expired. Refresh it or activate again.";
    case "not_configured":
      return "Licensing is enabled but this build is missing worker configuration.";
    default:
      return "A valid license is required before the Android bridge can run.";
  }
}

async function materializeLicenseStatus(nativeStatus = null) {
  const config = await loadLicenseConfig();
  const base = nativeStatus || {};
  const status = {
    configured:
      Boolean(config.apiBaseUrl && config.leasePublicKeyPem && config.product),
    enforced: Boolean(config.enforceLicense),
    valid: !config.enforceLicense,
    reason: config.enforceLicense ? "not_activated" : "disabled",
    machineId: base.machineId || "",
    getLicenseUrl: base.getLicenseUrl || config.getLicenseUrl || "",
    license: base.license || {},
    leaseClaims: base.leaseClaims || null,
    expiresAt: base.expiresAt || null,
    needsRefresh: Boolean(base.needsRefresh),
    refreshTokenStored: Boolean(base.refreshTokenStored),
    verificationError: base.verificationError || "",
  };

  if (config.enforceLicense) {
    if (!status.configured) {
      status.reason = "not_configured";
    } else {
      const verification = await verifyLease(config, base.lease || "");
      status.valid = verification.valid;
      status.verificationError = verification.valid
        ? status.verificationError
        : verification.error || status.verificationError || "";
      status.leaseClaims = verification.claims || status.leaseClaims;
      status.expiresAt = verification.claims?.exp || status.expiresAt;
      status.reason = verification.valid ? (base.reason || "ok") : (base.reason || "expired");
    }
  }

  await chrome.storage.local.set({ [LICENSE_STATUS_KEY]: status });
  await scheduleLicenseRefresh(status);
  if (status.enforced && !status.valid) {
    await clearAccessTokenState({ preserveRefreshToken: true });
  }
  return status;
}

async function syncLicenseStatus({ forceRefresh = false } = {}) {
  const config = await loadLicenseConfig();
  if (!config.enforceLicense) {
    return materializeLicenseStatus({
      enforced: false,
      configured: true,
      reason: "disabled",
      getLicenseUrl: config.getLicenseUrl || "",
    });
  }

  const resp = await sendToNative({
    action: forceRefresh ? "refreshLicense" : "getLicenseStatus",
  });
  if (!resp || resp.error) {
    return materializeLicenseStatus({
      reason: "native_error",
      getLicenseUrl: config.getLicenseUrl || "",
      verificationError: resp?.error || "Native host unavailable.",
      enforced: true,
    });
  }
  const status = await materializeLicenseStatus(resp.status || {});
  if (!status.valid && resp?.error) {
    status.verificationError = resp.error;
    await chrome.storage.local.set({ [LICENSE_STATUS_KEY]: status });
  }
  return status;
}

async function ensureLicense({ forceRefresh = false } = {}) {
  const status = await syncLicenseStatus({ forceRefresh });
  if (!status.enforced || status.valid) {
    return { success: true, status };
  }
  return {
    success: false,
    error: licenseErrorMessage(status),
    status,
  };
}

async function scheduleTokenRefresh(tokenInfo) {
  await chrome.alarms.clear(TOKEN_REFRESH_ALARM);

  const { androidRefreshToken } = await chrome.storage.local.get(
    "androidRefreshToken"
  );
  if (!androidRefreshToken || !tokenInfo?.exp) {
    return;
  }

  const targetTime = tokenInfo.exp * 1000 - TOKEN_REFRESH_SKEW_MS;
  const when = Math.max(Date.now() + 60 * 1000, targetTime);
  chrome.alarms.create(TOKEN_REFRESH_ALARM, { when });
  console.log(
    "[spoof] Scheduled token refresh for",
    new Date(when).toISOString()
  );
}

async function removeAuthRule() {
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [AUTH_RULE_ID],
  });
}

async function clearAccessTokenState({ preserveRefreshToken = false } = {}) {
  await removeAuthRule();
  const removeKeys = ["androidToken", "tokenInfo"];
  if (!preserveRefreshToken) {
    removeKeys.push("androidRefreshToken");
  }
  await chrome.storage.local.remove(removeKeys);
  await chrome.alarms.clear(TOKEN_REFRESH_ALARM);
}

// ── Token management ──

async function setAndroidToken(token, refreshToken) {
  if (!token) {
    await clearAccessTokenState();
    console.log("[spoof] Authorization header rule removed");
    return;
  }

  const bearerValue = token.startsWith("Bearer ")
    ? token
    : `Bearer ${token}`;

  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [AUTH_RULE_ID],
    addRules: [
      {
        id: AUTH_RULE_ID,
        priority: 2,
        action: {
          type: "modifyHeaders",
          requestHeaders: [
            {
              header: "Authorization",
              operation: "set",
              value: bearerValue,
            },
          ],
        },
        condition: {
          urlFilter: "||sora.chatgpt.com/backend/",
          resourceTypes: ["xmlhttprequest", "other"],
        },
      },
    ],
  });

  const save = { androidToken: token };
  if (refreshToken) {
    save.androidRefreshToken = refreshToken;
  }

  try {
    const parts = token.split(".");
    const payload = JSON.parse(
      atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"))
    );
    save.tokenInfo = {
      clientId: payload.client_id,
      exp: payload.exp,
      userId: payload["https://api.openai.com/auth"]?.user_id,
      sessionId: payload.session_id,
      email: payload["https://api.openai.com/profile"]?.email,
    };
  } catch (_) {}

  if (!refreshToken) {
    await chrome.storage.local.remove("androidRefreshToken");
  }
  await chrome.storage.local.set(save);
  await scheduleTokenRefresh(save.tokenInfo);
  console.log("[spoof] Android token set — Authorization header active");
}

// ── Token refresh ──

async function refreshAccessToken() {
  const data = await chrome.storage.local.get("androidRefreshToken");
  if (!data.androidRefreshToken) {
    return { error: "No refresh token stored" };
  }

  const resp = await sendToNative({ action: "refreshToken" });
  if (!resp || resp.error || resp.success === false) {
    return { error: resp?.error || "Refresh failed" };
  }
  if (resp.token) {
    await setAndroidToken(resp.token, resp.refreshToken || data.androidRefreshToken);
  }
  return { success: true };
}

// ── Native messaging: send with reqId tracking ──

let pendingCallbacks = {};
let nextReqId = 1;
let authWindowId = null;

function sendToNative(msg) {
  return new Promise((resolve) => {
    if (!nativePort) {
      connectNativeHost();
      if (!nativePort) {
        resolve({
          error: "Native host not connected. Run: sora-native-host.py --setup",
        });
        return;
      }
    }
    const reqId = nextReqId++;
    msg._reqId = reqId;
    pendingCallbacks[reqId] = resolve;
    setTimeout(() => {
      if (pendingCallbacks[reqId]) {
        delete pendingCallbacks[reqId];
        resolve({ error: "Timed out waiting for native host" });
      }
    }, 30000);
    try {
      nativePort.postMessage(msg);
    } catch (err) {
      delete pendingCallbacks[reqId];
      resolve({ error: "Native messaging error: " + err.message });
    }
  });
}

function disconnectNativeHost() {
  if (!nativePort) return;
  try {
    nativePort.disconnect();
  } catch (_) {}
  nativePort = null;
}

function reconnectNativeHost() {
  disconnectNativeHost();
  connectNativeHost();
}

async function getHelperStatus() {
  const resp = await sendToNative({ action: "getLicenseStatus" });
  if (!resp || resp.error) {
    return {
      connected: false,
      error: resp?.error || "Native host not connected. Run: sora-native-host.py --setup",
    };
  }
  return {
    connected: true,
    status: resp.status || null,
  };
}

async function closeAuthWindow() {
  if (authWindowId == null) return;
  const windowId = authWindowId;
  authWindowId = null;
  try {
    await chrome.windows.remove(windowId);
  } catch (_) {}
}

async function openAuthWindow(url) {
  await closeAuthWindow();
  const created = await chrome.windows.create({
    url,
    type: "popup",
    width: AUTH_POPUP_WIDTH,
    height: AUTH_POPUP_HEIGHT,
    focused: true,
  });
  authWindowId = created?.id ?? null;
  return created;
}

// ── Message handler ──

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "refreshToken") {
    refreshAccessToken().then((resp) => sendResponse(resp));
    return true;
  }

  if (msg.type === "setToken") {
    (async () => {
      await setAndroidToken(msg.token, msg.refreshToken);
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === "clearToken") {
    (async () => {
      await setAndroidToken(null);
      const resp = await sendToNative({ action: "clearToken" });
      if (!resp || resp.error || resp.success === false) {
        sendResponse({
          error:
            "Cleared the extension session, but failed to delete the native token file: " +
            (resp?.error || "unknown error"),
        });
        return;
      }
      sendResponse({ ok: true });
    })();
    return true;
  }

  if (msg.type === "loadFromFile") {
    chrome.runtime.sendNativeMessage(
      NATIVE_HOST,
      { action: "readToken" },
      async (resp) => {
        if (chrome.runtime.lastError) {
          sendResponse({ error: chrome.runtime.lastError.message });
          return;
        }
        if (resp && resp.success && resp.token) {
          await setAndroidToken(resp.token, resp.refreshToken);
          sendResponse({
            success: true,
            tokenInfo: resp.tokenInfo,
          });
        } else {
          sendResponse({
            error: resp?.error || "No token returned",
          });
        }
      }
    );
    return true;
  }

  if (msg.type === "openSetupPage") {
    chrome.windows.create({
      url: chrome.runtime.getURL("popup.html#setup"),
      type: "popup",
      width: SETUP_WINDOW_WIDTH,
      height: SETUP_WINDOW_HEIGHT,
      focused: true,
    }).then(
      () => sendResponse({ success: true }),
      (error) => sendResponse({ success: false, error: error?.message || String(error) })
    );
    return true;
  }

  if (msg.type === "openDownloadPage") {
    chrome.tabs.create({ url: SETUP_PAGE_URL }).then(
      () => sendResponse({ success: true }),
      (error) => sendResponse({ success: false, error: error?.message || String(error) })
    );
    return true;
  }

  if (msg.type === "getHelperStatus") {
    getHelperStatus().then((resp) => sendResponse(resp));
    return true;
  }

  if (msg.type === "getLicenseStatus") {
    syncLicenseStatus().then((status) => sendResponse({ success: true, status }));
    return true;
  }

  if (msg.type === "activateLicense") {
    sendToNative({ action: "activateLicense", licenseCode: msg.licenseCode }).then(
      async (resp) => {
        const status = await materializeLicenseStatus(resp?.status || {});
        if (resp?.success) {
          sendResponse({ success: true, status });
          return;
        }
        sendResponse({ success: false, error: resp?.error || licenseErrorMessage(status), status });
      }
    );
    return true;
  }

  if (msg.type === "refreshLicenseLease") {
    sendToNative({ action: "refreshLicense" }).then(async (resp) => {
      const status = await materializeLicenseStatus(resp?.status || {});
      if (resp?.success) {
        sendResponse({ success: true, status });
        return;
      }
      sendResponse({ success: false, error: resp?.error || licenseErrorMessage(status), status });
    });
    return true;
  }

  if (msg.type === "clearLicense") {
    sendToNative({ action: "clearLicense" }).then(async (resp) => {
      const status = await materializeLicenseStatus(resp?.status || {});
      sendResponse({ success: Boolean(resp?.success), status, error: resp?.error });
    });
    return true;
  }

  if (msg.type === "openGetLicense") {
    loadLicenseConfig().then(async (config) => {
      const url = String(config?.getLicenseUrl || "");
      if (!url) {
        sendResponse({ error: "No Get License URL is configured in license-config.json." });
        return;
      }
      await chrome.tabs.create({ url });
      sendResponse({ success: true });
    });
    return true;
  }

  // ── Auth status (for content script FAB) ──

  if (msg.type === "getAuthStatus") {
    chrome.storage.local.get(["androidToken", "tokenInfo", LICENSE_STATUS_KEY], (data) => {
      const hasToken = !!data.androidToken;
      const expired = data.tokenInfo?.exp
        ? data.tokenInfo.exp * 1000 < Date.now()
        : false;
      sendResponse({
        hasToken,
        expired,
        tokenInfo: data.tokenInfo || null,
      });
    });
    return true;
  }

  // ── Start native-host auth flow (local HTTP server + custom login UI) ──

  if (msg.type === "authStart") {
    reconnectNativeHost();
    sendToNative({ action: "startAuth" }).then(async (resp) => {
      if (!resp || resp.error) {
        sendResponse(resp || { error: "Failed to start auth proxy" });
        return;
      }
      try {
        await openAuthWindow(`http://localhost:${resp.port}${resp.authPath}`);
        sendResponse({ success: true });
      } catch (err) {
        sendResponse({
          error: `Failed to open auth window: ${err?.message || String(err)}`,
        });
      }
    });
    return true;
  }
});

// ── Device ID (generated once, persisted) ──

const DEVICE_RULE_SORA = 101;

async function ensureDeviceId() {
  let { deviceId } = await chrome.storage.local.get("deviceId");
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    await chrome.storage.local.set({ deviceId });
  }
  const header = {
    header: "OAI-Device-Id",
    operation: "set",
    value: deviceId,
  };
  await chrome.declarativeNetRequest.updateDynamicRules({
    removeRuleIds: [DEVICE_RULE_SORA],
    addRules: [
      {
        id: DEVICE_RULE_SORA,
        priority: 2,
        action: { type: "modifyHeaders", requestHeaders: [header] },
        condition: {
          urlFilter: "||sora.chatgpt.com",
          resourceTypes: ["main_frame", "sub_frame", "xmlhttprequest", "other"],
        },
      },
    ],
  });
  console.log("[spoof] OAI-Device-Id:", deviceId);
}

async function ensureSessionReady() {
  await ensureDeviceId();
  const data = await chrome.storage.local.get([
    "androidToken",
    "androidRefreshToken",
    "tokenInfo",
  ]);

  if (!data.androidToken) {
    await clearAccessTokenState({
      preserveRefreshToken: Boolean(data.androidRefreshToken),
    });
    if (data.androidRefreshToken) {
      const result = await refreshAccessToken();
      if (result?.error) {
        console.warn("[spoof] Startup refresh from stored refresh token failed:", result.error);
      }
    }
    return;
  }

  await setAndroidToken(data.androidToken, data.androidRefreshToken);

  if (
    data.tokenInfo?.exp &&
    data.tokenInfo.exp * 1000 <= Date.now() + TOKEN_REFRESH_SKEW_MS
  ) {
    const result = await refreshAccessToken();
    if (result?.error) {
      console.warn("[spoof] Startup refresh failed:", result.error);
    }
  }
}

ensureSessionReady();

// ── Native messaging: file watcher + auth proxy ──

let nativePort = null;

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === authWindowId) {
    authWindowId = null;
  }
});

function connectNativeHost() {
  if (nativePort) return;

  try {
    nativePort = chrome.runtime.connectNative(NATIVE_HOST);
    console.log("[spoof] Native host connected");

    nativePort.onMessage.addListener(async (msg) => {
      // Auth / reqId response
      if (msg._reqId && pendingCallbacks[msg._reqId]) {
        pendingCallbacks[msg._reqId](msg);
        delete pendingCallbacks[msg._reqId];
        return;
      }

      // File watcher token push
      if (msg.type === "tokenUpdate" && msg.success && msg.token) {
        console.log("[spoof] Token push from filesystem — updating");
        await setAndroidToken(msg.token, msg.refreshToken);
        if (msg.tokenInfo) {
          await chrome.storage.local.set({ tokenInfo: msg.tokenInfo });
        }
      } else if (msg.type === "tokenUpdate" && !msg.success) {
        console.log("[spoof] File watcher: no token —", msg.error);
      }
    });

    nativePort.onDisconnect.addListener(() => {
      const err = chrome.runtime.lastError?.message || "unknown";
      console.log("[spoof] Native host disconnected:", err);
      nativePort = null;
      for (const [id, cb] of Object.entries(pendingCallbacks)) {
        cb({ error: "Native host disconnected" });
        delete pendingCallbacks[id];
      }
    });

    nativePort.postMessage({ mode: "watch" });
  } catch (err) {
    console.error("[spoof] Failed to connect native host:", err);
    nativePort = null;
  }
}

connectNativeHost();

chrome.alarms.create("nativeReconnect", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "nativeReconnect") {
    connectNativeHost();
    return;
  }

  if (alarm.name === TOKEN_REFRESH_ALARM) {
    refreshAccessToken().then((result) => {
      if (result?.error) {
        console.warn("[spoof] Scheduled refresh failed:", result.error);
      } else {
        console.log("[spoof] Scheduled refresh succeeded");
      }
    });
    return;
  }

  if (alarm.name === LICENSE_REFRESH_ALARM) {
    syncLicenseStatus({ forceRefresh: true }).then((status) => {
      if (!status.valid && status.enforced) {
        console.warn("[spoof] Scheduled license refresh failed:", licenseErrorMessage(status));
      } else {
        console.log("[spoof] Scheduled license refresh succeeded");
      }
    });
    return;
  }
});
