/*
 * PLAYVERSE web client (PWA)
 *
 * Same Supabase project, same RPCs and same RLS as the Android app. This client
 * never invents totals: every price, invoice and state change is recalculated
 * and committed by PostgreSQL. The browser only renders and requests.
 */
(() => {
  "use strict";

  const CFG = window.PLAYVERSE_CONFIG || {};
  const BASE = String(CFG.SUPABASE_URL || "").replace(/\/+$/, "");
  const ANON = CFG.SUPABASE_PUBLISHABLE_KEY || "";
  const VERSION = CFG.APP_VERSION || "web";
  const POLL_MS = Number(CFG.POLL_MS || 10000);

  const LS = { session: "pv.session", device: "pv.device", lastEvent: "pv.lastEvent" };
  // Safari with "Block All Cookies" (and some in-app browsers) throws on every
  // localStorage access. Fall back to memory so the app still runs; only the
  // remembered login is lost when the tab closes.
  const mem = new Map();
  const store = {
    get(k) { try { return localStorage.getItem(k); } catch { return mem.has(k) ? mem.get(k) : null; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { mem.set(k, v); } },
    del(k) { try { localStorage.removeItem(k); } catch { mem.delete(k); } },
  };
  function storageBlocked() {
    try { localStorage.setItem("pv.probe", "1"); localStorage.removeItem("pv.probe"); return false; }
    catch { return true; }
  }
  const $ = (sel, root = document) => root.querySelector(sel);
  const appEl = $("#app");
  const bootEl = $("#boot");
  const toastEl = $("#toast");

  const state = {
    session: null,
    deviceId: null,
    profile: null,
    org: null,
    settings: null,
    services: [],
    stations: [],
    permissions: {},
    serverOffset: 0,
    lastEventId: 0,
    offline: false,
    view: "home",
    dashboard: null,
    board: [],
    bookings: [],
    invoices: [],
    booking: null,
    invoice: null,
    report: null,
    catalogue: null,
    sessionFilter: "all",
    bookingFilter: "all",
    draft: null,
    modal: false,
    polling: false,
    pollTimer: null,
    tickTimer: null,
    searchResults: [],
    notified: new Set(),
    busy: false,
  };
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  /* ------------------------------------------------------------------ */
  /* formatting                                                          */
  /* ------------------------------------------------------------------ */
  const esc = (v) => String(v == null ? "" : v).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));

  function money(paise) {
    const n = Number(paise || 0) / 100;
    return "₹" + n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function num(v) { const n = Number(v); return Number.isFinite(n) ? n : 0; }
  function uuid() {
    try {
      if (crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
    } catch { /* fall through */ }
    return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
      const r = (Math.random() * 16) | 0;
      return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
    });
  }
  function fmtTime(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", hour12: true, timeZone: "Asia/Kolkata" });
  }
  function fmtDay(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric", timeZone: "Asia/Kolkata" });
  }
  function fmtDayShort(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d)) return "";
    return d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", timeZone: "Asia/Kolkata" });
  }
  function todayISO() {
    return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
  }
  function chip(status) {
    const label = String(status || "").replace(/_/g, " ");
    return `<span class="chip ${esc(status)}"><span class="dot"></span>${esc(label)}</span>`;
  }
  function toast(msg, isError) {
    toastEl.textContent = msg || "";
    toastEl.className = "toast show" + (isError ? " err" : "");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { toastEl.className = "toast"; }, 3200);
  }

  /* ------------------------------------------------------------------ */
  /* api                                                                 */
  /* ------------------------------------------------------------------ */
  class ApiError extends Error {
    constructor(code, message) { super(message); this.code = code; }
  }

  function loadStored() {
    try { state.session = JSON.parse(store.get(LS.session) || "null"); } catch { state.session = null; }
    state.deviceId = store.get(LS.device) || null;
    state.lastEventId = Number(store.get(LS.lastEvent) || 0) || 0;
  }
  function saveSession(s) {
    state.session = s;
    if (s) store.set(LS.session, JSON.stringify(s));
    else store.del(LS.session);
  }
  function saveDevice(id) {
    state.deviceId = id;
    if (id) store.set(LS.device, id);
    else store.del(LS.device);
  }

  function saveSessionFromToken(json) {
    const access = json.access_token;
    if (!access) throw new ApiError("AUTH_REQUIRED", "Sign-in failed");
    const expiresIn = Number(json.expires_in || 3600);
    const user = json.user || {};
    saveSession({
      access,
      refresh: json.refresh_token || (state.session && state.session.refresh) || "",
      expiresAt: Date.now() + expiresIn * 1000,
      userId: user.id || (state.session && state.session.userId) || "",
      email: user.email || (state.session && state.session.email) || "",
    });
  }

  async function authFetch(path, body) {
    try {
      return await fetch(`${BASE}/auth/v1/${path}`, {
        method: "POST",
        headers: { apikey: ANON, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      throw new ApiError("NETWORK_ERROR", "Please check your internet connection and try again.");
    }
  }

  async function signIn(email, password) {
    const res = await authFetch("token?grant_type=password", {
      email: String(email || "").trim(),
      password,
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = "Could not sign in";
      try { const j = JSON.parse(text); msg = j.error_description || j.msg || j.message || msg; } catch { /* ignore */ }
      throw new ApiError("AUTH_REQUIRED", msg);
    }
    saveSessionFromToken(JSON.parse(text));
  }

  async function refreshSession() {
    if (!state.session || !state.session.refresh) throw new ApiError("AUTH_REQUIRED", "Please sign in again");
    // Network failures propagate as NETWORK_ERROR and keep the saved session.
    const res = await authFetch("token?grant_type=refresh_token", { refresh_token: state.session.refresh });
    const text = await res.text();
    if (!res.ok) { saveSession(null); throw new ApiError("AUTH_REQUIRED", "Session expired. Please sign in again."); }
    saveSessionFromToken(JSON.parse(text));
  }

  async function ensureToken() {
    if (!state.session || !state.session.access) throw new ApiError("AUTH_REQUIRED", "Please sign in");
    if (Date.now() >= Number(state.session.expiresAt || 0) - 60000) await refreshSession();
    return state.session.access;
  }

  const KNOWN_CODES = new Set(["AUTH_REQUIRED", "FORBIDDEN", "DEVICE_REVOKED", "VALIDATION_ERROR", "CONFLICT",
    "DUPLICATE_REQUEST", "INSUFFICIENT_PAYMENT", "SESSION_NOT_ACTIVE", "OFFER_ALREADY_REDEEMED",
    "PRINTER_HOST_OFFLINE", "STORAGE_ERROR", "SERVER_ERROR"]);

  /** PostgREST puts the SQL message at the top level; Edge Functions wrap it. */
  function restError(text) {
    let message = "Server error";
    let code = "SERVER_ERROR";
    try {
      const j = JSON.parse(text);
      if (j && j.error && typeof j.error === "object") {
        message = j.error.message || message;
        code = j.error.code || code;
      } else if (j) {
        message = j.message || j.error_description || j.msg || j.hint || message;
      }
    } catch { if (text) message = text.slice(0, 300); }
    const prefix = String(message).split(":")[0].trim();
    if (KNOWN_CODES.has(prefix)) code = prefix;
    if (!KNOWN_CODES.has(code)) code = "SERVER_ERROR";
    const clean = KNOWN_CODES.has(prefix)
      ? String(message).split(":").slice(1).join(":").trim() || message
      : message;
    return new ApiError(code, clean);
  }

  async function rpc(name, body = {}) {
    const token = await ensureToken();
    const headers = {
      apikey: ANON,
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };
    if (state.deviceId) headers["x-device-id"] = state.deviceId;
    let res;
    try {
      res = await fetch(`${BASE}/rest/v1/rpc/${name}`, { method: "POST", headers, body: JSON.stringify(body) });
    } catch {
      throw new ApiError("NETWORK_ERROR", "Please check your internet connection and try again.");
    }
    const text = await res.text();
    if (!res.ok) throw restError(text);
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
  }

  async function invoke(name, payload) {
    const token = await ensureToken();
    let res;
    try {
      res = await fetch(`${BASE}/functions/v1/${name}`, {
        method: "POST",
        headers: { apikey: ANON, authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ apiVersion: 1, requestId: uuid(), payload }),
      });
    } catch {
      throw new ApiError("NETWORK_ERROR", "Please check your internet connection and try again.");
    }
    const text = await res.text();
    if (!res.ok) throw restError(text);
    return text ? JSON.parse(text) : null;
  }

  /* ------------------------------------------------------------------ */
  /* startup                                                             */
  /* ------------------------------------------------------------------ */
  function boot() {
    loadStored();
    // Register before sign-in so the shell is cached for an offline open and the
    // home-screen install has a service worker even on the first visit.
    registerServiceWorker();
    if (!BASE || !ANON) { showLogin("config.js is missing the Supabase URL or publishable key."); return; }
    if (!state.session || !state.session.access) { showLogin(); return; }
    const note = bootEl.querySelector("#bootNote");
    if (note) note.textContent = "Signing in…";
    (async () => {
      try {
        await startSession();
        start();
      } catch (err) {
        if (err.code === "NETWORK_ERROR") {
          // Keep the saved login in storage and retry as soon as we are online.
          showLogin("You are offline. The app will retry when the connection returns.");
          window.addEventListener("online", () => boot(), { once: true });
        } else {
          saveSession(null);
          showLogin(err.message);
        }
      }
    })();
  }

  /** Token -> registered device -> bootstrap. Safe to call again after a revocation. */
  async function startSession() {
    await ensureToken();
    await ensureDevice();
    try {
      await loadBootstrap();
    } catch (err) {
      if (err.code !== "DEVICE_REVOKED") throw err;
      // The stored device was revoked: register a fresh one once and retry.
      saveDevice(null);
      await ensureDevice();
      await loadBootstrap();
    }
  }

  async function ensureDevice() {
    await ensureToken();
    const name = isIOS ? "PLAYVERSE iPhone/iPad" : "PLAYVERSE Web";
    const args = {
      p_name: name,
      p_type: "phone",
      p_app_version: VERSION,
      p_is_print_host: false,
    };
    if (state.deviceId) args.p_device_id = state.deviceId;
    const d = await rpc("register_device", args);
    if (d && d.id) saveDevice(d.id);
  }

  async function loadBootstrap() {
    const data = await rpc("get_bootstrap_data");
    state.profile = data.profile || null;
    state.org = data.organization || null;
    state.settings = data.settings || null;
    state.services = data.services || [];
    state.stations = data.stations || [];
    state.permissions = data.permissions || {};
    if (data.server_time) state.serverOffset = new Date(data.server_time).getTime() - Date.now();
    if (typeof data.last_event_id === "number") state.lastEventId = data.last_event_id;
    if (data.device && data.device.id) saveDevice(data.device.id);
  }

  function start() {
    bootEl.hidden = true;
    appEl.hidden = false;
    state.view = "home";
    state.modal = false;
    if (window.Notification && Notification.permission === "default") {
      // Ask on the first real interaction, not during page load.
      document.addEventListener("pointerdown", askNotifyOnce, { once: true });
    }
    renderShell();
    startPolling();
    startTicking();
  }

  function askNotifyOnce() {
    if (window.Notification && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
  }

  function registerServiceWorker() {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("sw.js").catch(() => {});
    }
  }

  /* ------------------------------------------------------------------ */
  /* polling + timers                                                    */
  /* ------------------------------------------------------------------ */
  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(poll, POLL_MS);
    poll();
  }
  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }
  function startTicking() {
    if (state.tickTimer) clearInterval(state.tickTimer);
    state.tickTimer = setInterval(tickTimers, 1000);
  }
  function stopAll() {
    stopPolling();
    if (state.tickTimer) { clearInterval(state.tickTimer); state.tickTimer = null; }
  }

  let heartbeatTick = 0;
  async function poll() {
    if (state.polling || !state.session) return;
    state.polling = true;
    try {
      await ensureToken();
      if (state.deviceId && ++heartbeatTick % 3 === 0) {
        rpc("heartbeat_device", { p_device_id: state.deviceId }).catch(() => {});
      }
      // Server-side clock: also runs by pg_cron; calling it keeps the screen instant.
      await Promise.all([
        rpc("auto_close_expired_sessions", {}).catch(() => {}),
        rpc("auto_cancel_unstarted_bookings", {}).catch(() => {}),
      ]);
      const events = await rpc("get_events_since", { p_last_event_id: state.lastEventId, p_limit: 200 }).catch(() => []);
      if (Array.isArray(events) && events.length) {
        const newest = Number(events[events.length - 1].id || 0);
        if (newest > state.lastEventId) {
          state.lastEventId = newest;
          store.set(LS.lastEvent, String(newest));
        }
      }
      state.offline = false;
      await refreshCurrentData();
    } catch (err) {
      state.offline = true;
      if (err.code === "AUTH_REQUIRED") { showLogin("Session expired. Please sign in again."); return; }
    } finally {
      state.polling = false;
      updateSync();
    }
  }

  async function refreshCurrentData() {
    const staticViews = ["book", "settings", "catalogue", "reports"];
    if (state.modal || staticViews.includes(state.view)) { renderTop(); return; }
    try {
      state.dashboard = await rpc("get_dashboard_summary");
      const refreshable = ["home", "sessions", "bookings", "invoices", "booking", "invoice"];
      if (!refreshable.includes(state.view)) { renderTop(); return; }
      if (state.view === "sessions" || state.view === "home") {
        // Also refreshed on Home so a finishing timer raises its alert there.
        state.board = await rpc("list_sessions_board", { p_include_completed: false }) || [];
        noticeExpired();
      } else if (state.view === "bookings") {
        state.bookings = await rpc("list_bookings_recent", { p_limit: 50 }) || [];
      } else if (state.view === "invoices") {
        state.invoices = await rpc("list_invoices_recent", { p_limit: 50 }) || [];
      } else if (state.view === "booking" && state.booking) {
        state.booking = await rpc("get_booking_detail", { p_booking_id: state.booking.booking.id });
      }
      render();
    } catch { renderTop(); /* keep the last good data on screen */ }
  }

  function tickTimers() {
    document.querySelectorAll('.timer[data-deadline], .timer[data-mode="up"]').forEach((el) => {
      if (el.dataset.mode === "up") {
        el.textContent = elapsed(el.dataset.started);
        return;
      }
      const ms = remainingMs(el.dataset.deadline);
      el.textContent = ms > 0 ? countdown(ms) : "Time up";
      el.classList.toggle("over", ms <= 0);
      el.classList.toggle("soon", ms > 0 && ms <= 10 * 60 * 1000);
    });
  }
  function remainingMs(iso) {
    if (!iso) return Infinity;
    const end = Date.parse(iso);
    if (isNaN(end)) return Infinity;
    return end - (Date.now() + state.serverOffset);
  }
  function countdown(ms) {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const mm = String(m).padStart(2, "0");
    const ss = String(s).padStart(2, "0");
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  }
  function elapsed(iso) {
    if (!iso) return "—";
    const start = Date.parse(iso);
    if (isNaN(start)) return "—";
    return countdown((Date.now() + state.serverOffset) - start);
  }

  function noticeExpired() {
    for (const s of state.board) {
      if (!s || !s.session_id) continue;
      const ms = remainingMs(s.deadline_at);
      if ((s.status === "expired" || (s.status === "running" && ms <= 0)) && !state.notified.has(s.session_id)) {
        state.notified.add(s.session_id);
        notify("Time is up", `${s.service_name || "Game"} — ${s.customer_name || "customer"}`);
      }
    }
  }

  function notify(title, body) {
    try {
      if (!("Notification" in window) || Notification.permission !== "granted") return;
      if (navigator.serviceWorker && navigator.serviceWorker.ready) {
        navigator.serviceWorker.ready.then((reg) => {
          if (reg.showNotification) {
            reg.showNotification(title, {
              body,
              icon: "icons/icon-192.png",
              badge: "icons/icon-192.png",
              tag: title + body,
            });
            return;
          }
          new Notification(title, { body, icon: "icons/icon-192.png" });
        }).catch(() => {});
      } else {
        new Notification(title, { body, icon: "icons/icon-192.png" });
      }
    } catch { /* notifications are a nicety, never a failure */ }
  }

  /* ------------------------------------------------------------------ */
  /* shell + navigation                                                  */
  /* ------------------------------------------------------------------ */
  function svgIcon(inner) {
    return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ` +
      `stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
  }
  const NAV = [
    { id: "home", label: "Home", ico: svgIcon('<path d="M3 10.5 12 3l9 7.5V20a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z"/>') },
    { id: "book", label: "Book", ico: svgIcon('<circle cx="12" cy="12" r="8.5"/><path d="M12 8v8M8 12h8"/>') },
    { id: "sessions", label: "Sessions", ico: svgIcon('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>') },
    { id: "invoices", label: "Invoices", ico: svgIcon('<rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h4"/>') },
    { id: "more", label: "More", ico: svgIcon('<path d="M5 12h.01M12 12h.01M19 12h.01" stroke-width="3"/>') },
  ];

  function renderShell() {
    appEl.innerHTML = `
      <div class="shell">
        <header class="topbar"><div class="topbar-inner" id="topbar"></div></header>
        <main class="content" id="content"></main>
        <nav class="nav" id="nav">
          ${NAV.map((n) => `<button data-act="nav" data-view="${n.id}" data-nav="${n.id}">
            <span class="ico">${n.ico}</span><span>${n.label}</span></button>`).join("")}
        </nav>
      </div>`;
    render();
  }

  function navTitle(view) {
    return ({
      home: "Dashboard", book: "New booking", sessions: "Sessions", invoices: "Invoices",
      more: "More", bookings: "Bookings", reports: "Reports", catalogue: "Catalogue",
      settings: "Settings", booking: "Booking", invoice: "Invoice",
    })[view] || "PLAYVERSE";
  }

  function renderTop() {
    const top = $("#topbar");
    if (!top) return;
    const role = state.profile ? String(state.profile.role || "").toUpperCase() : "";
    top.innerHTML = `
      <img src="icons/icon-192.png" alt="" />
      <div class="topbar-title">${esc(navTitle(state.view))}
        <small>${esc(state.org ? state.org.name : "PLAYVERSE")}${role ? " · " + esc(role) : ""}</small>
      </div>
      <span class="sync ${state.offline ? "off" : ""}" id="sync"><span class="dot"></span>${state.offline ? "Offline" : "Online"}</span>`;
    document.querySelectorAll("[data-nav]").forEach((b) => {
      const group = { home: "home", book: "book", sessions: "sessions", invoices: "invoices", more: "more" };
      let active = b.dataset.view === state.view;
      if (!active) {
        const inMore = ["bookings", "reports", "catalogue", "settings"].includes(state.view);
        if (b.dataset.view === "more" && inMore) active = true;
        if (b.dataset.view === "invoices" && state.view === "invoice") active = true;
      }
      b.classList.toggle("active", active);
    });
  }

  function updateSync() {
    const el = $("#sync");
    if (!el) return;
    el.className = "sync" + (state.offline ? " off" : "");
    el.innerHTML = `<span class="dot"></span>${state.offline ? "Offline" : "Online"}`;
  }

  function render() {
    renderTop();
    const c = $("#content");
    if (!c) return;
    const map = {
      home: renderHome, book: renderBook, sessions: renderSessions, invoices: renderInvoices,
      more: renderMore, bookings: renderBookings, reports: renderReports, catalogue: renderCatalogue,
      settings: renderSettings, booking: renderBooking, invoice: renderInvoice,
    };
    try {
      c.innerHTML = (map[state.view] || renderHome)();
    } catch (err) {
      console.error(err);
      c.innerHTML = `<div class="banner err">Could not draw this screen. ${esc(err.message)}</div>`;
    }
    tickTimers();
    if (state.view === "home" && !state.dashboard) loadHome();
  }

  function go(view) {
    state.view = view;
    if (view !== "booking") state.booking = null;
    if (view !== "invoice") state.invoice = null;
    state.modal = false;
    render();
    window.scrollTo(0, 0);
    if (view === "home") loadHome();
    if (view === "book") loadBook();
    if (view === "sessions") loadSessions();
    if (view === "bookings") loadBookings();
    if (view === "invoices") loadInvoices();
    if (view === "catalogue") loadCatalogue();
  }

  async function loadHome() {
    try { state.dashboard = await rpc("get_dashboard_summary"); } catch { /* keep */ }
    if (state.view === "home") render();
  }
  async function loadSessions() {
    try { state.board = await rpc("list_sessions_board", { p_include_completed: false }) || []; noticeExpired(); }
    catch (e) { toast(e.message, true); }
    if (state.view === "sessions") render();
  }
  async function loadBookings() {
    try { state.bookings = await rpc("list_bookings_recent", { p_limit: 50 }) || []; }
    catch (e) { toast(e.message, true); }
    if (state.view === "bookings") render();
  }
  async function loadInvoices() {
    try { state.invoices = await rpc("list_invoices_recent", { p_limit: 50 }) || []; }
    catch (e) { toast(e.message, true); }
    if (state.view === "invoices") render();
  }
  async function loadCatalogue() {
    try {
      const [services, stations] = await Promise.all([
        rpc("list_services", { p_include_inactive: true }),
        rpc("list_stations"),
      ]);
      state.catalogue = { services: services || [], stations: stations || [] };
    } catch (e) { toast(e.message, true); }
    if (state.view === "catalogue") render();
  }

  /* ------------------------------------------------------------------ */
  /* home                                                                */
  /* ------------------------------------------------------------------ */
  function renderHome() {
    const d = state.dashboard;
    if (!d) return `<div class="empty"><div class="e-title">Loading dashboard</div><div>One moment.</div></div>`;
    const t = d.today || {};
    const s = d.sessions || {};
    const recent = d.recent_bookings || [];
    const pend = d.pending || {};
    const pendingAmt = Number(pend.amount_paise || 0);
    const pendingCount = Number(pend.count || 0);
    return `
      <div class="grid four">
        <div class="kpi"><div class="label">Today's collection</div><div class="value">${money(t.collection_paise)}</div>
          <div class="small muted">Cash ${money(t.cash_paise)} · UPI ${money(t.upi_paise)}</div></div>
        <div class="kpi tap" data-act="nav" data-view="bookings"><div class="label">Bookings today</div><div class="value">${num(t.bookings)}</div>
          <div class="small muted">Tap to open the list</div></div>
        <div class="kpi tap" data-act="sessions-filter" data-filter="running"><div class="label">Running now</div><div class="value">${num(s.running)}</div>
          <div class="small muted">${num(s.paused)} paused · ${num(s.waiting)} waiting</div></div>
        <div class="kpi tap" data-act="sessions-filter" data-filter="soon"><div class="label">Expiring soon</div><div class="value">${num(s.expiring_soon)}</div>
          <div class="small muted">${num(s.expired)} expired</div></div>
      </div>

      ${pendingCount > 0 ? `
      <div class="kpi tap" data-act="nav" data-view="bookings" data-filter="pending" style="margin-top:12px">
        <div class="label">Pending collection</div>
        <div class="value neg">${money(pendingAmt)}</div>
        <div class="small muted">${num(pendingCount)} booking${pendingCount === 1 ? "" : "s"} still owe money — tap to collect</div>
      </div>` : ""}

      <div class="grid two" style="margin-top:12px">
        <button class="btn primary big block" data-act="nav" data-view="book">New booking</button>
        <button class="btn big block" data-act="nav" data-view="sessions">Open session board</button>
      </div>

      <div class="section-head"><h2>Recent bookings</h2>
        <button class="link" data-act="nav" data-view="bookings">View all</button></div>
      <div class="card tight">
        ${recent.length ? recent.map((b) => `
          <button class="row" data-act="open-booking" data-id="${esc(b.id)}">
            <div class="grow">
              <div class="title">${esc(b.customer_name)} <span class="muted small">#${esc(b.booking_number)}</span></div>
              <div class="meta">${esc(fmtTime(b.created_at))} · ${chip(b.status)}</div>
            </div>
            <div class="amt">${money(b.total_paise)}</div>
          </button>`).join("") : `<div class="empty">No bookings yet. Create the first one.</div>`}
      </div>

      <div class="banner info small">Refunded today: ${money(t.refunds_paise)} across ${num(t.refund_count)} refund(s).</div>
    `;
  }

  /* ------------------------------------------------------------------ */
  /* sessions                                                            */
  /* ------------------------------------------------------------------ */
  function renderSessions() {
    const filter = state.sessionFilter;
    let rows = state.board || [];
    if (filter === "running") rows = rows.filter((x) => x.status === "running");
    if (filter === "paused") rows = rows.filter((x) => x.status === "paused");
    if (filter === "expired") rows = rows.filter((x) => x.status === "expired");
    if (filter === "waiting") rows = rows.filter((x) => x.status === "pending_start");
    if (filter === "soon") rows = rows.filter((x) => x.status === "running" && remainingMs(x.deadline_at) <= 10 * 60 * 1000);
    const counts = {
      all: (state.board || []).length,
      running: (state.board || []).filter((x) => x.status === "running").length,
      paused: (state.board || []).filter((x) => x.status === "paused").length,
      expired: (state.board || []).filter((x) => x.status === "expired").length,
      waiting: (state.board || []).filter((x) => x.status === "pending_start").length,
      soon: (state.board || []).filter((x) => x.status === "running" && remainingMs(x.deadline_at) <= 10 * 60 * 1000).length,
    };
    return `
      <div class="pill-row">
        ${["all", "running", "soon", "paused", "waiting", "expired"].map((f) => `
          <button class="pill ${filter === f ? "on" : ""}" data-act="sessions-filter" data-filter="${f}">
            ${f === "soon" ? "Expiring" : f.charAt(0).toUpperCase() + f.slice(1)} (${counts[f]})</button>`).join("")}
      </div>
      <div style="height:12px"></div>
      ${rows.length ? rows.map(sessionCard).join("") : `<div class="empty">
        <div class="e-title">Nothing to show</div><div>No sessions match this filter.</div></div>`}
    `;
  }

  function sessionCard(s) {
    const started = s.started_at;
    let timer;
    if (s.status === "paused" && s.deadline_at) {
      // While paused the deadline is frozen; resume shifts it by the paused time.
      const end = Date.parse(s.deadline_at);
      const pausedAt = Date.parse(s.paused_at || new Date().toISOString());
      const left = isNaN(end) || isNaN(pausedAt) ? 0 : end - pausedAt;
      timer = `<div><div class="timer">${esc(countdown(Math.max(0, left)))}</div>
        <div class="small muted right">paused</div></div>`;
    } else if (s.billing_type === "per_round") {
      timer = `<div><div class="timer" style="font-size:22px">${num(s.rounds_completed)}<span class="muted" style="font-size:14px"> / ${num(s.rounds_total) || "—"}</span></div>
        <div class="small muted right">rounds</div></div>`;
    } else if (s.deadline_at) {
      timer = `<div class="timer" data-deadline="${esc(s.deadline_at)}"></div>`;
    } else {
      timer = `<div class="timer" data-mode="up" data-started="${esc(started || "")}"></div>`;
    }
    const actions = [];
    if (s.status === "pending_start") actions.push(btn("Start", "sess-start", s.session_id, "primary"));
    if (s.status === "running") {
      actions.push(btn("Pause", "sess-pause", s.session_id));
      actions.push(btn("Extend", "sess-extend", s.session_id));
      actions.push(btn("End session", "sess-end", s.session_id, "danger"));
    }
    if (s.status === "paused") {
      actions.push(btn("Resume", "sess-resume", s.session_id, "blue"));
      actions.push(btn("Extend", "sess-extend", s.session_id));
      actions.push(btn("End session", "sess-end", s.session_id, "danger"));
    }
    if (s.status === "expired") {
      actions.push(btn("Extend", "sess-extend", s.session_id, "primary"));
      actions.push(btn("End session", "sess-end", s.session_id, "danger"));
    }
    if (s.customer_mobile) {
      actions.push(`<a class="btn small" href="tel:${esc(s.customer_mobile)}">Call</a>`);
      actions.push(`<a class="btn small" href="${waLink(s.customer_mobile, s)}" target="_blank" rel="noopener">WhatsApp</a>`);
    }
    return `
      <div class="session ${esc(s.status)}">
        <div class="session-top">
          <div class="grow">
            <div class="session-game">${esc(s.service_name || "Game")} ${s.station_name ? `<span class="muted small">· ${esc(s.station_name)}</span>` : ""}</div>
            <div class="session-sub">${esc(s.customer_name || "")}${s.customer_mobile ? " · " + esc(s.customer_mobile) : ""}</div>
            <div style="margin-top:6px">${chip(s.status)} <span class="small muted">${esc(s.staff_name || "Unassigned")}</span></div>
          </div>
          ${timer}
        </div>
        <div class="session-actions">${actions.join("")}</div>
      </div>`;
  }
  function btn(label, act, id, cls) {
    return `<button class="btn small ${cls || ""}" data-act="${act}" data-id="${esc(id)}">${esc(label)}</button>`;
  }
  function waLink(mobile, s) {
    const digits = String(mobile).replace(/\D/g, "");
    const intl = digits.length === 10 ? "91" + digits : digits;
    const msg = encodeURIComponent(`Hello ${s.customer_name || ""}, your ${s.service_name || "game"} timer at PLAYVERSE has finished. Thank you for visiting!`);
    return `https://wa.me/${intl}?text=${msg}`;
  }

  async function sessionAction(act, id) {
    if (state.busy) return;
    if (act === "sess-end" && !confirm("End this session now?")) return;
    state.busy = true;
    try {
      const rq = { p_request_id: uuid(), p_session_id: id };
      if (act === "sess-start") await rpc("start_session", rq);
      if (act === "sess-pause") await rpc("pause_session", rq);
      if (act === "sess-resume") await rpc("resume_session", rq);
      if (act === "sess-end") await rpc("complete_session", rq);
      toast("Updated");
      await loadSessions();
    } catch (e) { toast(e.message, true); }
    finally { state.busy = false; }
  }

  async function openExtend(sessionId) {
    const s = (state.board || []).find((x) => x.session_id === sessionId) || {};
    let svc = null;
    try {
      // The board row does not carry the price rule, so read the session item.
      const detail = await rpc("get_session_detail", { p_session_id: sessionId });
      const sid = detail && detail.item && detail.item.service_id;
      if (sid) {
        svc = state.services.find((x) => x.id === sid) ||
          ((state.catalogue && state.catalogue.services) || []).find((x) => x.id === sid) || null;
        if (!svc) {
          const all = await rpc("list_services", { p_include_inactive: true }) || [];
          svc = all.find((x) => x.id === sid) || null;
        }
      }
    } catch { /* fall back to the board row */ }
    const isRound = svc ? svc.billing_type === "per_round" : String(s.billing_type || "") === "per_round";
    const inc = Math.max(1, num(svc && svc.increment_quantity) || 1);
    const unit = (svc && svc.unit_label) || (isRound ? "rounds" : "minutes");
    const halfPrice = num(svc && svc.half_duration_price_paise);
    const allowHalf = !isRound && !!svc && svc.allow_half_duration === true &&
      halfPrice > 0 && inc % 2 === 0;
    const halfUnits = allowHalf ? inc / 2 : 0;
    const rule = svc
      ? `<p class="small muted" style="margin:-4px 0 10px">${allowHalf
          ? `${money(halfPrice)} for ${halfUnits} ${esc(unit)}, or ${money(svc.base_price_paise)} per ${esc(String(inc))} ${esc(unit)}.`
          : `${money(svc.base_price_paise)} per ${esc(String(inc))} ${esc(unit)}.`} The server charges the exact amount.</p>`
      : "";
    const halfChoice = allowHalf
      ? `<div class="field">
          <label>Block</label>
          <div class="seg" id="extPreset">
            <button type="button" data-qty="${halfUnits}">${halfUnits} ${esc(unit)} · ${money(halfPrice)}</button>
            <button type="button" class="on" data-qty="${inc}">${inc} ${esc(unit)} · ${money(svc.base_price_paise)}</button>
          </div>
        </div>`
      : "";
    openSheet(`Extend ${s.service_name || "session"}`, `
      ${halfChoice}
      <div class="field">
        <label>${isRound ? "Extra rounds" : "Extra minutes"} (paid before it is added)</label>
        <input class="input" id="extAmount" type="number" inputmode="numeric" min="${esc(String(halfUnits || inc))}" step="${esc(String(halfUnits || inc))}" value="${esc(String(inc))}" />
      </div>
      ${rule}
      <div class="field">
        <label>Payment method</label>
        <div class="seg" id="extMethod">
          <button type="button" class="on" data-method="cash">Cash</button>
          <button type="button" data-method="upi">UPI</button>
        </div>
      </div>
      <div class="field"><label>UPI reference (optional)</label><input class="input" id="extUpi" placeholder="Optional" /></div>
      <button class="btn primary block big" data-act="sess-extend-confirm" data-id="${esc(sessionId)}" data-round="${isRound ? "1" : "0"}" data-inc="${esc(String(inc))}" data-half="${esc(String(halfUnits))}" data-price="${esc(String(num(svc && svc.base_price_paise)))}" data-half-price="${esc(String(halfPrice))}">Add time</button>
    `);
    document.querySelectorAll("#extPreset button").forEach((b) => {
      b.addEventListener("click", () => {
        document.querySelectorAll("#extPreset button").forEach((x) => x.classList.remove("on"));
        b.classList.add("on");
        const inp = $("#extAmount");
        if (inp) inp.value = b.dataset.qty;
      });
    });
    document.querySelectorAll("#extMethod button").forEach((b) => {
      b.addEventListener("click", () => {
        document.querySelectorAll("#extMethod button").forEach((x) => x.classList.remove("on"));
        b.classList.add("on");
      });
    });
  }

  async function extendConfirm(id, isRound, rule) {
    const amount = Number(($("#extAmount") || {}).value || 0);
    const methodBtn = document.querySelector("#extMethod button.on");
    const method = methodBtn ? methodBtn.dataset.method : "cash";
    const upi = (($("#extUpi") || {}).value || "").trim();
    const inc = Math.max(1, Number(rule && rule.inc) || 1);
    const half = Number(rule && rule.half) || 0;
    const isHalf = !isRound && half > 0 && amount === half;
    if (!amount || amount < 1) { toast("Enter a valid amount", true); return; }
    if (!isHalf && amount % inc !== 0) {
      toast(half > 0 ? `Enter ${half} minutes or a multiple of ${inc}` : `Enter a multiple of ${inc}`, true);
      return;
    }
    state.busy = true;
    try {
      await rpc("extend_session_with_payment", {
        p_request_id: uuid(),
        p_session_id: id,
        p_extra_minutes: isRound ? 0 : amount,
        p_extra_rounds: isRound ? amount : 0,
        p_method: method,
        p_upi_reference: upi,
      });
      closeSheet();
      toast("Session extended");
      await loadSessions();
    } catch (e) { toast(e.message, true); }
    finally { state.busy = false; }
  }

  /* ------------------------------------------------------------------ */
  /* new booking                                                         */
  /* ------------------------------------------------------------------ */
  function blankDraft() {
    return {
      customer: null, lines: [], method: "cash", upi: "", discountPaise: 0,
      offers: [], entitlementId: null, search: "", newName: "", newMobile: "",
    };
  }

  /** Rate line for a service, including the half-duration price when enabled. */
  function rateLabel(svc) {
    const base = money(svc.base_price_paise);
    const unit = svc.unit_label || "";
    const min = Math.max(1, Number(svc.min_quantity) || 1);
    const inc = Math.max(1, Number(svc.increment_quantity) || 1);
    const half = Number(svc.half_duration_price_paise || 0);
    if (svc.billing_type === "per_session") return base + " / session";
    if (svc.billing_type === "per_round") return base + " / " + inc + " " + unit;
    if (svc.allow_half_duration && half > 0 && min % 2 === 0 && min / 2 !== min) {
      return money(half) + " / " + (min / 2) + " " + unit + " · " + base + " / " + min + " " + unit;
    }
    return base + " / " + inc + " " + unit;
  }

  async function loadBook() {
    if (!state.draft) state.draft = blankDraft();
    if (!state.services.length) { try { await loadBootstrap(); } catch { /* ignore */ } }
    if (state.view === "book") render();
  }

  function lineTotal(line) {
    const svc = state.services.find((s) => s.id === line.serviceId);
    if (!svc) return 0;
    const qty = Number(line.quantity) || 0;
    if (svc.billing_type === "per_session") return qty === 1 ? Number(svc.base_price_paise) : 0;
    if (qty < (Number(svc.min_quantity) || 1)) return 0;
    if (svc.allow_half_duration && svc.half_duration_price_paise != null && qty * 2 === Number(svc.min_quantity)) {
      return Number(svc.half_duration_price_paise);
    }
    const inc = Math.max(1, Number(svc.increment_quantity) || 1);
    if ((qty - (Number(svc.min_quantity) || 1)) % inc !== 0) return 0;
    return Math.floor(qty / inc) * Number(svc.base_price_paise || 0);
  }
  function draftSubtotal() { return ((state.draft && state.draft.lines) || []).reduce((n, l) => n + lineTotal(l), 0); }
  function draftTotal() {
    const d = state.draft || {};
    const sub = draftSubtotal();
    const disc = Math.min(Number(d.discountPaise) || 0, sub);
    const s = state.settings || {};
    let tax = 0;
    if (s.tax_enabled) tax = Math.round((sub - disc) * Number(s.tax_percent || 0) / 100);
    return { subtotal: sub, discount: disc, tax, total: sub - disc + tax };
  }

  function renderBook() {
    const d = state.draft || blankDraft();
    const t = draftTotal();
    return `
      <div class="card">
        <div class="card-title">1 · Customer</div>
        ${d.customer ? `
          <div class="row" style="border:0;padding-top:0">
            <div class="grow"><div class="title">${esc(d.customer.name)}</div>
              <div class="meta">${esc(d.customer.mobile)}</div></div>
            <button class="btn small" data-act="draft-clear-customer">Change</button>
          </div>` : `
          <div class="field">
            <label>Search name or mobile</label>
            <input class="input" id="custSearch" value="${esc(d.search || "")}" placeholder="Start typing a name or mobile" autocomplete="off" />
            <div id="custResults" class="search-list"></div>
          </div>
          <div class="divider"></div>
          <div class="small muted" style="margin:8px 0 6px"><b>New customer</b></div>
          <div class="field"><label>Full name</label><input class="input" id="newCustName" value="${esc(d.newName || "")}" /></div>
          <div class="field"><label>Mobile</label><input class="input" id="newCustMobile" type="tel" inputmode="numeric" value="${esc(d.newMobile || "")}" /></div>
          <p class="small muted" style="margin:0">Fill name and mobile and continue below. The customer is saved when you confirm the booking.</p>`}
      </div>

      ${d.offers && d.offers.length ? `<div class="banner info">
        <b>Offer available</b>
        ${d.offers.map((o) => {
          const ent = o.entitlement || {};
          const promo = o.promotion || {};
          const eid = ent.id || o.entitlement_id || o.id;
          return `<div class="check">
            <input type="checkbox" data-act="draft-offer" data-id="${esc(eid)}" ${d.entitlementId === eid ? "checked" : ""} />
            <label>${esc(promo.title || "Apply eligible reward")}${promo.reward_service_name ? " — " + esc(promo.reward_service_name) : ""}</label>
          </div>`;
        }).join("")}
      </div>` : ""}

      <div class="card">
        <div class="card-title">2 · Games and duration</div>
        ${(d.lines || []).map((l, i) => lineEditor(l, i)).join("") || `<div class="empty small">Add a game to begin.</div>`}
        <select class="select" id="addService" style="margin-top:8px">
          <option value="">Add a game…</option>
          ${state.services.filter((s) => s.active).map((s) => `<option value="${esc(s.id)}">${esc(s.name)} — ${esc(rateLabel(s))}</option>`).join("")}
        </select>
        <button class="btn block" style="margin-top:8px" data-act="draft-add-line">Add game</button>
      </div>

      <div class="card">
        <div class="card-title">3 · Payment</div>
        <div class="field">
          <div class="seg" id="payMethod">
            <button type="button" class="${d.method === "cash" ? "on" : ""}" data-method="cash">Cash</button>
            <button type="button" class="${d.method === "upi" ? "on" : ""}" data-method="upi">UPI</button>
            <button type="button" class="${d.method === "not_paid" ? "on" : ""}" data-method="not_paid">Not paid</button>
          </div>
        </div>
        <div class="field" id="upiWrap" style="${d.method === "upi" ? "" : "display:none"}">
          <label>UPI reference (optional)</label><input class="input" id="payUpi" value="${esc(d.upi || "")}" placeholder="Optional" />
        </div>
        <div class="field">
          <label>Discount (₹, optional)</label>
          <input class="input" id="discountInput" type="number" inputmode="decimal" min="0" step="0.01" value="${d.discountPaise ? d.discountPaise / 100 : ""}" placeholder="0.00" />
        </div>
        <div class="totals">
          <div class="kv"><span class="k">Subtotal</span><span class="v" id="tSub">${money(t.subtotal)}</span></div>
          <div class="kv" id="tDiscRow" style="${t.discount ? "" : "display:none"}"><span class="k">Discount</span><span class="v neg" id="tDisc">- ${money(t.discount)}</span></div>
          <div class="kv" id="tTaxRow" style="${t.tax ? "" : "display:none"}"><span class="k">Tax</span><span class="v" id="tTax">${money(t.tax)}</span></div>
          <div class="kv big"><span class="k">Total</span><span class="v" id="tTotal">${money(t.total)}</span></div>
        </div>
        <button class="btn primary block big" style="margin-top:12px" id="payBtn" data-act="draft-pay" ${d.lines.length ? "" : "disabled"}>${d.method === "not_paid" ? "Confirm booking" : "Collect and create booking"}</button>
        <p class="small muted" id="payNote" style="margin:8px 0 0">${d.method === "not_paid"
          ? "Booking is confirmed without payment. Collect the amount later from the booking."
          : "The server recalculates every price and validates the payment; this total is a preview."}</p>
      </div>`;
  }

  function lineEditor(line, i) {
    const svc = state.services.find((s) => s.id === line.serviceId);
    if (!svc) return "";
    const qty = Number(line.quantity) || 1;
    const inc = Math.max(1, Number(svc.increment_quantity) || 1);
    const min = Math.max(1, Number(svc.min_quantity) || 1);
    const unit = svc.unit_label || "";
    const halfPrice = Number(svc.half_duration_price_paise || 0);
    const halfEligible = svc.billing_type !== "per_session" && svc.billing_type !== "per_round" &&
      svc.allow_half_duration && halfPrice > 0 && min % 2 === 0 && min / 2 !== min;
    const halfQty = min / 2;
    const isHalf = halfEligible && qty === halfQty;
    const stationOptions = state.stations
      .filter((st) => st.service_id === svc.id || !st.service_id)
      .map((st) => `<option value="${esc(st.id)}" ${line.stationId === st.id ? "selected" : ""}>${esc(st.name)}</option>`).join("");
    const stepper = svc.billing_type === "per_session"
      ? `<div class="stepper"><span style="min-width:auto;padding:0 14px">1 ${esc(unit || "session")}</span></div>`
      : halfEligible
        ? `<div class="duration-wrap">
            <div class="seg mini">
              <button type="button" class="${isHalf ? "on" : ""}" data-act="draft-set-qty" data-i="${i}" data-qty="${halfQty}">${halfQty} ${esc(unit)} · ${money(halfPrice)}</button>
              <button type="button" class="${isHalf ? "" : "on"}" data-act="draft-set-qty" data-i="${i}" data-qty="${min}">${min} ${esc(unit)} · ${money(svc.base_price_paise)}</button>
            </div>
            ${isHalf ? "" : `<div class="stepper">
              <button data-act="draft-qty" data-i="${i}" data-delta="${-inc}">−</button>
              <span>${qty} ${esc(unit)}</span>
              <button data-act="draft-qty" data-i="${i}" data-delta="${inc}">+</button>
            </div>`}
          </div>`
        : `<div class="stepper">
            <button data-act="draft-qty" data-i="${i}" data-delta="${-inc}">−</button>
            <span>${qty} ${esc(unit)}</span>
            <button data-act="draft-qty" data-i="${i}" data-delta="${inc}">+</button>
          </div>`;
    return `
      <div class="line-item">
        <div class="top"><span class="name">${esc(svc.name)}</span><span class="amt">${money(lineTotal(line))}</span></div>
        <div class="controls">
          ${stepper}
          ${svc.requires_station ? `<select class="select" data-act="draft-station" data-i="${i}">
            <option value="">Station…</option>${stationOptions}</select>` : ""}
          <button class="btn small danger" data-act="draft-remove" data-i="${i}">Remove</button>
        </div>
      </div>`;
  }

  async function customerSearch() {
    const q = (($("#custSearch") || {}).value || (state.draft && state.draft.search) || "").trim();
    const box = $("#custResults");
    if (q.length < 1) { if (box) box.innerHTML = ""; return; }
    try {
      state.searchResults = await rpc("search_customers", { p_query: q, p_limit: 15 }) || [];
    } catch (e) { toast(e.message, true); return; }
    if (!box) return;
    box.innerHTML = state.searchResults.length ? state.searchResults.map((c) => `
      <button class="row" data-act="cust-pick" data-id="${esc(c.id)}">
        <div class="grow"><div class="title">${esc(c.name)}</div><div class="meta">${esc(c.mobile)}</div></div>
      </button>`).join("") : `<div class="small muted" style="padding:8px 0">No previous customer matches. Add them below.</div>`;
  }

  function digitsOf(s) { return String(s || "").replace(/\D/g, ""); }

  /** Selected customer, or save/reuse the new customer typed into the form. */
  async function ensureCustomer() {
    const d = state.draft || (state.draft = blankDraft());
    if (d.customer) return d.customer;
    const nameEl = $("#newCustName");
    const mobileEl = $("#newCustMobile");
    const name = String(d.newName || (nameEl && nameEl.value) || "").trim();
    const mobile = digitsOf(d.newMobile || (mobileEl && mobileEl.value) || "");
    if (!name || mobile.length < 10) {
      throw new Error("Select a customer, or enter a new name and 10-digit mobile");
    }
    let match = null;
    try {
      const found = await rpc("search_customers", { p_query: mobile, p_limit: 15 }) || [];
      match = found.find((c) => digitsOf(c.mobile) === mobile) || null;
    } catch { /* fall through to create; the server reports duplicates */ }
    const c = match || await rpc("create_customer", { p_name: name, p_mobile: mobile, p_address: null });
    d.customer = c;
    d.search = "";
    d.newName = "";
    d.newMobile = "";
    return c;
  }

  async function loadOffersFor(customerId) {
    try {
      const offers = await rpc("get_customer_eligible_offers", { p_customer_id: customerId }) || [];
      state.draft.offers = offers;
      state.draft.entitlementId = null;
      if (offers.length) toast(`${offers.length} offer available`);
      if (state.view === "book") render();
    } catch { /* offers are optional */ }
  }

  function addDraftLine() {
    const sel = $("#addService");
    const id = sel ? sel.value : "";
    if (!id) { toast("Choose a game first", true); return; }
    const svc = state.services.find((s) => s.id === id);
    if (!svc) return;
    const draft = state.draft || blankDraft();
    const mergeable = svc.billing_type !== "per_session" && !svc.requires_station;
    const existing = mergeable ? draft.lines.find((l) => l.serviceId === id) : null;
    if (existing) { existing.quantity = Number(existing.quantity) + Math.max(1, Number(svc.increment_quantity) || 1); }
    else {
      draft.lines.push({ serviceId: id, quantity: Math.max(1, Number(svc.min_quantity) || 1), stationId: null });
    }
    state.draft = draft;
    render();
  }

  async function submitBooking() {
    const d = state.draft;
    if (!d || !d.lines.length) { toast("Add at least one game", true); return; }
    if (state.busy) return;
    state.busy = true;
    try {
      const customer = await ensureCustomer();
      const payLater = d.method === "not_paid";
      if (isIOS && !confirm(payLater ? "Confirm this booking without payment?" : "Collect the full amount before confirming?")) return;
      const t = draftTotal();
      const discount = Math.max(0, Number(d.discountPaise) || 0);
      const items = d.lines.map((l) => {
        const o = { service_id: l.serviceId, quantity: Number(l.quantity) || 1 };
        if (l.stationId) o.station_id = l.stationId;
        return o;
      });
      const result = await rpc("create_booking_and_collect_payment", {
        p_request_id: uuid(),
        p_customer_id: customer.id,
        p_items: items,
        p_payment_method: d.method,
        p_upi_reference: d.method === "upi" ? (d.upi || "") : "",
        p_discount_paise: Math.min(discount, t.subtotal),
        ...(d.entitlementId ? { p_entitlement_id: d.entitlementId } : {}),
      });
      state.draft = blankDraft();
      toast(payLater
        ? "Booking created without payment · collect " + money((result && result.booking && result.booking.total_paise) || t.total)
        : "Booking created · " + money((result && result.booking && result.booking.total_paise) || t.total));
      const bookingId = result && result.booking && result.booking.id;
      if (bookingId) { await openBooking(bookingId); } else { go("sessions"); }
    } catch (e) { toast(e.message, true); }
    finally { state.busy = false; }
  }

  /* ------------------------------------------------------------------ */
  /* bookings                                                            */
  /* ------------------------------------------------------------------ */
  function renderBookings() {
    const filter = state.bookingFilter || "all";
    let rows = state.bookings || [];
    if (filter === "open") rows = rows.filter((b) => ["pending_payment", "confirmed", "in_progress"].includes(b.status));
    if (filter === "pending") rows = rows.filter((b) =>
      b.status !== "cancelled" && Number(b.balance_paise || 0) > 0);
    if (filter === "completed") rows = rows.filter((b) => b.status === "completed");
    if (filter === "cancelled") rows = rows.filter((b) => b.status === "cancelled");
    const counts = {
      all: (state.bookings || []).length,
      open: (state.bookings || []).filter((b) => ["pending_payment", "confirmed", "in_progress"].includes(b.status)).length,
      pending: (state.bookings || []).filter((b) =>
        b.status !== "cancelled" && Number(b.balance_paise || 0) > 0).length,
      completed: (state.bookings || []).filter((b) => b.status === "completed").length,
      cancelled: (state.bookings || []).filter((b) => b.status === "cancelled").length,
    };
    return `
      <div class="pill-row">
        ${["all", "open", "pending", "completed", "cancelled"].map((f) => `
          <button class="pill ${filter === f ? "on" : ""}" data-act="booking-filter" data-filter="${f}">
            ${f.charAt(0).toUpperCase() + f.slice(1)} (${counts[f]})</button>`).join("")}
      </div>
      <div style="height:12px"></div>
      <div class="card tight">
        ${rows.length ? rows.map((b) => {
          const due = Number(b.balance_paise || 0);
          return `
          <button class="row" data-act="open-booking" data-id="${esc(b.booking_id)}">
            <div class="grow">
              <div class="title">${esc(b.customer_name)} <span class="muted small">#${esc(b.booking_number)}</span></div>
              <div class="meta">${esc(fmtDayShort(b.created_at))} ${esc(fmtTime(b.created_at))} · ${chip(b.status)}${b.invoice_id ? " · invoiced" : ""}${due > 0 ? " · <span class='neg'>" + money(due) + " due</span>" : ""}</div>
            </div>
            <div class="amt">${money(b.total_paise)}</div>
          </button>`;}).join("") : ((state.bookings || []).length
            ? `<div class="empty"><div class="e-title">Nothing in this filter</div><div>Switch to All to see every booking.</div></div>`
            : `<div class="empty"><div class="e-title">No bookings yet</div><div>Start with New booking.</div></div>`)}
      </div>`;
  }

  async function openBooking(id) {
    state.view = "booking";
    state.booking = null;
    render();
    try {
      state.booking = await rpc("get_booking_detail", { p_booking_id: id });
    } catch (e) { toast(e.message, true); go("bookings"); return; }
    render();
  }

  function renderBooking() {
    const b = state.booking;
    if (!b) return `<div class="empty">Loading booking…</div>`;
    const bk = b.booking || {};
    const c = b.customer || {};
    const items = b.items || [];
    const sessions = b.sessions || [];
    const payments = b.payments || [];
    const inv = b.invoice || null;
    const paid = payments.filter((p) => p.status === "captured").reduce((n, p) => n + Number(p.amount_paise || 0), 0);
    const due = Math.max(0, Number(bk.total_paise || 0) - paid);
    const allClosed = items.length > 0 && items.every((i) => i.status === "completed" || i.status === "cancelled");
    return `
      <button class="btn small no-print" data-act="nav" data-view="bookings" style="margin-bottom:12px">Back to bookings</button>
      <div class="card">
        <div class="card-title">#${esc(bk.booking_number)} ${chip(bk.status)}</div>
        <div class="kv"><span class="k">Customer</span><span class="v">${esc(c.name)}</span></div>
        <div class="kv"><span class="k">Mobile</span><span class="v">${esc(c.mobile)}</span></div>
        <div class="kv"><span class="k">Created</span><span class="v">${esc(fmtDay(bk.created_at))} ${esc(fmtTime(bk.created_at))}</span></div>
        <div class="totals">
          <div class="kv"><span class="k">Subtotal</span><span class="v">${money(bk.subtotal_paise)}</span></div>
          ${Number(bk.discount_paise) ? `<div class="kv"><span class="k">Discount</span><span class="v neg">- ${money(bk.discount_paise)}</span></div>` : ""}
          ${Number(bk.tax_paise) ? `<div class="kv"><span class="k">Tax</span><span class="v">${money(bk.tax_paise)}</span></div>` : ""}
          <div class="kv big"><span class="k">Total</span><span class="v">${money(bk.total_paise)}</span></div>
          <div class="kv"><span class="k">Paid</span><span class="v pos">${money(paid)}</span></div>
          ${due ? `<div class="kv"><span class="k">Balance</span><span class="v neg">${money(due)}</span></div>` : ""}
        </div>
      </div>

      <div class="card">
        <div class="card-title">Items</div>
        ${items.map((i) => `<div class="row" style="border:0;padding:6px 0">
          <div class="grow"><div class="title">${esc(i.service_name)}</div>
            <div class="meta">${esc(i.quantity)} ${esc(i.billing_type === "per_session" ? "session" : "")} · ${chip(i.status)}</div></div>
          <div class="amt">${money(i.line_total_paise)}</div></div>`).join("")}
        ${sessions.length ? `<div class="divider"></div>
          <div class="small muted" style="margin-bottom:4px">Sessions</div>
          ${sessions.map((s) => `<div class="row" style="border:0;padding:4px 0">
            <div class="grow"><div class="small">${chip(s.status)} ${s.started_at ? esc(fmtTime(s.started_at)) : "not started"}</div></div>
          </div>`).join("")}` : ""}
      </div>

      ${payments.length ? `<div class="card"><div class="card-title">Payments</div>
        ${payments.map((p) => `<div class="row" style="border:0;padding:5px 0">
          <div class="grow"><div class="small">${esc(String(p.method).toUpperCase())}${p.upi_reference ? " · " + esc(p.upi_reference) : ""}</div>
            <div class="meta">${esc(fmtDayShort(p.created_at))} ${esc(fmtTime(p.created_at))} · ${esc(p.status)}</div></div>
          <div class="amt">${money(p.amount_paise)}</div></div>`).join("")}
      </div>` : ""}

      <div class="grid two">
        ${due ? `<button class="btn primary big" data-act="record-payment" data-id="${esc(bk.id)}" data-due="${due}">Record ${money(due)}</button>` : ""}
        ${inv ? `<button class="btn big" data-act="open-invoice" data-id="${esc(inv.id)}">View invoice</button>`
          : `<button class="btn ${allClosed && due === 0 ? "primary" : ""} big" data-act="finalize" data-id="${esc(bk.id)}" ${allClosed && due === 0 ? "" : "disabled"}>Finalize invoice</button>`}
      </div>
      ${!allClosed ? `<p class="small muted" style="margin-top:8px">The invoice becomes available when every session is completed and the booking is fully paid.</p>` : ""}
    `;
  }

  function openPayment(bookingId, due) {
    openSheet("Record payment", `
      <div class="field"><label>Amount due</label><div class="kv big"><span class="k">Balance</span><span class="v">${money(due)}</span></div></div>
      <div class="field"><label>Amount (₹)</label><input class="input" id="payAmt" type="number" step="0.01" value="${(Number(due) / 100).toFixed(2)}" /></div>
      <div class="field"><label>Method</label><div class="seg" id="recMethod">
        <button type="button" class="on" data-method="cash">Cash</button>
        <button type="button" data-method="upi">UPI</button></div></div>
      <div class="field"><label>UPI reference (optional)</label><input class="input" id="recUpi" /></div>
      <button class="btn primary block big" data-act="record-payment-confirm" data-id="${esc(bookingId)}">Save payment</button>
    `);
    document.querySelectorAll("#recMethod button").forEach((b) => b.addEventListener("click", () => {
      document.querySelectorAll("#recMethod button").forEach((x) => x.classList.remove("on"));
      b.classList.add("on");
    }));
  }

  async function recordPaymentConfirm(bookingId) {
    const amt = Math.round(Number(($("#payAmt") || {}).value || 0) * 100);
    const methodBtn = document.querySelector("#recMethod button.on");
    const method = methodBtn ? methodBtn.dataset.method : "cash";
    const upi = (($("#recUpi") || {}).value || "").trim();
    if (!amt || amt <= 0) { toast("Enter a valid amount", true); return; }
    try {
      await rpc("record_payment", {
        p_request_id: uuid(), p_booking_id: bookingId,
        p_method: method, p_amount_paise: amt, p_upi_reference: upi,
      });
      closeSheet();
      toast("Payment recorded");
      await openBooking(bookingId);
    } catch (e) { toast(e.message, true); }
  }

  async function finalizeBooking(id) {
    if (!confirm("Finalize one invoice for this booking?")) return;
    try {
      const snap = await rpc("finalize_invoice", { p_request_id: uuid(), p_booking_id: id });
      toast("Invoice finalized");
      if (snap && snap.invoice) { state.invoice = snap; state.view = "invoice"; state.booking = null; render(); }
      else await openBooking(id);
    } catch (e) { toast(e.message, true); }
  }

  /* ------------------------------------------------------------------ */
  /* invoices                                                            */
  /* ------------------------------------------------------------------ */
  function renderInvoices() {
    return `<div class="card tight">
      ${state.invoices.length ? state.invoices.map((i) => `
        <button class="row" data-act="open-invoice" data-id="${esc(i.invoice_id)}">
          <div class="grow">
            <div class="title">${esc(i.invoice_number)} <span class="muted small">${esc(i.customer_name)}</span></div>
            <div class="meta">${esc(fmtDayShort(i.created_at))} ${esc(fmtTime(i.created_at))} · ${chip(i.status)}</div>
          </div>
          <div class="amt">${money(i.total_paise)}</div>
        </button>`).join("") : `<div class="empty"><div class="e-title">No invoices yet</div><div>Invoices appear when a booking is completed and paid.</div></div>`}
    </div>`;
  }

  async function openInvoice(id) {
    state.view = "invoice";
    state.invoice = null;
    render();
    try {
      state.invoice = await rpc("get_invoice_snapshot", { p_invoice_id: id });
    } catch (e) { toast(e.message, true); go("invoices"); return; }
    render();
  }

  function renderInvoice() {
    const snap = state.invoice;
    if (!snap) return `<div class="empty">Loading invoice…</div>`;
    const inv = snap.invoice || {};
    const c = snap.customer || {};
    const org = snap.organization || {};
    const st = snap.settings || {};
    const items = snap.items || [];
    return `
      <button class="btn small no-print" data-act="nav" data-view="invoices" style="margin-bottom:12px">Back to invoices</button>
      <div id="printArea">
        <div class="receipt">
          <h4>${esc(org.name || "PLAYVERSE")}</h4>
          ${org.address ? `<div class="center small muted">${esc(org.address)}</div>` : ""}
          <div class="center small muted">${[st.phone, st.email, st.gstin ? "GSTIN " + st.gstin : ""].filter(Boolean).map(esc).join(" · ")}</div>
          <div class="divider"></div>
          <table>
            <tr><td>Invoice</td><td class="r"><b>${esc(inv.invoice_number)}</b></td></tr>
            <tr><td>Date</td><td class="r">${esc(fmtDay(inv.finalized_at || inv.created_at))}</td></tr>
            <tr><td>Customer</td><td class="r">${esc(c.name || "")}</td></tr>
            <tr><td>Mobile</td><td class="r">${esc(c.mobile || "")}</td></tr>
            ${c.address ? `<tr><td>Address</td><td class="r">${esc(c.address)}</td></tr>` : ""}
          </table>
          <div class="divider"></div>
          <table>
            ${items.map((i) => `<tr><td>${esc(i.description)}</td><td class="r">${money(i.amount_paise)}</td></tr>`).join("")}
          </table>
          <div class="divider"></div>
          <table>
            <tr><td>Subtotal</td><td class="r">${money(inv.subtotal_paise)}</td></tr>
            ${Number(inv.discount_paise) ? `<tr><td>Discount</td><td class="r">- ${money(inv.discount_paise)}</td></tr>` : ""}
            ${Number(inv.tax_paise) ? `<tr><td>Tax</td><td class="r">${money(inv.tax_paise)}</td></tr>` : ""}
            <tr><td><b>TOTAL</b></td><td class="r"><b>${money(inv.total_paise)}</b></td></tr>
            <tr><td>Paid</td><td class="r">${money(inv.paid_paise)}</td></tr>
          </table>
          <div class="divider"></div>
          <div class="center small muted">${st.receipt_footer
            ? esc(st.receipt_footer).replace(/\n/g, "<br/>")
            : "THANK YOU FOR VISITING PLAYVERSE!<br/>COME AGAIN &amp; KEEP THE FUN ALIVE!"}</div>
        </div>
      </div>
      <div class="grid two no-print" style="margin-top:12px">
        <button class="btn big" data-act="print-invoice">Print receipt</button>
        <button class="btn big" data-act="pdf-invoice" data-id="${esc(inv.id)}" data-path="${esc(inv.pdf_path || "")}">Download PDF</button>
        <button class="btn big" data-act="share-invoice">Share</button>
        ${c.mobile ? `<a class="btn big" href="tel:${esc(c.mobile)}">Call customer</a>` : ""}
      </div>
    `;
  }

  async function downloadInvoicePdf(invoiceId, path) {
    try {
      toast("Preparing PDF…");
      const gen = await invoke("generate-invoice-pdf", { invoiceId });
      const p = (gen && gen.data && gen.data.path) || path;
      if (!p) throw new ApiError("STORAGE_ERROR", "No PDF path");
      const signed = await invoke("create-signed-download-url", { bucket: "invoices", path: p });
      const url = signed && signed.data && signed.data.url;
      if (!url) throw new ApiError("STORAGE_ERROR", "No download link");
      // iOS Safari blocks window.open() once the tap has waited on async work;
      // navigating in place always works and Back returns to the receipt.
      const opened = window.open(url, "_blank");
      if (!opened) window.location.assign(url);
    } catch (e) { toast(e.message, true); }
  }

  function shareInvoice() {
    const snap = state.invoice;
    if (!snap) return;
    const inv = snap.invoice || {};
    const c = snap.customer || {};
    const text = `PLAYVERSE invoice ${inv.invoice_number} for ${c.name || ""}. Total ${money(inv.total_paise)}. Thank you for visiting — COME AGAIN & KEEP THE FUN ALIVE!`;
    if (navigator.share) navigator.share({ title: "PLAYVERSE invoice", text }).catch(() => {});
    else { navigator.clipboard && navigator.clipboard.writeText(text); toast("Invoice text copied"); }
  }

  /* ------------------------------------------------------------------ */
  /* reports                                                             */
  /* ------------------------------------------------------------------ */
  function renderReports() {
    const r = state.report;
    const from = (r && r.from) || todayISO();
    const to = (r && r.to) || todayISO();
    const totals = (r && r.data && r.data.totals) || {};
    const byGame = (r && r.data && r.data.by_game) || [];
    return `
      <div class="card">
        <div class="card-title">Date range</div>
        <div class="inline">
          <div class="field" style="margin:0"><label>From</label><input class="input" id="repFrom" type="date" value="${esc(from)}" /></div>
          <div class="field" style="margin:0"><label>To</label><input class="input" id="repTo" type="date" value="${esc(to)}" /></div>
        </div>
        <button class="btn primary block" style="margin-top:10px" data-act="report-run">Run report</button>
      </div>
      ${r ? `<div class="card">
        <div class="card-title">Summary</div>
        <div class="kv"><span class="k">Gross collected</span><span class="v">${money(totals.gross_paise)}</span></div>
        <div class="kv"><span class="k">Refunds</span><span class="v neg">- ${money(totals.refunds_paise)}</span></div>
        <div class="kv big"><span class="k">Net</span><span class="v">${money(totals.net_paise)}</span></div>
        <div class="kv"><span class="k">Cash</span><span class="v">${money(totals.cash_paise)}</span></div>
        <div class="kv"><span class="k">UPI</span><span class="v">${money(totals.upi_paise)}</span></div>
      </div>
      <div class="card"><div class="card-title">By game</div>
        ${byGame.length ? byGame.map((g) => `<div class="kv">
          <span class="k">${esc(g.service_name || "Service")} <span class="small muted">× ${num(g.quantity)}</span></span>
          <span class="v">${money(g.revenue_paise)}</span></div>`).join("") : `<div class="empty small">No sales in this range.</div>`}
      </div>` : ""}
    `;
  }

  async function runReport() {
    const from = (($("#repFrom") || {}).value) || todayISO();
    const to = (($("#repTo") || {}).value) || todayISO();
    try {
      const data = await rpc("get_report_summary", { p_from: from, p_to: to });
      state.report = { from, to, data };
      render();
    } catch (e) { toast(e.message, true); }
  }

  /* ------------------------------------------------------------------ */
  /* more / catalogue / settings                                         */
  /* ------------------------------------------------------------------ */
  function renderMore() {
    const role = String((state.profile && state.profile.role) || "");
    const desk = ["owner", "admin", "reception"].includes(role);
    const canAdmin = ["owner", "admin"].includes(role);
    return `
      <div class="card tight">
        ${desk ? moreRow("Bookings", "All recent bookings", "bookings") : ""}
        ${desk ? moreRow("Reports", "Collections by date and game", "reports") : ""}
        ${canAdmin ? moreRow("Catalogue", "Services, prices and stations", "catalogue") : ""}
        ${role === "owner" ? moreRow("Settings", "Business details and auto-close", "settings") : ""}
      </div>
      <div class="card">
        <div class="card-title">This device</div>
        <div class="kv"><span class="k">Signed in</span><span class="v">${esc(state.profile ? state.profile.full_name : "")}</span></div>
        <div class="kv"><span class="k">Role</span><span class="v">${esc(state.profile ? state.profile.role : "")}</span></div>
        <div class="kv"><span class="k">Device</span><span class="v small">${esc(state.deviceId || "")}</span></div>
        <div class="kv"><span class="k">App</span><span class="v">${esc(VERSION)}</span></div>
        <button class="btn block danger" style="margin-top:12px" data-act="sign-out">Sign out</button>
      </div>
      ${isIOS ? `<div class="banner info small">iPhone/iPad: tap Share → <b>Add to Home Screen</b> to install PLAYVERSE as an app and receive timer alerts.</div>` : ""}
      <div class="small muted" style="text-align:center;margin-top:8px">Developed by Sanjay @ Barbil · © 2026 All Rights Reserved.</div>
    `;
  }
  function moreRow(title, sub, view) {
    return `<button class="row" data-act="nav" data-view="${view}">
      <div class="grow"><div class="title">${title}</div><div class="meta">${sub}</div></div>
      <div class="muted">›</div></button>`;
  }

  function renderCatalogue() {
    const c = state.catalogue;
    if (!c) return `<div class="empty">Loading catalogue…</div>`;
    return `
      <div class="card">
        <div class="card-title">Services <span class="sub">Tap a price to change it</span></div>
        ${c.services.map((s) => `<div class="row" style="border:0;padding:9px 0">
          <div class="grow"><div class="title">${esc(s.name)} ${s.active ? "" : `<span class="chip">inactive</span>`}</div>
            <div class="meta">${esc(rateLabel(s))}</div></div>
          <button class="btn small" data-act="edit-price" data-id="${esc(s.id)}" data-price="${num(s.base_price_paise)}" data-name="${esc(s.name)}">${money(s.base_price_paise)}</button>
          <button class="btn small" data-act="toggle-service" data-id="${esc(s.id)}" data-active="${s.active ? "1" : "0"}">${s.active ? "Off" : "On"}</button>
        </div>`).join("")}
      </div>
      <div class="card">
        <div class="card-title">Stations</div>
        ${c.stations.length ? c.stations.map((st) => `<div class="row" style="border:0;padding:7px 0">
          <div class="grow"><div class="title">${esc(st.name)}</div><div class="meta">${esc(st.status)}</div></div>
          <div class="small muted">${esc(serviceName(st.service_id))}</div>
        </div>`).join("") : `<div class="empty small">No stations yet. Add them from the Android app or the database.</div>`}
      </div>
    `;
  }
  function serviceName(id) {
    const s = (state.catalogue ? state.catalogue.services : state.services).find((x) => x.id === id);
    return s ? s.name : "";
  }

  function renderSettings() {
    const s = state.settings || {};
    return `
      <div class="card">
        <div class="card-title">Business details</div>
        <div class="field"><label>Invoice prefix</label><input class="input" id="setPrefix" value="${esc(s.invoice_prefix || "")}" /></div>
        <div class="field"><label>Phone</label><input class="input" id="setPhone" value="${esc(s.phone || "")}" /></div>
        <div class="field"><label>Email</label><input class="input" id="setEmail" value="${esc(s.email || "")}" /></div>
        <div class="field"><label>GSTIN</label><input class="input" id="setGstin" value="${esc(s.gstin || "")}" /></div>
        <div class="check"><input type="checkbox" id="setTax" ${s.tax_enabled ? "checked" : ""} /><label for="setTax">Tax enabled</label></div>
        <div class="field"><label>Tax percent</label><input class="input" id="setTaxPct" type="number" step="0.01" min="0" value="${esc(s.tax_percent || 0)}" /></div>
        <div class="check"><input type="checkbox" id="setAutoClose" ${s.auto_close_expired === false ? "" : "checked"} /><label for="setAutoClose">Auto-close expired games and finalise the invoice</label></div>
        <div class="field"><label>Auto-cancel unstarted bookings after (minutes, 0 = off)</label><input class="input" id="setAutoCancel" type="number" min="0" step="1" value="${esc(s.auto_cancel_unstarted_minutes ?? 15)}" /></div>
        <button class="btn primary block big" style="margin-top:10px" data-act="save-settings">Save settings</button>
      </div>
      <div class="banner info small">Auto-close runs on the server every minute, so it still happens when this tab or the Android app is closed. Turn it off to require a manual End. Unstarted bookings are cancelled and already-paid amounts are refunded automatically after the chosen minutes.</div>
    `;
  }

  async function saveSettings() {
    const minutesRaw = String(val("#setAutoCancel")).trim();
    const fields = {
      invoice_prefix: val("#setPrefix"),
      phone: val("#setPhone"),
      email: val("#setEmail"),
      gstin: val("#setGstin"),
      tax_enabled: !!($("#setTax") && $("#setTax").checked),
      tax_percent: Number(val("#setTaxPct") || 0),
      auto_close_expired: !!($("#setAutoClose") && $("#setAutoClose").checked),
      // Blank keeps the documented default; 0 turns the rule off.
      auto_cancel_unstarted_minutes: minutesRaw === ""
        ? 15
        : Math.max(0, Math.floor(Number(minutesRaw) || 0)),
    };
    try {
      state.settings = await rpc("update_business_settings", { p_fields: fields });
      toast("Settings saved");
      render();
    } catch (e) { toast(e.message, true); }
  }
  function val(sel) { const el = $(sel); return el ? el.value : ""; }

  /* ------------------------------------------------------------------ */
  /* sheet helpers                                                       */
  /* ------------------------------------------------------------------ */
  function openSheet(title, body) {
    closeSheet();
    state.modal = true;
    const wrap = document.createElement("div");
    wrap.className = "sheet-back";
    wrap.id = "sheetBack";
    wrap.innerHTML = `<div class="sheet">
      <div class="sheet-head"><h3>${esc(title)}</h3><button class="iconbtn" data-act="close-sheet">×</button></div>
      ${body}</div>`;
    document.body.appendChild(wrap);
    wrap.addEventListener("click", (e) => { if (e.target === wrap) closeSheet(); });
  }
  function closeSheet() {
    const el = $("#sheetBack");
    if (el) el.remove();
    state.modal = false;
  }

  /* ------------------------------------------------------------------ */
  /* login                                                               */
  /* ------------------------------------------------------------------ */
  function showLogin(error) {
    stopAll();
    bootEl.hidden = true;
    appEl.hidden = false;
    state.session = null;
    appEl.innerHTML = `
      <div class="login-wrap">
        <div class="login-card">
          <div class="login-brand">
            <img src="icons/icon-192.png" alt="" />
            <div><b>PLAYVERSE</b><span>Entertainment Centre Manager</span></div>
          </div>
          ${error ? `<div class="banner err">${esc(error)}</div>` : ""}
          <form id="loginForm" autocomplete="on">
            <div class="field"><label>Email</label><input class="input" id="loginEmail" type="email" autocomplete="username" required /></div>
            <div class="field"><label>Password</label><input class="input" id="loginPassword" type="password" autocomplete="current-password" required /></div>
            <button class="btn primary block big" type="submit" id="loginBtn">Sign in</button>
          </form>
          <div class="login-foot">Use the account the owner created for you.<br/>${storageBlocked()
            ? "Cookies are blocked in this browser, so you will need to sign in again next time. Open the site in Safari and allow cookies."
            : "Works on this iPhone/iPad as an installable web app."}</div>
        </div>
      </div>`;
    $("#loginForm").addEventListener("submit", async (e) => {
      e.preventDefault();
      const btn = $("#loginBtn");
      btn.disabled = true; btn.textContent = "Signing in…";
      try {
        await signIn(val("#loginEmail"), val("#loginPassword"));
        await startSession();
        start();
        toast("Signed in");
      } catch (err) {
        btn.disabled = false; btn.textContent = "Sign in";
        showLogin(err.message);
      }
    });
  }

  async function signOut() {
    try { await fetch(`${BASE}/auth/v1/logout`, { method: "POST", headers: { apikey: ANON, authorization: `Bearer ${state.session && state.session.access}` } }); } catch { /* ignore */ }
    saveSession(null);
    saveDevice(null);
    state.lastEventId = 0;
    state.draft = null;
    state.booking = null;
    state.invoice = null;
    state.report = null;
    state.board = [];
    state.dashboard = null;
    state.notified.clear();
    store.del(LS.lastEvent);
    showLogin();
  }

  /* ------------------------------------------------------------------ */
  /* events                                                              */
  /* ------------------------------------------------------------------ */
  document.addEventListener("click", async (e) => {
    const el = e.target.closest("[data-act]");
    if (!el) return;
    const act = el.dataset.act;
    const id = el.dataset.id;
    if (act === "nav") {
      e.preventDefault();
      if (el.dataset.view === "bookings") state.bookingFilter = el.dataset.filter || "all";
      go(el.dataset.view);
      return;
    }
    if (act === "sessions-filter") { state.sessionFilter = el.dataset.filter; state.view = "sessions"; if (!state.board.length) await loadSessions(); else render(); return; }
    if (act === "sess-start" || act === "sess-pause" || act === "sess-resume" || act === "sess-end") { await sessionAction(act, id); return; }
    if (act === "sess-extend") { openExtend(id); return; }
    if (act === "sess-extend-confirm") {
      await extendConfirm(id, el.dataset.round === "1", {
        inc: el.dataset.inc, half: el.dataset.half,
        price: el.dataset.price, halfPrice: el.dataset.halfPrice,
      });
      return;
    }
    if (act === "close-sheet") { closeSheet(); return; }
    if (act === "cust-pick") {
      const c = (state.searchResults || []).find((x) => x.id === id);
      if (c && state.draft) {
        state.draft.customer = c;
        state.draft.search = "";
        state.draft.newName = "";
        state.draft.newMobile = "";
        state.searchResults = [];
        render();
        loadOffersFor(c.id);
      }
      return;
    }
    if (act === "draft-clear-customer") {
      if (state.draft) {
        state.draft.customer = null;
        state.draft.offers = [];
        state.draft.entitlementId = null;
        state.draft.search = "";
        state.draft.newName = "";
        state.draft.newMobile = "";
      }
      state.searchResults = [];
      render(); return;
    }
    if (act === "draft-add-line") { addDraftLine(); return; }
    if (act === "draft-set-qty") {
      const i = Number(el.dataset.i); const d = state.draft.lines[i];
      const qty = Number(el.dataset.qty);
      if (!d || !qty) return;
      d.quantity = qty;
      render(); return;
    }
    if (act === "draft-qty") {
      const i = Number(el.dataset.i); const d = state.draft.lines[i];
      const svc = state.services.find((s) => s.id === d.serviceId);
      if (!d || !svc) return;
      if (svc.billing_type === "per_session") return;
      const min = Math.max(1, Number(svc.min_quantity) || 1);
      const inc = Math.max(1, Number(svc.increment_quantity) || 1);
      const cur = Number(d.quantity) || min;
      const next = Math.max(min, cur + Number(el.dataset.delta));
      // Step over the half block: from half -> full block, and full -> next block.
      const halfQty = min % 2 === 0 ? min / 2 : 0;
      const snapped = (halfQty && cur === halfQty && Number(el.dataset.delta) > 0) ? min : next;
      d.quantity = Math.min(snapped, 100000);
      render(); return;
    }
    if (act === "draft-remove") { state.draft.lines.splice(Number(el.dataset.i), 1); render(); return; }
    if (act === "draft-offer") {
      const chosen = el.checked ? el.dataset.id : null;
      state.draft.entitlementId = chosen;
      document.querySelectorAll('[data-act="draft-offer"]').forEach((x) => { x.checked = x.dataset.id === chosen; });
      return;
    }
    if (act === "draft-pay") { await submitBooking(); return; }
    if (act === "open-booking") { await openBooking(id); return; }
    if (act === "booking-filter") { state.bookingFilter = el.dataset.filter; render(); return; }
    if (act === "open-invoice") { await openInvoice(id); return; }
    if (act === "record-payment") { openPayment(id, Number(el.dataset.due || 0)); return; }
    if (act === "record-payment-confirm") { await recordPaymentConfirm(id); return; }
    if (act === "finalize") { await finalizeBooking(id); return; }
    if (act === "print-invoice") { window.print(); return; }
    if (act === "pdf-invoice") { await downloadInvoicePdf(id, el.dataset.path); return; }
    if (act === "share-invoice") { shareInvoice(); return; }
    if (act === "report-run") { await runReport(); return; }
    if (act === "save-settings") { await saveSettings(); return; }
    if (act === "sign-out") { await signOut(); return; }
    if (act === "edit-price") { editPrice(id, Number(el.dataset.price || 0), el.dataset.name); return; }
    if (act === "toggle-service") { toggleService(id, el.dataset.active === "1"); return; }
    if (act === "edit-price-save") { await savePrice(id); return; }
  });

  document.addEventListener("change", (e) => {
    const el = e.target;
    if (el.dataset && el.dataset.act === "draft-station") {
      const i = Number(el.dataset.i);
      state.draft.lines[i].stationId = el.value || null;
      return;
    }
  });

  document.addEventListener("input", (e) => {
    const el = e.target;
    if (el.id === "discountInput" && state.draft) {
      state.draft.discountPaise = Math.round(Number(el.value || 0) * 100);
      refreshBookTotals();
    }
    if (el.id === "newCustName" && state.draft) state.draft.newName = el.value;
    if (el.id === "newCustMobile" && state.draft) state.draft.newMobile = el.value;
    if (el.id === "custSearch" && state.draft) {
      state.draft.search = el.value;
      clearTimeout(customerSearch._t);
      if (el.value.trim().length < 1) {
        state.searchResults = [];
        const box = $("#custResults");
        if (box) box.innerHTML = "";
      } else {
        customerSearch._t = setTimeout(customerSearch, 200);
      }
    }
  });

  function refreshBookTotals() {
    const t = draftTotal();
    const set = (sel, text) => { const el = $(sel); if (el) el.textContent = text; };
    set("#tSub", money(t.subtotal));
    set("#tDisc", "- " + money(t.discount));
    set("#tTax", money(t.tax));
    set("#tTotal", money(t.total));
    const dr = $("#tDiscRow"); if (dr) dr.style.display = t.discount ? "" : "none";
    const tr = $("#tTaxRow"); if (tr) tr.style.display = t.tax ? "" : "none";
  }

  document.addEventListener("click", (e) => {
    const seg = e.target.closest("#payMethod button");
    if (seg) {
      document.querySelectorAll("#payMethod button").forEach((b) => b.classList.remove("on"));
      seg.classList.add("on");
      state.draft.method = seg.dataset.method;
      const wrap = $("#upiWrap");
      if (wrap) wrap.style.display = seg.dataset.method === "upi" ? "" : "none";
      const btn = $("#payBtn");
      if (btn) btn.textContent = seg.dataset.method === "not_paid" ? "Confirm booking" : "Collect and create booking";
      const note = $("#payNote");
      if (note) {
        note.textContent = seg.dataset.method === "not_paid"
          ? "Booking is confirmed without payment. Collect the amount later from the booking."
          : "The server recalculates every price and validates the payment; this total is a preview.";
      }
    }
  });
  document.addEventListener("input", (e) => {
    if (e.target.id === "payUpi" && state.draft) state.draft.upi = e.target.value;
  });

  function editPrice(id, price, name) {
    openSheet("Change price · " + name, `
      <div class="field"><label>New price (₹)</label>
        <input class="input" id="newPrice" type="number" step="0.01" min="0" value="${(price / 100).toFixed(2)}" /></div>
      <div class="field"><label>Reason</label><input class="input" id="priceReason" value="Owner update" /></div>
      <button class="btn primary block big" data-act="edit-price-save" data-id="${esc(id)}">Save price</button>
      <p class="small muted" style="margin-top:8px">Historical bookings and invoices keep their original price.</p>
    `);
  }
  async function savePrice(id) {
    const price = Math.round(Number(val("#newPrice") || 0) * 100);
    const reason = val("#priceReason") || "Owner update";
    try {
      await rpc("update_service_price", { p_service_id: id, p_new_price_paise: price, p_reason: reason });
      closeSheet(); toast("Price updated"); await loadCatalogue();
    } catch (e) { toast(e.message, true); }
  }
  async function toggleService(id, active) {
    try {
      await rpc("set_service_active", { p_service_id: id, p_active: !active });
      toast("Service updated"); await loadCatalogue();
      await loadBootstrap();
    } catch (e) { toast(e.message, true); }
  }

  window.addEventListener("online", () => { state.offline = false; updateSync(); poll(); });
  window.addEventListener("offline", () => { state.offline = true; updateSync(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });

  /* ------------------------------------------------------------------ */
  /* startup safety net: never sit on "Starting…" silently               */
  /* ------------------------------------------------------------------ */
  function bootError(message) {
    if (!bootEl || bootEl.hidden) return;
    bootEl.innerHTML = `
      <img src="icons/icon-192.png" alt="PLAYVERSE" class="boot-logo" />
      <div class="boot-name">PLAYVERSE</div>
      <div class="boot-note" style="max-width:330px;line-height:1.45">${esc(message)}</div>
      <button class="btn primary" id="bootReload" style="margin-top:14px">Reload</button>`;
    const btn = bootEl.querySelector("#bootReload");
    if (btn) btn.addEventListener("click", () => location.reload());
  }

  window.addEventListener("error", (e) => {
    if (!e || (!e.message && !e.error)) return;
    bootError("Could not start: " + (e.message || "script error"));
  });
  window.addEventListener("unhandledrejection", (e) => {
    const reason = e && e.reason;
    const text = reason && (reason.message || String(reason));
    if (!text || text.indexOf("NETWORK_ERROR") >= 0) return; // the UI handles these
    bootError("Could not start: " + text);
  });

  setTimeout(() => {
    if (!bootEl.hidden && appEl.hidden) {
      bootError("Still starting — check the internet connection, then reload. " +
        "If this is a home-screen app, open the site once in Safari first.");
    }
  }, 8000);

  boot();
})();
