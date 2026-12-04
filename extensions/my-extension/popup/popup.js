"use strict";

const DEFAULTS = Object.freeze({ enabled: true, delay: 0 });
const DELAY_MIN = 0;
const DELAY_MAX = 10000;
const DELAY_DEBOUNCE_MS = 220;
const SETTING_KEYS = Object.freeze(["enabled", "delay"]);

function sendRuntimeMessage(message) {
  return new Promise((resolve, reject) => {
    chrome.runtime.sendMessage(message, response => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (!response) {
        reject(new Error("Background script returned no response"));
        return;
      }
      resolve(response);
    });
  });
}

function normaliseDelay(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return DEFAULTS.delay;
  return Math.min(DELAY_MAX, Math.max(DELAY_MIN, Math.trunc(numeric)));
}

function formatDelay(value) {
  if (value === 0) return "immediately";
  if (value >= 1000 && value % 1000 === 0) return `after ${value / 1000} second${value === 1000 ? "" : "s"}`;
  return `after ${value.toLocaleString("en-GB")} milliseconds`;
}

function getElements() {
  return {
    card: document.querySelector("#status-card"),
    liveStatus: document.querySelector("#live-status span"),
    statusTitle: document.querySelector("#status-title"),
    statusDescription: document.querySelector("#status-description"),
    toggle: document.querySelector("#enabled-toggle"),
    switchLabel: document.querySelector("#switch-label"),
    delayNumber: document.querySelector("#delay-number"),
    delayRange: document.querySelector("#delay-range"),
    presetButtons: Array.from(document.querySelectorAll(".preset-grid button")),
    version: document.querySelector("#version"),
    saveStatus: document.querySelector("#save-status"),
    saveStatusText: document.querySelector("#save-status span")
  };
}

function setControlsDisabled(elements, disabled) {
  elements.toggle.disabled = disabled;
  elements.delayNumber.disabled = disabled;
  elements.delayRange.disabled = disabled;
  elements.presetButtons.forEach(button => { button.disabled = disabled; });
}

function updateStatus(elements, enabled, delay) {
  elements.card.dataset.enabled = String(enabled);
  elements.toggle.checked = enabled;
  elements.liveStatus.textContent = enabled ? "ACTIVE" : "PAUSED";
  elements.switchLabel.textContent = enabled ? "On" : "Off";
  elements.statusTitle.textContent = enabled ? "Automatic clicking is on" : "Automatic clicking is off";
  elements.statusDescription.textContent = enabled
    ? `When a supported Turnstile checkbox appears, NullFlare will click it ${formatDelay(delay)}.`
    : "Turnstile checkboxes will be left alone until you turn NullFlare back on.";
  elements.toggle.setAttribute("aria-checked", String(enabled));
}

function updateDelay(elements, value) {
  const delay = normaliseDelay(value);
  const progress = ((delay - DELAY_MIN) / (DELAY_MAX - DELAY_MIN)) * 100;
  elements.delayNumber.value = String(delay);
  elements.delayRange.value = String(delay);
  elements.delayRange.style.setProperty("--progress", `${progress}%`);
  elements.presetButtons.forEach(button => {
    button.dataset.active = String(Number(button.dataset.delay) === delay);
  });
  return delay;
}

function setSaveStatus(elements, state) {
  const labels = { saved: "SAVED", saving: "SAVING", failed: "SAVE FAILED" };
  elements.saveStatus.dataset.state = state;
  elements.saveStatusText.textContent = labels[state];
}

function createSaveController(elements) {
  let delayTimer;
  let latestRevision = 0;
  let saveChain = Promise.resolve();

  function runSave(data, revision) {
    saveChain = saveChain.then(async () => {
      try {
        const response = await sendRuntimeMessage({ type: "SET_DB", data });
        if (response.success !== true) throw new Error(response.error || "Background script failed to save settings");
        if (revision === latestRevision) setSaveStatus(elements, "saved");
      } catch (error) {
        console.error("[NullFlare] Failed to save settings", error);
        if (revision === latestRevision) setSaveStatus(elements, "failed");
      }
    });
  }

  function saveNow(data) {
    window.clearTimeout(delayTimer);
    const revision = ++latestRevision;
    setSaveStatus(elements, "saving");
    runSave(data, revision);
  }

  function saveDelay(delay) {
    window.clearTimeout(delayTimer);
    const revision = ++latestRevision;
    setSaveStatus(elements, "saving");
    delayTimer = window.setTimeout(() => runSave({ delay }, revision), DELAY_DEBOUNCE_MS);
  }

  return { saveNow, saveDelay };
}

function readInitialSettings(response) {
  if (response.success !== true) throw new Error(response.error || "Background script failed to read settings");
  const data = response.data && typeof response.data === "object" ? response.data : {};
  const missing = new Set(Array.isArray(response.missing) ? response.missing : []);
  SETTING_KEYS.forEach(key => {
    if (!Object.prototype.hasOwnProperty.call(data, key)) missing.add(key);
  });

  const enabled = typeof data.enabled === "boolean" ? data.enabled : DEFAULTS.enabled;
  const delay = missing.has("delay") ? DEFAULTS.delay : normaliseDelay(data.delay);
  const defaultsToPersist = {};

  if (missing.has("enabled")) defaultsToPersist.enabled = DEFAULTS.enabled;
  if (missing.has("delay") || !Number.isFinite(Number(data.delay)) || data.delay !== delay) defaultsToPersist.delay = delay;

  return { values: { enabled, delay }, defaultsToPersist };
}

function setVersion(elements) {
  try {
    const manifest = chrome.runtime.getManifest();
    elements.version.textContent = `v${manifest.version || "1.0.0"}`;
  } catch {
    elements.version.textContent = "v1.0.0";
  }
}

function bindEvents(elements, saver) {
  elements.toggle.addEventListener("change", () => {
    const enabled = elements.toggle.checked;
    const delay = normaliseDelay(elements.delayRange.value);
    updateStatus(elements, enabled, delay);
    saver.saveNow({ enabled });
  });

  const previewDelay = value => {
    const delay = updateDelay(elements, value);
    updateStatus(elements, elements.toggle.checked, delay);
    return delay;
  };

  elements.delayRange.addEventListener("input", () => {
    previewDelay(elements.delayRange.value);
  });
  elements.delayRange.addEventListener("change", () => {
    saver.saveNow({ delay: previewDelay(elements.delayRange.value) });
  });

  elements.delayNumber.addEventListener("input", () => {
    if (elements.delayNumber.value !== "") {
      saver.saveDelay(previewDelay(elements.delayNumber.value));
    }
  });
  elements.delayNumber.addEventListener("change", () => {
    saver.saveNow({ delay: previewDelay(elements.delayNumber.value) });
  });
  elements.presetButtons.forEach(button => {
    button.addEventListener("click", () => {
      saver.saveNow({ delay: previewDelay(button.dataset.delay) });
    });
  });

  elements.card.addEventListener("pointermove", event => {
    const bounds = elements.card.getBoundingClientRect();
    elements.card.style.setProperty("--gx", `${event.clientX - bounds.left}px`);
    elements.card.style.setProperty("--gy", `${event.clientY - bounds.top}px`);
  }, { passive: true });
}

async function initialisePopup() {
  const elements = getElements();
  const saver = createSaveController(elements);
  setVersion(elements);
  setControlsDisabled(elements, true);
  bindEvents(elements, saver);

  try {
    const response = await sendRuntimeMessage({ type: "GET_DB", artifacts: SETTING_KEYS });
    const { values, defaultsToPersist } = readInitialSettings(response);
    updateDelay(elements, values.delay);
    updateStatus(elements, values.enabled, values.delay);

    if (Object.keys(defaultsToPersist).length) {
      setSaveStatus(elements, "saving");
      const saveResponse = await sendRuntimeMessage({ type: "SET_DB", data: defaultsToPersist });
      if (saveResponse.success !== true) throw new Error(saveResponse.error || "Could not save defaults");
    }
    setSaveStatus(elements, "saved");
  } catch (error) {
    console.error("[NullFlare] Failed to initialise popup", error);
    updateDelay(elements, DEFAULTS.delay);
    updateStatus(elements, DEFAULTS.enabled, DEFAULTS.delay);
    setSaveStatus(elements, "failed");
  } finally {
    setControlsDisabled(elements, false);
  }
}

document.addEventListener("DOMContentLoaded", initialisePopup, { once: true });
