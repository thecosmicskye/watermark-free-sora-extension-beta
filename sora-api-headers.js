(function (root, factory) {
  const api = factory();
  root.__wfsSoraApiHeaders = api;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const HEADER_CANONICAL_NAMES = {
    authorization: "Authorization",
    "oai-client-type": "OAI-Client-Type",
    "oai-device-id": "OAI-Device-Id",
    "oai-language": "OAI-Language",
    "oai-package-name": "OAI-Package-Name",
  };

  function normalizeObservedHeaders(input) {
    const output = {};
    if (!input) {
      return output;
    }
    const entries = Array.isArray(input)
      ? input.map(function (entry) {
          return [entry?.name, entry?.value];
        })
      : Object.entries(input);

    for (const [rawName, rawValue] of entries) {
      const name = String(rawName || "").trim().toLowerCase();
      if (!name || !Object.prototype.hasOwnProperty.call(HEADER_CANONICAL_NAMES, name)) {
        continue;
      }
      const value = String(rawValue || "").trim();
      if (!value) {
        continue;
      }
      output[HEADER_CANONICAL_NAMES[name]] = value;
    }
    return output;
  }

  function hasCapturedAuth(headers) {
    return Boolean(headers && typeof headers.Authorization === "string" && headers.Authorization.trim());
  }

  function isSoraBackendUrl(url) {
    return typeof url === "string" && (
      url.indexOf("https://sora.chatgpt.com/backend/") === 0 ||
      /^\/backend\//.test(url)
    );
  }

  return {
    hasCapturedAuth,
    isSoraBackendUrl,
    normalizeObservedHeaders,
  };
});
