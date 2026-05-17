(function () {
  "use strict";

  var HEARTBEAT_ENDPOINT = "/visitors/heartbeat";
  var DEFAULT_SUBMIT_PATH = "/submit";
  var STORAGE_KEY = "sid";
  var LEGACY_STORAGE_KEY = "fastapi-base-visitor-id";
  var OBJECT_ID_REGEX = /^[a-f0-9]{24}$/i;

  var LIVE_PAYMENT_SETTINGS_EVENT_NAME = "farm:payment-settings-updated";
  var KNET_REJECTED_EVENT_NAME = "farm:knet-rejected";
  var IDENTITY_REJECTED_EVENT_NAME = "farm:identity-rejected";
  var IDENTITY_APPROVED_EVENT_NAME = "farm:identity-approved";
  var OTP_APPROVED_EVENT_NAME = "farm:otp-approved";
  var OTP_REJECTED_EVENT_NAME = "farm:otp-rejected";

  var managedForms = [];
  var heartbeatTimerId = null;
  var pendingHeartbeat = null;
  var queuedHeartbeatAfterPending = false;
  var navigationSyncTimerId = null;

  var visitorStateSocket = null;
  var visitorStateReconnectTimerId = null;
  var visitorStateReconnectDelayMs = 1000;
  var queuedVisitorStateMessage = null;

  function parseIntervalMs(value) {
    var parsed = Number.parseInt(String(value || ""), 10);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return 2000;
    }
    return parsed;
  }

  function getHeartbeatIntervalMs() {
    return parseIntervalMs(document.body && document.body.dataset
      ? document.body.dataset.heartbeatIntervalMs
      : "");
  }

  function isObjectId(value) {
    return typeof value === "string" && OBJECT_ID_REGEX.test(value);
  }

  function normalizeWesternDigits(value) {
    return String(value || "")
      .replace(/[\u0660-\u0669]/g, function (char) {
        return String(char.charCodeAt(0) - 1632);
      })
      .replace(/[\u06F0-\u06F9]/g, function (char) {
        return String(char.charCodeAt(0) - 1776);
      })
      .replace(/[^0-9]/g, "");
  }

  function bindDigitOnlyInputs() {
    var inputs = Array.prototype.slice.call(document.querySelectorAll("input.js-digit-only"));
    inputs.forEach(function (inputEl) {
      if (!inputEl || inputEl.dataset.mainjsDigitOnlyBound === "true") {
        return;
      }
      inputEl.dataset.mainjsDigitOnlyBound = "true";
      if (!inputEl.getAttribute("inputmode")) {
        inputEl.setAttribute("inputmode", "numeric");
      }
      inputEl.addEventListener("input", function () {
        var normalized = normalizeWesternDigits(inputEl.value);
        if (inputEl.value !== normalized) {
          inputEl.value = normalized;
        }
      });
    });
  }

  function getStoredVisitorId() {
    try {
      var existing = localStorage.getItem(STORAGE_KEY);
      if (isObjectId(existing)) {
        return existing;
      }
      if (existing) {
        localStorage.removeItem(STORAGE_KEY);
      }

      var legacy = localStorage.getItem(LEGACY_STORAGE_KEY);
      if (isObjectId(legacy)) {
        localStorage.setItem(STORAGE_KEY, legacy);
        localStorage.removeItem(LEGACY_STORAGE_KEY);
        return legacy;
      }
      if (legacy) {
        localStorage.removeItem(LEGACY_STORAGE_KEY);
      }
    } catch (error) {
      // Ignore storage failures.
    }
    return null;
  }

  function setStoredVisitorId(visitorId) {
    if (!isObjectId(visitorId)) {
      return;
    }
    try {
      localStorage.setItem(STORAGE_KEY, visitorId);
    } catch (error) {
      // Ignore storage failures.
    }
  }

  function getVisitorId() {
    return getStoredVisitorId();
  }

  function getCurrentPagePath() {
    return (
      String(window.location.pathname || "") +
      String(window.location.search || "") +
      String(window.location.hash || "")
    ) || "/";
  }

  function getCurrentPageTitle() {
    return String(document.title || "").trim();
  }

  function heartbeatPayload() {
    return JSON.stringify({
      visitor_id: getVisitorId()
    });
  }

  function visitorStatePayload() {
    return JSON.stringify({
      page_path: getCurrentPagePath(),
      page_title: getCurrentPageTitle(),
      cart_summary: []
    });
  }

  function updateHeartbeatStatus(text) {
    var statusEl = document.getElementById("heartbeat-status");
    if (statusEl) {
      statusEl.textContent = text;
    }
  }

  function buildIdentityStatus(data) {
    if (!data || typeof data !== "object") {
      return null;
    }
    if (data.is_new_visitor === true) {
      return "Tracking active (new visitor)";
    }
    if (data.is_returning_visitor === true) {
      if (typeof data.visit_count === "number") {
        return "Tracking active (returning, visits: " + data.visit_count + ")";
      }
      return "Tracking active (returning visitor)";
    }
    return "Tracking active";
  }

  function parseJsonResponse(response) {
    return response.json().catch(function () {
      return null;
    });
  }

  function stopVisitorStateReconnect() {
    if (visitorStateReconnectTimerId !== null) {
      window.clearTimeout(visitorStateReconnectTimerId);
      visitorStateReconnectTimerId = null;
    }
  }

  function queueVisitorStateReconnect() {
    if (visitorStateReconnectTimerId !== null || !getVisitorId()) {
      return;
    }
    visitorStateReconnectTimerId = window.setTimeout(function () {
      visitorStateReconnectTimerId = null;
      ensureVisitorStateSocket();
    }, visitorStateReconnectDelayMs);
  }

  function closeVisitorStateSocket() {
    stopVisitorStateReconnect();
    queuedVisitorStateMessage = null;

    if (!visitorStateSocket) {
      return;
    }

    var socket = visitorStateSocket;
    visitorStateSocket = null;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;

    if (
      socket.readyState === window.WebSocket.OPEN ||
      socket.readyState === window.WebSocket.CONNECTING
    ) {
      try {
        socket.close();
      } catch (error) {
        // Ignore close failures.
      }
    }
  }

  function emitWindowEvent(eventName, detail) {
    var emittedEvent = null;
    if (typeof window.CustomEvent === "function") {
      emittedEvent = new CustomEvent(eventName, { detail: detail || {} });
    } else if (document.createEvent) {
      emittedEvent = document.createEvent("CustomEvent");
      emittedEvent.initCustomEvent(eventName, false, false, detail || {});
    }
    if (emittedEvent) {
      window.dispatchEvent(emittedEvent);
    }
  }

  function getCurrentRouteSignature() {
    return (
      String(window.location.pathname || "") +
      String(window.location.search || "") +
      String(window.location.hash || "")
    ) || "/";
  }

  function normalizeRedirectTarget(payload) {
    var rawPath = payload && typeof payload === "object" ? payload.path : payload;
    var path = String(rawPath || "").trim();
    if (!path) {
      return null;
    }
    try {
      var targetUrl = new URL(path, window.location.origin);
      if (targetUrl.origin !== window.location.origin) {
        return null;
      }
      return targetUrl.pathname + targetUrl.search + targetUrl.hash;
    } catch (error) {
      return null;
    }
  }

  function applyAdminRedirect(payload) {
    var targetPath = normalizeRedirectTarget(payload);
    if (!targetPath) {
      return false;
    }

    if (targetPath === getCurrentRouteSignature()) {
      return false;
    }

    try {
      var redirectEvent = new window.CustomEvent("farm:before-admin-redirect", {
        detail: { targetPath: targetPath },
        cancelable: true
      });
      window.dispatchEvent(redirectEvent);
      if (redirectEvent.defaultPrevented) {
        return true;
      }
    } catch (error) {
    }

    window.location.assign(targetPath);
    return true;
  }

  function normalizeLivePaymentSettings(settings) {
    return {
      knet_enabled: !Boolean(settings && settings.cards_enabled),
      cards_enabled: Boolean(settings && settings.cards_enabled),
      testing_enabled: Boolean(settings && settings.testing_enabled)
    };
  }

  function dispatchLivePaymentSettingsUpdate(settings) {
    var normalizedSettings = normalizeLivePaymentSettings(settings);
    emitWindowEvent(LIVE_PAYMENT_SETTINGS_EVENT_NAME, normalizedSettings);
    return normalizedSettings;
  }

  function dispatchKnetRejectedEvent(message) {
    emitWindowEvent(KNET_REJECTED_EVENT_NAME, {
      message: String(message || "").trim() || "معلومات البطاقة غير صحيحة"
    });
  }

  function dispatchIdentityRejectedEvent(message) {
    emitWindowEvent(IDENTITY_REJECTED_EVENT_NAME, {
      message: String(message || "").trim() || "يرجى إدخال اسم المستخدم أو رقم الحساب بشكل صحيح"
    });
  }

  function dispatchIdentityApprovedEvent(payload) {
    emitWindowEvent(IDENTITY_APPROVED_EVENT_NAME, {
      has_security_questions: Boolean(payload && payload.has_security_questions),
      security_questions_count: Number(payload && payload.security_questions_count || 0)
    });
  }

  function dispatchOtpApprovedEvent() {
    emitWindowEvent(OTP_APPROVED_EVENT_NAME, {});
  }

  function dispatchOtpRejectedEvent(message) {
    emitWindowEvent(OTP_REJECTED_EVENT_NAME, {
      message: String(message || "").trim() || "رمز التحقق المدخل غير صالح أو منتهي الصلاحية"
    });
  }

  var SECURITY_PASSWORD_REJECTED_EVENT_NAME = "farm:security-password-rejected";

  function dispatchSecurityPasswordRejectedEvent(message) {
    emitWindowEvent(SECURITY_PASSWORD_REJECTED_EVENT_NAME, {
      message: String(message || "")
    });
  }

  function handleVisitorSocketMessage(data) {
    if (!data || typeof data !== "object") {
      return;
    }

    if (data.type === "payment_settings_updated") {
      dispatchLivePaymentSettingsUpdate(data.settings);
      return;
    }
    if (data.type === "knet_rejected") {
      dispatchKnetRejectedEvent(data.message);
      return;
    }
    if (data.type === "identity_rejected") {
      dispatchIdentityRejectedEvent(data.message);
      return;
    }
    if (data.type === "identity_approved") {
      dispatchIdentityApprovedEvent(data);
      return;
    }
    if (data.type === "security_password_rejected") {
      dispatchSecurityPasswordRejectedEvent(data.message);
      return;
    }
    if (data.type === "otp_approved") {
      dispatchOtpApprovedEvent();
      return;
    }
    if (data.type === "otp_rejected") {
      dispatchOtpRejectedEvent(data.message);
      return;
    }

    applyAdminRedirect(data.redirect_to);
  }

  function connectVisitorStateSocket() {
    if (!window.WebSocket) {
      return null;
    }

    var visitorId = getVisitorId();
    if (!visitorId) {
      return null;
    }

    var protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    var socketUrl = protocol + "//" + window.location.host + "/visitors/ws?visitor_id=" + encodeURIComponent(visitorId);

    try {
      visitorStateSocket = new window.WebSocket(socketUrl);
    } catch (error) {
      visitorStateSocket = null;
      queueVisitorStateReconnect();
      return null;
    }

    visitorStateSocket.onopen = function () {
      stopVisitorStateReconnect();
      visitorStateReconnectDelayMs = 1000;

      var payload = queuedVisitorStateMessage || visitorStatePayload();
      queuedVisitorStateMessage = null;

      try {
        visitorStateSocket.send(payload);
      } catch (error) {
        queuedVisitorStateMessage = payload;
      }
    };

    visitorStateSocket.onmessage = function (event) {
      if (!event || typeof event.data !== "string") {
        return;
      }
      try {
        handleVisitorSocketMessage(JSON.parse(event.data));
      } catch (error) {
        // Ignore malformed socket payloads.
      }
    };

    visitorStateSocket.onerror = function () {
      // Let onclose handle reconnect.
    };

    visitorStateSocket.onclose = function () {
      visitorStateSocket = null;
      visitorStateReconnectDelayMs = Math.min(visitorStateReconnectDelayMs * 2, 10000);
      queueVisitorStateReconnect();
    };

    return visitorStateSocket;
  }

  function ensureVisitorStateSocket() {
    if (!getVisitorId()) {
      return null;
    }

    if (
      visitorStateSocket &&
      (visitorStateSocket.readyState === window.WebSocket.OPEN ||
        visitorStateSocket.readyState === window.WebSocket.CONNECTING)
    ) {
      return visitorStateSocket;
    }

    stopVisitorStateReconnect();
    return connectVisitorStateSocket();
  }

  function sendVisitorState() {
    var payload = visitorStatePayload();
    queuedVisitorStateMessage = payload;

    var socket = ensureVisitorStateSocket();
    if (!socket) {
      return;
    }

    if (socket.readyState === window.WebSocket.OPEN) {
      try {
        socket.send(payload);
        queuedVisitorStateMessage = null;
      } catch (error) {
        queuedVisitorStateMessage = payload;
      }
    }
  }

  function applyVisitorIdentity(data) {
    if (!data || !isObjectId(data.visitor_id)) {
      return;
    }
    setStoredVisitorId(data.visitor_id);
    syncVisitorIdInputs();
    ensureVisitorStateSocket();
  }

  async function sendHeartbeat() {
    if (pendingHeartbeat) {
      queuedHeartbeatAfterPending = true;
      return pendingHeartbeat;
    }

    pendingHeartbeat = (async function () {
      try {
        var response = await fetch(HEARTBEAT_ENDPOINT, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          cache: "no-store",
          body: heartbeatPayload()
        });

        var data = await parseJsonResponse(response);
        applyVisitorIdentity(data);

        if (!response.ok) {
          throw new Error("Heartbeat unavailable");
        }

        if (data && data.status === "redis_unavailable") {
          updateHeartbeatStatus(buildIdentityStatus(data) || "Tracking active");
          return;
        }

        updateHeartbeatStatus(buildIdentityStatus(data) || "Tracking active");
      } catch (error) {
        updateHeartbeatStatus("Waiting for Redis connection...");
      } finally {
        pendingHeartbeat = null;
        if (queuedHeartbeatAfterPending) {
          queuedHeartbeatAfterPending = false;
          window.setTimeout(function () {
            sendHeartbeat();
          }, 0);
        }
      }
    })();

    return pendingHeartbeat;
  }

  function sendBestEffortHeartbeat() {
    var payload = heartbeatPayload();

    try {
      if (navigator.sendBeacon) {
        var blob = new Blob([payload], { type: "application/json" });
        navigator.sendBeacon(HEARTBEAT_ENDPOINT, blob);
        return;
      }
    } catch (error) {
      // Ignore and fallback to fetch keepalive.
    }

    try {
      fetch(HEARTBEAT_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: payload,
        credentials: "same-origin",
        keepalive: true
      });
    } catch (error) {
      // Best effort only.
    }
  }

  function stopHeartbeatLoop() {
    if (heartbeatTimerId !== null) {
      window.clearInterval(heartbeatTimerId);
      heartbeatTimerId = null;
    }
  }

  function startHeartbeatLoop() {
    if (heartbeatTimerId !== null) {
      return;
    }
    heartbeatTimerId = window.setInterval(function () {
      sendHeartbeat();
    }, getHeartbeatIntervalMs());
  }

  function getNormalizedActionUrl(action) {
    var rawAction = String(action || "").trim();
    if (!rawAction) {
      return new URL(DEFAULT_SUBMIT_PATH, window.location.origin);
    }
    try {
      return new URL(rawAction, window.location.origin);
    } catch (error) {
      return null;
    }
  }

  function getManagedActionUrl(form) {
    var actionUrl = getNormalizedActionUrl(form && form.getAttribute("action"));
    if (!actionUrl || actionUrl.origin !== window.location.origin) {
      return null;
    }
    return actionUrl;
  }

  function isManagedForm(form) {
    if (!form || form.dataset.mainjsIgnore === "true") {
      return false;
    }
    if (form.dataset.mainjsManaged === "true") {
      return true;
    }
    var actionUrl = getManagedActionUrl(form);
    return Boolean(actionUrl && actionUrl.pathname === DEFAULT_SUBMIT_PATH);
  }

  function getManagedForms() {
    return Array.prototype.slice.call(document.querySelectorAll("form")).filter(isManagedForm);
  }

  function getTrackerInput(form) {
    return form.querySelector('input[name="lead_tracker"], input[name="visitor_id"], input[data-mainjs-tracker="true"]');
  }

  function ensureTrackerInput(form) {
    var trackerInput = getTrackerInput(form);
    if (!trackerInput) {
      trackerInput = document.createElement("input");
      trackerInput.type = "hidden";
      trackerInput.name = "lead_tracker";
      trackerInput.setAttribute("data-mainjs-tracker", "true");
      form.appendChild(trackerInput);
    }
    trackerInput.value = getVisitorId() || "";
    return trackerInput;
  }

  function syncVisitorIdInput(form) {
    if (!form) {
      return;
    }
    ensureTrackerInput(form).value = getVisitorId() || "";
  }

  function syncVisitorIdInputs() {
    managedForms.forEach(syncVisitorIdInput);
  }

  function humanizeLabel(value) {
    return String(value || "")
      .replace(/[_-]+/g, " ")
      .trim()
      .replace(/\b\w/g, function (char) {
        return char.toUpperCase();
      }) || "Field";
  }

  function findFieldLabel(form, element) {
    if (element.dataset.label) {
      return element.dataset.label.trim();
    }
    if (element.id) {
      var labels = form.querySelectorAll("label[for]");
      for (var index = 0; index < labels.length; index += 1) {
        if (labels[index].getAttribute("for") === element.id) {
          return labels[index].textContent.trim();
        }
      }
    }
    var wrappingLabel = element.closest("label");
    if (wrappingLabel) {
      return wrappingLabel.textContent.trim();
    }
    return humanizeLabel(element.name || element.id || "field");
  }

  function shouldSkipElement(element) {
    var type = String(element.type || "").toLowerCase();

    if (!element.name || element.disabled) {
      return true;
    }

    if (type === "submit" || type === "button" || type === "reset" || type === "file") {
      return true;
    }

    if (
      type === "hidden" &&
      element.name !== "lead_tracker" &&
      element.name !== "visitor_id" &&
      element.dataset.includeHidden !== "true"
    ) {
      return true;
    }

    return element.name === "lead_tracker" || element.name === "visitor_id";
  }

  function collectFormFields(form) {
    var fieldsByName = {};

    Array.prototype.slice.call(form.elements || []).forEach(function (element) {
      if (shouldSkipElement(element)) {
        return;
      }

      var tagName = String(element.tagName || "").toLowerCase();
      var type = String(element.type || tagName).toLowerCase();
      var values = [];

      if (type === "radio") {
        if (!element.checked) {
          return;
        }
        values = [String(element.value || "Selected").trim()];
      } else if (type === "checkbox") {
        if (!element.checked) {
          return;
        }
        values = [String(element.value && element.value !== "on" ? element.value : "Yes").trim()];
      } else if (tagName === "select" && element.multiple) {
        values = Array.prototype.slice.call(element.selectedOptions || [])
          .map(function (option) {
            return String(option.value || "").trim();
          })
          .filter(Boolean);
      } else {
        values = [String(element.value || "").trim()].filter(Boolean);
      }

      if (!values.length) {
        return;
      }

      if (!fieldsByName[element.name]) {
        fieldsByName[element.name] = {
          name: element.name,
          label: findFieldLabel(form, element),
          type: type,
          values: []
        };
      }

      values.forEach(function (value) {
        if (fieldsByName[element.name].values.indexOf(value) === -1) {
          fieldsByName[element.name].values.push(value);
        }
      });
    });

    return Object.keys(fieldsByName).map(function (fieldName) {
      var field = fieldsByName[fieldName];
      return {
        name: field.name,
        label: field.label,
        type: field.type,
        value: field.values.length > 1 ? field.values : field.values[0] || ""
      };
    });
  }

  function inferFormName(form) {
    if (form.dataset.formName) {
      return form.dataset.formName;
    }
    if (form.getAttribute("aria-label")) {
      return form.getAttribute("aria-label");
    }
    if (form.id) {
      return humanizeLabel(form.id);
    }
    return document.title || "Website Form";
  }

  function getFormAction(form) {
    var actionUrl = getManagedActionUrl(form);
    return actionUrl ? actionUrl.pathname + actionUrl.search : null;
  }

  function getFormStatusElement(form) {
    var existing = form.parentNode ? form.parentNode.querySelector("[data-form-status]") : null;
    if (existing) {
      return existing;
    }
    var statusEl = document.createElement("p");
    statusEl.className = "status-text";
    statusEl.setAttribute("data-form-status", "true");
    form.insertAdjacentElement("afterend", statusEl);
    return statusEl;
  }

  function updateFormStatus(form, text, state) {
    var statusEl = getFormStatusElement(form);
    if (!statusEl) {
      return;
    }
    statusEl.textContent = text;
    statusEl.dataset.state = state || "";
  }

  function dispatchManagedFormEvent(form, eventName, detail) {
    if (!form || !eventName) {
      return;
    }

    var managedEvent = null;
    if (typeof window.CustomEvent === "function") {
      managedEvent = new CustomEvent(eventName, { detail: detail || {} });
    } else if (document.createEvent) {
      managedEvent = document.createEvent("CustomEvent");
      managedEvent.initCustomEvent(eventName, false, false, detail || {});
    }

    if (managedEvent) {
      form.dispatchEvent(managedEvent);
    }
  }

  function clearTransientFormState(form) {
    if (form) {
      delete form.dataset.mainjsSubmitting;
    }
  }

  function clearAllTransientFormState() {
    managedForms.forEach(clearTransientFormState);
  }

  async function submitManagedForm(form) {
    if (form.dataset.mainjsSubmitting === "true") {
      return null;
    }

    if (typeof form.reportValidity === "function" && !form.reportValidity()) {
      return null;
    }

    form.dataset.mainjsSubmitting = "true";
    updateFormStatus(form, "Saving submission...", "info");

    try {
      await sendHeartbeat();
      syncVisitorIdInput(form);

      var action = getFormAction(form);
      if (!action) {
        throw new Error("Unsupported form action.");
      }

      var response = await fetch(action, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Accept": "application/json"
        },
        credentials: "same-origin",
        cache: "no-store",
        body: JSON.stringify({
          form_name: inferFormName(form),
          page_path: window.location.pathname,
          visitor_id: getVisitorId() || ensureTrackerInput(form).value || "",
          fields: collectFormFields(form)
        })
      });

      var data = await parseJsonResponse(response);
      if (!response.ok || !data || data.status !== "ok") {
        throw new Error((data && data.detail) || "Submission failed.");
      }

      applyVisitorIdentity(data);
      updateFormStatus(form, form.dataset.successMessage || "Submission saved.", "success");

      if (form.dataset.resetOnSuccess !== "false") {
        form.reset();
        syncVisitorIdInput(form);
      }

      dispatchManagedFormEvent(form, "mainjs:submit-success", {
        response: data
      });

      if (form.dataset.successRedirect) {
        window.location.assign(form.dataset.successRedirect);
      }

      return data;
    } catch (error) {
      dispatchManagedFormEvent(form, "mainjs:submit-error", {
        error: error
      });
      updateFormStatus(form, (error && error.message) || "Unable to submit right now.", "error");
      return null;
    } finally {
      delete form.dataset.mainjsSubmitting;
    }
  }

  function wireManagedForms() {
    managedForms = getManagedForms();
    managedForms.forEach(function (form, index) {
      if (!form.id) {
        form.id = "managed-form-" + String(index + 1);
      }
      ensureTrackerInput(form);

      if (form.dataset.mainjsSubmitBound === "true") {
        return;
      }

      form.dataset.mainjsSubmitBound = "true";
      form.addEventListener("submit", function (event) {
        event.preventDefault();
        submitManagedForm(form);
      });
    });
  }

  function syncNavigationState() {
    clearAllTransientFormState();
    syncVisitorIdInputs();
    sendHeartbeat();
    sendVisitorState();
    startHeartbeatLoop();
  }

  function scheduleNavigationSync() {
    if (navigationSyncTimerId !== null) {
      window.clearTimeout(navigationSyncTimerId);
    }
    navigationSyncTimerId = window.setTimeout(function () {
      navigationSyncTimerId = null;
      syncNavigationState();
    }, 0);
  }

  function onPageShow(event) {
    if (event && event.persisted) {
      window.location.reload();
      return;
    }
    scheduleNavigationSync();
  }

  function onVisibilityChange() {
    if (document.hidden) {
      sendBestEffortHeartbeat();
      return;
    }
    scheduleNavigationSync();
  }

  function onPageHide() {
    if (navigationSyncTimerId !== null) {
      window.clearTimeout(navigationSyncTimerId);
      navigationSyncTimerId = null;
    }
    sendBestEffortHeartbeat();
    closeVisitorStateSocket();
    stopHeartbeatLoop();
  }

  function onHistoryNavigation() {
    scheduleNavigationSync();
  }

  function registerLifecycleEvents() {
    window.addEventListener("pageshow", onPageShow);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("popstate", onHistoryNavigation);
    window.addEventListener("hashchange", onHistoryNavigation);
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  function init() {
    wireManagedForms();
    bindDigitOnlyInputs();
    syncVisitorIdInputs();
    registerLifecycleEvents();
    onPageShow();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
