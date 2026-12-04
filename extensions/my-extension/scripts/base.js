function abortExecution(reason) {
  window.postMessage({ orchestrate: "" }, "*");
  if (reason) console.error(reason);
}

chrome.runtime.sendMessage({ type: "GET_DB", artifacts: [ "delay", "enabled" ] }, async (response) => {
    if (chrome.runtime.lastError) {
      console.error("Runtime error:", chrome.runtime.lastError.message);
      return;
    }

    if (!response || response.success !== true) {
      console.error("GET_DB failed:", response?.error);
      return;
    }

    let { delay, enabled } = response.data;
    if (!enabled) {
      abortExecution();
      return;
    }

    window.postMessage({"orchestrate": delay}, "*");
  }
);