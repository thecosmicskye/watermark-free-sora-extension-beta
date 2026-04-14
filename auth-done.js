/**
 * Content script for localhost — detects auth completion and notifies the extension.
 */
(function () {
  if (document.getElementById("wfs-auth-done")) {
    chrome.runtime.sendMessage({ type: "authDone" });
  }
})();
