(function () {
  "use strict";

  const SOURCE = "wfs-page-fetch-bridge";
  const HEADER_NAMES = {
    authorization: "Authorization",
    "oai-client-type": "OAI-Client-Type",
    "oai-device-id": "OAI-Device-Id",
    "oai-language": "OAI-Language",
    "oai-package-name": "OAI-Package-Name",
  };

  if (window.__wfsPageFetchBridgeInstalled) {
    return;
  }
  window.__wfsPageFetchBridgeInstalled = true;
  window.__wfsObservedApiHeaders = window.__wfsObservedApiHeaders || {};

  function isBackendUrl(url) {
    return typeof url === "string" && (
      url.indexOf(`${window.location.origin}/backend/`) === 0 ||
      /^\/backend\//.test(url)
    );
  }

  function normalizeHeaders(input) {
    const output = {};
    if (!input) return output;
    const entries = input instanceof Headers
      ? Array.from(input.entries())
      : Array.isArray(input)
        ? input
        : Object.entries(input);
    for (const [rawName, rawValue] of entries) {
      const name = String(rawName || "").trim().toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(HEADER_NAMES, name)) {
        continue;
      }
      const value = String(rawValue || "").trim();
      if (!value) {
        continue;
      }
      output[HEADER_NAMES[name]] = value;
    }
    return output;
  }

  function mergeHeaderInputs() {
    const merged = {};
    for (const candidate of arguments) {
      const normalized = normalizeHeaders(candidate);
      for (const [key, value] of Object.entries(normalized)) {
        merged[key] = value;
      }
    }
    return merged;
  }

  function resolveRequestUrl(input) {
    try {
      if (typeof input === "string") {
        return new URL(input, window.location.href).toString();
      }
      if (input && typeof input.url === "string") {
        return new URL(input.url, window.location.href).toString();
      }
    } catch (_) {}
    return "";
  }

  function publishObservedHeaders(headers) {
    if (!headers || !headers.Authorization) {
      return;
    }
    window.__wfsObservedApiHeaders = {
      ...window.__wfsObservedApiHeaders,
      ...headers,
    };
    window.postMessage(
      {
        source: SOURCE,
        type: "observed-headers",
        headers: window.__wfsObservedApiHeaders,
      },
      window.location.origin
    );
  }

  const originalFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    const url = resolveRequestUrl(input);
    if (isBackendUrl(url)) {
      publishObservedHeaders(
        mergeHeaderInputs(
          input && typeof input === "object" ? input.headers : null,
          init && typeof init === "object" ? init.headers : null
        )
      );
    }
    return originalFetch(input, init);
  };

  const originalOpen = XMLHttpRequest.prototype.open;
  const originalSetRequestHeader = XMLHttpRequest.prototype.setRequestHeader;
  const originalSend = XMLHttpRequest.prototype.send;
  const xhrMeta = new WeakMap();

  XMLHttpRequest.prototype.open = function (method, url) {
    xhrMeta.set(this, {
      url: resolveRequestUrl(url),
      headers: {},
    });
    return originalOpen.apply(this, arguments);
  };

  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    const meta = xhrMeta.get(this);
    if (meta) {
      const normalized = normalizeHeaders([[name, value]]);
      meta.headers = {
        ...meta.headers,
        ...normalized,
      };
    }
    return originalSetRequestHeader.apply(this, arguments);
  };

  XMLHttpRequest.prototype.send = function () {
    const meta = xhrMeta.get(this);
    if (meta && isBackendUrl(meta.url)) {
      publishObservedHeaders(meta.headers);
    }
    return originalSend.apply(this, arguments);
  };

  window.postMessage(
    {
      source: SOURCE,
      type: "observed-headers",
      headers: window.__wfsObservedApiHeaders,
    },
    window.location.origin
  );

  window.addEventListener("message", async function (event) {
    if (event.source !== window) return;
    const detail = event.data;
    if (!detail || detail.source !== SOURCE || detail.type !== "fetch-request") {
      return;
    }

    const response = {
      source: SOURCE,
      type: "fetch-result",
      id: detail.id,
      ok: false,
      status: 0,
      text: "",
      error: "",
    };

    try {
      const result = await window.fetch(detail.url, detail.options || {});
      response.ok = result.ok;
      response.status = result.status;
      response.text = await result.text();
      if (!result.ok) {
        response.error = `Request failed (${result.status})`;
      }
    } catch (error) {
      response.error = String(error && error.message ? error.message : error || "Request failed");
    }

    window.postMessage(response, window.location.origin);
  });
})();
