function el(id) {
  return document.getElementById(id);
}

function sendMessage(message) {
  return new Promise(function (resolve) {
    chrome.runtime.sendMessage(message, function (response) {
      resolve(response);
    });
  });
}

function shortValue(value, fallback = "Not available") {
  if (!value) return fallback;
  return value;
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, function (ch) {
    switch (ch) {
      case "&":
        return "&amp;";
      case "<":
        return "&lt;";
      case ">":
        return "&gt;";
      case '"':
        return "&quot;";
      case "'":
        return "&#39;";
      default:
        return ch;
    }
  });
}

function setStatus(message, tone = "muted") {
  const status = el("status");
  status.className = "";
  if (tone === "ok") status.classList.add("ok");
  if (tone === "warn") status.classList.add("warn-text");
  if (tone === "err") status.classList.add("err");
  status.textContent = message;
}

function normalizePastedToken(raw) {
  const input = String(raw || "").trim();
  if (!input) {
    throw new Error("Paste a token or token.json payload first.");
  }

  if (input.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      throw new Error("That JSON could not be parsed.");
    }

    const token =
      parsed.token ||
      parsed.accessToken ||
      parsed.access_token ||
      parsed.androidToken;
    const refreshToken =
      parsed.refreshToken ||
      parsed.refresh_token ||
      parsed.androidRefreshToken ||
      null;

    if (!token) {
      throw new Error("That JSON does not contain a token field.");
    }
    return {
      token: String(token).replace(/^Bearer\s+/i, "").trim(),
      refreshToken: refreshToken ? String(refreshToken).trim() : null,
    };
  }

  return {
    token: input.replace(/^Bearer\s+/i, "").trim(),
    refreshToken: null,
  };
}

function renderMeta(state) {
  const info = el("token-info");
  const badge = el("badge");
  const expiresInline = el("expires-inline");
  const presentation = PopupFlow.getSessionPresentation(state);
  badge.className = `badge ${presentation.badgeClass}`;
  badge.textContent = presentation.badgeText;
  expiresInline.textContent = presentation.expiresText;
  info.innerHTML = presentation.rows
    .map(function ([label, value]) {
      const mono = label === "Client" || label === "User" || label === "Session" ? " mono" : "";
      return `<div class="meta-row"><span class="label">${escapeHtml(
        label
      )}</span><span class="value${mono}">${escapeHtml(shortValue(value))}</span></div>`;
    })
    .join("");
}

function renderHelperState(helper) {
  const presentation = PopupFlow.getHelperPresentation(helper);
  const helperState = el("helper-state");
  helperState.textContent = presentation.body;
}

async function loadState() {
  const [state, helper] = await Promise.all([
    chrome.storage.local.get([
      "androidToken",
      "androidRefreshToken",
      "tokenInfo",
    ]),
    sendMessage({ type: "getHelperStatus" }),
  ]);
  renderMeta(state);
  renderHelperState(helper);
  return { ...state, helper };
}

async function withButton(buttonId, label, fn) {
  const button = el(buttonId);
  const original = button.textContent;
  const originalDisabled = button.disabled;
  button.disabled = true;
  if (label) button.textContent = label;
  try {
    await fn();
  } finally {
    button.textContent = original;
    button.disabled = originalDisabled;
    await loadState().catch(() => {});
  }
}

el("download-helper").addEventListener("click", function () {
  withButton("download-helper", "Opening…", async function () {
    const resp = await sendMessage({ type: "openDownloadPage" });
    if (resp?.success) {
      setStatus("Opened the helper download page.", "ok");
    } else {
      setStatus(resp?.error || "Could not open the helper download page.", "err");
    }
  });
});

el("apply-token").addEventListener("click", function () {
  withButton("apply-token", "Saving…", async function () {
    let payload;
    try {
      payload = normalizePastedToken(el("manual-token").value);
    } catch (error) {
      setStatus(error.message || String(error), "warn");
      return;
    }

    const resp = await sendMessage({
      type: "setToken",
      token: payload.token,
      refreshToken: payload.refreshToken,
    });

    if (resp?.ok) {
      el("manual-token").value = "";
      setStatus("Applied the pasted Android token.", "ok");
    } else {
      setStatus(resp?.error || "Failed to apply the pasted token.", "err");
    }
  });
});

el("refresh-token").addEventListener("click", function () {
  withButton("refresh-token", "Refreshing…", async function () {
    setStatus("Refreshing the Android bearer token…");
    const resp = await sendMessage({ type: "refreshToken" });
    if (resp?.success) {
      setStatus("Refresh succeeded.", "ok");
    } else {
      const message =
        typeof resp?.error === "string"
          ? resp.error
          : JSON.stringify(resp?.error || "Refresh failed");
      setStatus(message, "err");
    }
  });
});

el("clear").addEventListener("click", function () {
  withButton("clear", "Clearing…", async function () {
    const resp = await sendMessage({ type: "clearToken" });
    if (resp?.ok) {
      setStatus("Cleared the local Android session.", "warn");
    } else {
      setStatus(resp?.error || "Failed to clear the local Android session.", "err");
    }
  });
});

chrome.storage.onChanged.addListener(() => {
  loadState().catch(() => {});
});

loadState().catch((error) => {
  setStatus(error?.message || String(error), "err");
});
