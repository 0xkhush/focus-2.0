// Setup script for YouTube Content Filter — ML Server Configuration

const DEFAULT_SERVER_URL = "http://161.118.170.116:8080/predict";

document.addEventListener("DOMContentLoaded", function () {
  // DOM Elements
  const currentUrlEl = document.getElementById("currentUrl");
  const serverUrlInput = document.getElementById("serverUrlInput");
  const validateBtn = document.getElementById("validateBtn");
  const saveBtn = document.getElementById("saveBtn");
  const resetBtn = document.getElementById("resetBtn");
  const checkHealthBtn = document.getElementById("checkHealthBtn");
  const backBtn = document.getElementById("backBtn");

  // Validation status
  const validationStatus = document.getElementById("validationStatus");
  const validationSpinner = document.getElementById("validationSpinner");
  const validationMessage = document.getElementById("validationMessage");

  // Health status
  const healthStatus = document.getElementById("healthStatus");
  const healthSpinner = document.getElementById("healthSpinner");
  const healthMessage = document.getElementById("healthMessage");

  let isUrlValidated = false;

  // ── Initialize ──────────────────────────────────────────────────────────
  loadCurrentUrl();

  function loadCurrentUrl() {
    chrome.storage.local.get(["mlServerUrl"], function (result) {
      const url = result.mlServerUrl || DEFAULT_SERVER_URL;
      currentUrlEl.textContent = url;
      serverUrlInput.placeholder = url;
    });
  }

  // ── Check current server health ─────────────────────────────────────────
  checkHealthBtn.addEventListener("click", async function () {
    const currentUrl = currentUrlEl.textContent;
    const healthUrl = currentUrl.replace("/predict", "/health");

    showStatus(healthStatus, healthSpinner, healthMessage, "validating", "Checking server...");

    try {
      const response = await fetch(healthUrl, {
        method: "GET",
        signal: AbortSignal.timeout(5000),
      });

      if (response.ok) {
        const data = await response.json();
        if (data.model_loaded) {
          showStatus(healthStatus, healthSpinner, healthMessage, "success", "✓ Server running — model loaded");
        } else {
          showStatus(healthStatus, healthSpinner, healthMessage, "error", "⚠ Server running but model not loaded");
        }
      } else {
        showStatus(healthStatus, healthSpinner, healthMessage, "error", "✗ Server returned error: " + response.status);
      }
    } catch (e) {
      showStatus(healthStatus, healthSpinner, healthMessage, "error", "✗ Server unreachable — check URL & network");
    }
  });

  // ── Validate new server URL ─────────────────────────────────────────────
  serverUrlInput.addEventListener("input", function () {
    isUrlValidated = false;
    saveBtn.disabled = true;
    hideStatus(validationStatus);
    serverUrlInput.classList.remove("valid", "invalid");
  });

  validateBtn.addEventListener("click", async function () {
    let url = serverUrlInput.value.trim();
    if (!url) {
      showStatus(validationStatus, validationSpinner, validationMessage, "error", "Enter a server URL");
      return;
    }

    // Normalize: ensure it ends with /predict
    if (!url.endsWith("/predict")) {
      url = url.replace(/\/+$/, "") + "/predict";
      serverUrlInput.value = url;
    }

    const healthUrl = url.replace("/predict", "/health");
    showStatus(validationStatus, validationSpinner, validationMessage, "validating", "Testing server...");
    validateBtn.disabled = true;

    try {
      const response = await fetch(healthUrl, {
        method: "GET",
        signal: AbortSignal.timeout(5000),
      });

      if (response.ok) {
        const data = await response.json();
        if (data.status === "ok" || data.model_loaded) {
          showStatus(validationStatus, validationSpinner, validationMessage, "success", "✓ Server valid — model loaded!");
          serverUrlInput.classList.add("valid");
          serverUrlInput.classList.remove("invalid");
          isUrlValidated = true;
          saveBtn.disabled = false;
        } else {
          showStatus(validationStatus, validationSpinner, validationMessage, "error", "⚠ Server responded but model not loaded");
          serverUrlInput.classList.add("invalid");
        }
      } else {
        showStatus(validationStatus, validationSpinner, validationMessage, "error", "✗ Server returned error: " + response.status);
        serverUrlInput.classList.add("invalid");
      }
    } catch (e) {
      showStatus(validationStatus, validationSpinner, validationMessage, "error", "✗ Cannot reach server — check URL");
      serverUrlInput.classList.add("invalid");
    }

    validateBtn.disabled = false;
  });

  // ── Save new server URL ─────────────────────────────────────────────────
  saveBtn.addEventListener("click", function () {
    if (!isUrlValidated) return;

    const url = serverUrlInput.value.trim();
    chrome.storage.local.set({ mlServerUrl: url }, function () {
      currentUrlEl.textContent = url;
      serverUrlInput.value = "";
      serverUrlInput.classList.remove("valid", "invalid");
      saveBtn.disabled = true;
      isUrlValidated = false;
      showStatus(validationStatus, validationSpinner, validationMessage, "success", "✓ Server URL saved!");

      setTimeout(() => hideStatus(validationStatus), 2000);
    });
  });

  // ── Reset to default ────────────────────────────────────────────────────
  resetBtn.addEventListener("click", function () {
    chrome.storage.local.set({ mlServerUrl: DEFAULT_SERVER_URL }, function () {
      currentUrlEl.textContent = DEFAULT_SERVER_URL;
      serverUrlInput.value = "";
      serverUrlInput.classList.remove("valid", "invalid");
      saveBtn.disabled = true;
      isUrlValidated = false;
      showStatus(validationStatus, validationSpinner, validationMessage, "success", "✓ Reset to default server");

      setTimeout(() => hideStatus(validationStatus), 2000);
    });
  });

  // ── Back button ─────────────────────────────────────────────────────────
  backBtn.addEventListener("click", function () {
    window.location.href = "popup.html";
  });

  // ── Enter key ───────────────────────────────────────────────────────────
  serverUrlInput.addEventListener("keypress", function (e) {
    if (e.key === "Enter") validateBtn.click();
  });

  // ── Helpers ─────────────────────────────────────────────────────────────
  function showStatus(container, spinner, message, type, text) {
    container.className = `validation-status show ${type}`;
    message.textContent = text;
    spinner.style.display = type === "validating" ? "block" : "none";
  }

  function hideStatus(container) {
    container.classList.remove("show");
  }
});
