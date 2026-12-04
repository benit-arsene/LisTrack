/**
 * Web Screen-Time Tracker — Backend Server
 * ==========================================
 * Express server that collects screen-time data from the tracking snippet
 * and exposes a dashboard API.
 *
 * Supports TWO database backends:
 *   1. PostgreSQL  — when DATABASE_URL env var is set (production / Render)
 *   2. SQLite      — via sql.js (pure JS/WASM, zero native compilation — local dev)
 *
 * Endpoints:
 *   POST /api/screen-time   — Accept screen-time payloads (JSON or text/plain)
 *   GET  /api/dashboard     — Return aggregated screen-time data grouped by domain
 *
 * Run:
 *   npm install
 *   npm start       (or)   node server.js
 *
 * Environment:
 *   PORT            — HTTP server port (default: 3000)
 *   DATABASE_URL    — PostgreSQL connection string (if set, uses PostgreSQL)
 *   DATABASE_PATH   — SQLite database file path (default: ./data/screen-time.db)
 */

const express = require("express");
const cors = require("cors");
const path = require("path");
const fs = require("fs");
const { rateLimit } = require("express-rate-limit");
const sessionStore = require("./session");

const {
  SESSION_TTL_MS,
  createSession,
  getSession,
} = sessionStore;

const app = express();
const PORT = process.env.PORT || 3000;
const USE_PG = !!process.env.DATABASE_URL;

/**
 * Read a positive integer tuning knob from the environment, falling back to a
 * safe production default when unset or malformed.
 *
 * Used by the H1 rate limiters so that operators can tune thresholds without a
 * code change, and so tests can raise the ceilings instead of tripping them.
 */
function intFromEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed) || parsed <= 0) {
    console.warn(
      `[config] Ignoring invalid ${name}=${raw} (expected a positive integer); using ${fallback}.`,
    );
    return fallback;
  }
  return parsed;
}

/**
 * True when this request presents a credential that would be verified against
 * Google's tokeninfo endpoint — i.e. the request would cause an outbound
 * third-party call.
 *
 * Used to decide which requests count against the tight OAuth limiter. Session
 * cookie traffic costs no outbound call, so it is deliberately excluded and
 * keeps its normal, much more generous budget.
 */
function isGoogleVerificationCandidate(req) {
  const auth = req.headers.authorization || "";
  if (typeof auth === "string" && auth.startsWith("Bearer ")) return true;
  const query = req.query || {};
  const token = query.access_token;
  return typeof token === "string" && token.length > 0;
}

// Badge color scale — the extension's toolbar badge reaches full red at this
// many hours of daily screen time. Returned on every /api/screen-time ping
// response so installed extensions pick up threshold changes dynamically on
// their next ping (no manual reinstall required).
const BADGE_MAX_HOURS = 10;

// Client flush interval — how often the extension sends accumulated
// screen-time to the server (seconds). Tunable at runtime: change this
// value and installed extensions pick it up on their next ping with no
// reinstall required.
const FLUSH_INTERVAL_SECONDS = 30;

// ─── Middleware ──────────────────────────────────────────────────────────────
//
// ORDERING IS LOAD-BEARING (H1). The chain must be:
//
//   trust proxy → global rate limiter → body parsers → routes
//
// so that a request is throttled BEFORE it can reach any expensive work — in
// particular before Google OAuth/tokeninfo verification, which performs an
// outbound third-party request per attempt. Do not move the limiter below the
// body parsers or below the routes.
//
// ── Proxy trust (H1) ───────────────────────────────────────────────────────
//
// Production runs on Render, which terminates every inbound connection at a
// reverse proxy. Without this setting Express derives req.ip from the socket
// address, so EVERY client appears as the Render proxy — a per-IP rate limiter
// would then treat all users as one shared bucket and throttle innocent
// traffic the moment any single client misbehaved.
//
// `1` (a fixed hop count) is used deliberately instead of `true`. `true` means
// "trust the entire X-Forwarded-For chain", which lets a client that can reach
// the origin directly spoof its own address and escape the limiter entirely.
// A single hop matches Render's topology: exactly one trusted proxy appends to
// the header, so the last entry is the real client.
//
// This MUST be set before any IP-keyed limiter is created — express-rate-limit
// captures the trust-proxy setting when the middleware is constructed.
app.set("trust proxy", 1);

// ── Global rate limiter (H1) ───────────────────────────────────────────────
//
// Bounds inbound requests across the whole application, including static
// assets, so no route — authenticated or not — can be used to generate
// unbounded traffic.
//
// 300 requests / 60 s per client IP. This ceiling is intentionally generous:
// one user generates on the order of 10-20 requests/minute (badge alarm once
// a minute, screen-time flush every 30 s, goal checks, and a one-off burst of
// ~8 requests when the dashboard page loads), and a small office or campus
// NAT can put dozens of users behind a single address. The limiter exists to
// stop abuse, not to ration normal use.
//
// LIMITATION: the default store is in-process memory, so counters are NOT
// shared between instances. This deployment runs a single instance, which is
// correct today; if it is ever scaled horizontally this limiter must be given
// a shared store (e.g. the optional `rate-limit-redis`) or it will effectively
// multiply the permitted rate by the instance count.
const RATE_LIMIT_WINDOW_MS = intFromEnv("RATE_LIMIT_WINDOW_MS", 60_000);
const RATE_LIMIT_MAX = intFromEnv("RATE_LIMIT_MAX", 300);

const globalLimiter = rateLimit({
  windowMs: RATE_LIMIT_WINDOW_MS,
  limit: RATE_LIMIT_MAX,
  standardHeaders: true, // RateLimit-Limit / -Remaining / -Reset
  legacyHeaders: false, // do not emit the deprecated X-RateLimit-* form
  message: {
    status: "error",
    message:
      "Too many requests. Please slow down and try again in a moment.",
  },
});

// ── OAuth verification limiter (H1) ───────────────────────────────────────
//
// A far tighter budget for the only requests that cause an outbound call to
// Google. `skip` keeps ordinary authenticated traffic out of this bucket: a
// request only counts when it actually presents a credential that would be
// verified against Google's tokeninfo endpoint (a `?access_token=` on
// /dashboard, or an `Authorization: Bearer` header on the API). Dashboard and
// extension traffic that authenticates with a session cookie is unaffected.
//
// Paired with the negative cache and structural pre-validation in
// verifyGoogleAccessToken(), this means an attacker cannot turn inbound
// requests into an unbounded stream of Google tokeninfo calls.
const OAUTH_RATE_LIMIT_WINDOW_MS = intFromEnv(
  "OAUTH_RATE_LIMIT_WINDOW_MS",
  60_000,
);
const OAUTH_RATE_LIMIT_MAX = intFromEnv("OAUTH_RATE_LIMIT_MAX", 60);

const oauthVerificationLimiter = rateLimit({
  windowMs: OAUTH_RATE_LIMIT_WINDOW_MS,
  limit: OAUTH_RATE_LIMIT_MAX,
  standardHeaders: true,
  legacyHeaders: false,
  skip: (req) => !isGoogleVerificationCandidate(req),
  message: {
    status: "error",
    message:
      "Too many authentication attempts. Please wait a moment and try again.",
  },
});

app.use(globalLimiter);
app.use(cors());

// ── Explicit body-size limits (H1) ────────────────────────────────────────
//
// 64 kB, chosen deliberately rather than inherited. The largest body this
// application legitimately accepts is a single screen-time record — a domain,
// a path, a duration and a sequence id, roughly 200 bytes — plus the small
// JSON donation form. 64 kB therefore leaves well over two orders of
// magnitude of headroom while still refusing oversized payloads with 413
// instead of buffering them into memory.
//
// The limit is a valid body-parser size string on purpose: body-parser
// silently DISABLES size enforcement when handed an unparseable limit value
// (GHSA-v422-hmwv-36x6), which would turn this into a no-op. The H1 tests
// assert a real 413 so that regression cannot go unnoticed.
const REQUEST_BODY_LIMIT = "64kb";

app.use(express.json({ type: "application/json", limit: REQUEST_BODY_LIMIT }));
app.use(express.text({ type: "text/plain", limit: REQUEST_BODY_LIMIT }));

// Redirect old /dashboard.html links to clean /dashboard (preserves query params like ?user=TOKEN)
app.use((req, res, next) => {
  if (req.path === "/dashboard.html") {
    const query = req.url.includes("?")
      ? req.url.substring(req.url.indexOf("?"))
      : "";
    return res.redirect(301, "/dashboard" + query);
  }
  next();
});

// ─── Static Asset Serving (C3) ─────────────────────────────────────────────
// ONLY the public/ directory is exposed. The application directory itself is
// NEVER mounted as a static root: doing so would publish server.js,
// donation.js, package.json, manifest.json, the SQLite database and its
// WAL/SHM siblings, server.log, and any *.pem key present in the deployment.
//
// Adding files to public/ is therefore an explicit, reviewable decision —
// anything placed there becomes world-readable. Do not "fix" a missing asset
// by widening this mount.
app.use(express.static(path.join(__dirname, "public")));

// The extension bundle lives in the application root (not public/) so it is
// never mixed with web assets. Serve that one file explicitly instead of
// re-exposing the whole directory. The path is a fixed constant — no user
// input reaches res.sendFile here.
const EXTENSION_ZIP_PATH = path.join(__dirname, "lisTrack-extension.zip");
app.get("/lisTrack-extension.zip", (req, res, next) => {
  if (!fs.existsSync(EXTENSION_ZIP_PATH)) return next();
  res.sendFile(EXTENSION_ZIP_PATH);
});

// ─── Dashboard Route Protection (Google Token → HTTP-only Session Cookie) ──
// Opening /dashboard from the extension carries ?access_token=... (the Google
// OAuth access token from chrome.identity). The server verifies it against
// Google's tokeninfo endpoint, then drops an HTTP-only session cookie for the
// verified email and serves the dashboard. Any missing/invalid token — or a
// legacy /dashboard?user=... link — bounces straight back to the landing page.

const manifest = require("./manifest.json");
// The extension and desktop clients are trusted; unrelated token audiences
// remain rejected by verifyGoogleAccessToken.
const DESKTOP_OAUTH_CLIENT_ID =
  "268748947158-49un9sds3vtc755kbnnn1e01sn4gschu.apps.googleusercontent.com";
const OAUTH_CLIENT_IDS = new Set(
  [
    (manifest.oauth2 && manifest.oauth2.client_id) || "",
    DESKTOP_OAUTH_CLIENT_ID,
    ...(process.env.ADDITIONAL_OAUTH_CLIENT_IDS || "").split(","),
  ]
    .map((clientId) => clientId.trim())
    .filter(Boolean),
);
const LANDING_URL =
  process.env.LANDING_URL || "https://listrack-2.onrender.com/";
const SESSION_COOKIE = "lisTrackSession";
const GOOGLE_TOKENINFO_URL = "https://oauth2.googleapis.com/tokeninfo";
const DASHBOARD_HTML_PATH = path.join(
  __dirname,
  "public",
  "html",
  "dashboard.html",
);

/**
 * Minimal cookie header parser (avoids a new dependency).
 */
function parseCookies(header) {
  const cookies = {};
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(part.slice(eq + 1).trim());
    } catch (_) {
      cookies[key] = part.slice(eq + 1).trim();
    }
  }
  return cookies;
}

/**
 * Basic sanity check for an email-shaped value.
 */
function isValidEmail(email) {
  return (
    typeof email === "string" &&
    email.length > 0 &&
    email.length <= 254 &&
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(
      email,
    )
  );
}

/**
 * In-memory cache of Google access tokens verified via tokeninfo.
 * The extension's API calls (badge, goal checks, popup summary, screen-time
 * posts) hit the server far more often than the /dashboard page, so caching
 * avoids a Google round-trip on every request. Access tokens live ~1 hour;
 * we cache for at most 10 minutes.
 */

const verifiedTokenCache = new Map(); // accessToken → { email, expiresAt }
const TOKEN_CACHE_MAX_MS = 10 * 60 * 1000;
const TOKEN_CACHE_MAX_ENTRIES = 500;

function getCachedVerifiedToken(accessToken) {
  const entry = verifiedTokenCache.get(accessToken);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    verifiedTokenCache.delete(accessToken);
    return null;
  }
  return entry.email;
}

/**
 * Insert with a hard size bound, evicting the OLDEST entry rather than
 * clearing the whole map. Clearing would let a spammer discard every valid
 * cached token at once; first-in-first-out eviction keeps the cache useful
 * while still guaranteeing the bound.
 *
 * Callers must only reach here for input that already passed
 * isStructurallyValidAccessToken(), so keys are length-bounded.
 */
function setBounded(cache, key, value) {
  if (cache.size >= TOKEN_CACHE_MAX_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(key, value);
}

function cacheVerifiedToken(accessToken, email, ttlMs) {
  // Bound the cache so attacker-spammed garbage tokens can't grow it unbounded.
  setBounded(verifiedTokenCache, accessToken, {
    email,
    expiresAt: Date.now() + Math.min(Math.max(ttlMs, 1000), TOKEN_CACHE_MAX_MS),
  });
}

// ─── Negative cache for failed verification (H1) ───────────────────────────
//
// Before this, every invalid token produced a fresh outbound call to Google's
// tokeninfo endpoint: an unauthenticated attacker could convert inbound
// requests directly into third-party API traffic, each attempt also blocking a
// server-side socket for roughly a second while Google was queried.
//
// Remembering failures briefly makes a repeated attempt free. The TTL is
// deliberately SHORT (60 s): it exists to absorb a burst or a scripted replay
// of one token, not to become a durable revocation list. A token that becomes
// valid again is re-checked within a minute, which is an acceptable trade for
// removing the amplification path.
//
// Memory is bounded twice over — by TOKEN_CACHE_MAX_ENTRIES, and by only
// caching tokens that passed structural validation, so a key is never
// attacker-sized. The raw token is used as the in-memory key but is never
// logged and never persisted.
const failedTokenCache = new Map(); // accessToken → { expiresAt }
const NEGATIVE_CACHE_MAX_MS = 60 * 1000;

function getCachedTokenFailure(accessToken) {
  const entry = failedTokenCache.get(accessToken);
  if (!entry) return false;
  if (entry.expiresAt <= Date.now()) {
    failedTokenCache.delete(accessToken);
    return false;
  }
  return true;
}

function cacheTokenFailure(accessToken) {
  setBounded(failedTokenCache, accessToken, {
    expiresAt: Date.now() + NEGATIVE_CACHE_MAX_MS,
  });
}

/**
 * Conservative structural validation applied BEFORE any cache lookup and
 * before any outbound request.
 *
 * Purpose: reject input that cannot possibly be a Google OAuth access token,
 * so that obvious garbage never consumes a cache slot and never causes a
 * tokeninfo round-trip. It is deliberately NOT a token parser:
 *
 *   • No prefix requirement. Google has changed token formats before, and
 *     chrome.identity.getAuthToken() is not contractually bound to one. Only
 *     lengths and characters are checked.
 *   • Length window. Empty input is rejected; 2048 characters is far above any
 *     real Google access token, so it bounds the damage of an absurd key; 20
 *     characters is far below one, so it rejects short junk without
 *     constraining the format.
 *   • Character set. Base64/base64url plus a few separators. This is the widest
 *     set any plausible encoding could use, so a legitimate token passes, and
 *     it still excludes whitespace, control characters, quotes and angle
 *     brackets — the characters that make a request hostile rather than
 *     merely invalid.
 *
 * @returns {boolean} true when the token is worth verifying.
 */
function isStructurallyValidAccessToken(token) {
  if (typeof token !== "string") return false;
  const value = token.trim();
  if (value.length === 0 || value.length > 2048 || value.length < 20) {
    return false;
  }
  return /^[A-Za-z0-9._~+/=-]+$/.test(value);
}

/**
 * Verify a Google OAuth access token against Google's tokeninfo endpoint.
 * Returns the verified (lowercased) email, or null when the token is
 * invalid, expired, or was not issued to our OAuth client.
 *
 * H1: verification is now guarded on three sides, in order of cost:
 *   1. structural validation — garbage never reaches a cache or the network;
 *   2. positive cache — a known-good token costs nothing;
 *   3. negative cache — a known-bad token costs nothing for a short window;
 * and the caller-side oauthVerificationLimiter bounds how many times a
 * distinct token can reach Google at all.
 */
async function verifyGoogleAccessToken(accessToken) {
  if (typeof accessToken !== "string" || !accessToken.trim()) return null;
  const token = accessToken.trim();

  // (1) Reject garbage before it can become a cache key or a network call.
  if (!isStructurallyValidAccessToken(token)) return null;

  // (2) Known-good tokens are free.
  const cached = getCachedVerifiedToken(token);
  if (cached) return cached;

  // (3) Known-bad tokens are free for a short window.
  if (getCachedTokenFailure(token)) return null;

  try {
    const resp = await fetch(
      `${GOOGLE_TOKENINFO_URL}?access_token=${encodeURIComponent(token)}`,
      { signal: AbortSignal.timeout(8000) },
    );
    if (!resp.ok) {
      cacheTokenFailure(token);
      return null; // invalid / expired token → HTTP 400
    }
    const info = await resp.json();

    // Email must be present, verified, and shaped like an email.
    const emailVerified =
      info.email_verified === "true" || info.email_verified === true;
    if (!emailVerified || !isValidEmail(info.email || "")) {
      cacheTokenFailure(token);
      return null;
    }

    // The token must have been issued to OUR OAuth client (extension client_id).
    if (OAUTH_CLIENT_IDS.size > 0 && !OAUTH_CLIENT_IDS.has(info.aud)) {
      console.warn(
        `[auth] Token audience mismatch: expected one of ${[...OAUTH_CLIENT_IDS].join(", ")}, got ${info.aud}`,
      );
      cacheTokenFailure(token);
      return null;
    }

    const email = String(info.email).trim().toLowerCase();
    const expiresIn = parseInt(info.expires_in, 10);
    const ttlMs =
      (expiresIn > 0 ? expiresIn - 60 : TOKEN_CACHE_MAX_MS / 1000) * 1000;
    cacheVerifiedToken(token, email, ttlMs);
    return email;
  } catch (err) {
    console.error("[auth] Google token verification failed:", err.message);
    return null;
  }
}

function redirectToLanding(res) {
  return res.redirect(302, LANDING_URL);
}

/**
 * Session authentication middleware for sensitive /api/* endpoints.
 *
 * Two credential types are accepted, and both resolve to the SAME trusted
 * server-side identity: a lowercase, verified email on `req.authenticatedUser`.
 *
 *   1. Session cookie (browser dashboard) — the cookie carries ONLY a random
 *      session id. It is looked up in the server-side store and only a live,
 *      unexpired record yields an identity. The email is never read from the
 *      cookie, so a forged `lisTrackSession=<any email>` authenticates nobody.
 *
 *   2. `Authorization: Bearer <Google access token>` (extension service worker
 *      and popup) — verified against Google's tokeninfo endpoint as before.
 *
 * Client-supplied identity is deliberately NOT consulted. `req.query.user`,
 * `req.body.userToken` and `x-user-token` are ignored entirely: routes must
 * authorize against `req.authenticatedUser`, never against request input.
 *
 * H1: authentication is preceded by oauthVerificationLimiter, so a request can
 * never reach Google's tokeninfo endpoint without first passing the tight
 * credential-attempt budget. The limiter skips requests that present no
 * bearer credential, so cookie-authenticated dashboard traffic is unaffected.
 * The limiter's `skip` predicate keeps the throttle in front of the bearer
 * branch below without penalising session-cookie users.
 */
function requireAuth(req, res, next) {
  oauthVerificationLimiter(req, res, (err) => {
    if (err) return next(err);
    return authenticateRequest(req, res, next);
  });
}

async function authenticateRequest(req, res, next) {
  try {
    const cookies = parseCookies(req.headers.cookie);
    const sessionId = cookies[SESSION_COOKIE] ? String(cookies[SESSION_COOKIE]).trim() : "";

    // ── Path 1: session cookie ──────────────────────────────────────
    let authenticatedEmail = "";
    if (sessionId) {
      const session = getSession(sessionId);
      if (!session) {
        // Unknown id, or a record that has expired and been reaped. Both are
        // indistinguishable to the client, so probing yields no signal.
        return res.status(401).json({
          status: "error",
          message: "Unauthorized — session is invalid or has expired. Sign in again.",
        });
      }
      authenticatedEmail = session.user;
    }

    // ── Path 2: Google access token (extension) ─────────────────────
    if (!authenticatedEmail) {
      const authHeader = req.headers.authorization || "";
      if (authHeader.startsWith("Bearer ")) {
        authenticatedEmail =
          (await verifyGoogleAccessToken(authHeader.slice(7).trim())) || "";
      }
    }

    if (!authenticatedEmail) {
      return res.status(401).json({
        status: "error",
        message: "Unauthorized — sign in with Google to access your data.",
      });
    }

    // The single source of truth for authorization on every route below.
    req.authenticatedUser = authenticatedEmail;
    next();
  } catch (err) {
    console.error("[auth] requireAuth error:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
}

/**
 * Serve the dashboard at the clean /dashboard URL.
 *
 *   ?access_token=...    → verify against Google, set an HTTP-only session
 *                          cookie, redirect to /dashboard (the token never
 *                          stays in the URL bar, history, or server logs).
 *   valid session cookie → serve the dashboard with the user identity injected.
 *   anything else        → immediately redirect to the landing page.
 *   (missing token, invalid token, or a legacy /dashboard?user=... link)
 */
// H1: the OAuth limiter runs ahead of the handler so that ?access_token=…
// requests are budgeted before any tokeninfo call is made. It skips requests
// without that parameter, so a session-cookie dashboard load is unaffected.
app.get("/dashboard", oauthVerificationLimiter, async (req, res) => {
  const query = req.query || {};
  const cookies = parseCookies(req.headers.cookie);

  // Legacy unauthenticated /dashboard?user=... links are rejected outright.
  if (query.user) {
    console.warn("[auth] Rejected legacy /dashboard?user= access");
    return redirectToLanding(res);
  }

  // ─── Token exchange path ────────────────────────────────────────────
  const accessToken = query.access_token || null;
  if (accessToken) {
    const email = await verifyGoogleAccessToken(accessToken);
    if (!email) {
      console.warn("[auth] Rejected dashboard access — invalid Google token");
      return redirectToLanding(res);
    }

    // Server-side session for the verified email. The cookie carries ONLY the
    // random session id — never the email, never the OAuth token. Proof of
    // identity lives only in this process's session store.
    const session = createSession(email);

    const isSecure =
      req.secure ||
      String(req.headers["x-forwarded-proto"] || "")
        .split(",")[0]
        .trim() === "https";
    res.cookie(SESSION_COOKIE, session.id, {
      httpOnly: true,
      secure: isSecure,
      sameSite: "lax",
      path: "/",
      maxAge: SESSION_TTL_MS,
    });
    console.log(`[auth] Dashboard session started for ${email}`);

    // Drop the token from the URL, keeping only benign params (goal/period/date).
    const safeParams = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) {
      if (["user", "access_token", "token"].includes(key)) continue;
      if (value != null) safeParams.set(key, value);
    }
    const qs = safeParams.toString();
    return res.redirect(302, "/dashboard" + (qs ? "?" + qs : ""));
  }

  // ─── Session cookie path ────────────────────────────────────────────
  // The cookie holds only a session id. Identity comes from the server-side
  // record; a cookie whose id is unknown or expired serves nothing.
  const sessionId = cookies[SESSION_COOKIE] ? String(cookies[SESSION_COOKIE]).trim() : "";
  const session = sessionId ? getSession(sessionId) : null;
  if (!session) {
    console.warn("[auth] Rejected dashboard access — no valid session");
    return redirectToLanding(res);
  }

  // Inject the authenticated identity so dashboard.js can render it.
  const email = session.user;
  if (!isValidEmail(email || "")) {
    console.warn("[auth] Rejected dashboard access — malformed session identity");
    return redirectToLanding(res);
  }

  const safeEmail = email
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;");
  const meta = `<meta name="lisTrack-user" content="${safeEmail}" />`;

  let html;
  try {
    html = fs.readFileSync(DASHBOARD_HTML_PATH, "utf8");
  } catch (err) {
    console.error("[auth] Failed to read dashboard.html:", err);
    return res.status(500).send("Internal server error");
  }
  html = html.replace("</head>", meta + "</head>");
  // Per-user HTML — never let the browser cache it.
  res.set("Cache-Control", "no-store");
  res.type("html").send(html);
});

// Root route — serve index.html from public/html/
app.get("/", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "html", "index.html"));
});

// ─── Database Abstraction ───────────────────────────────────────────────────
// Two drivers: PostgreSQL (production) and SQLite (local dev)
// Both expose the same async interface: { init, all, get, run, close }

const DATA_DIR = path.resolve(__dirname, "data");
const DB_PATH =
  process.env.DATABASE_PATH || path.join(DATA_DIR, "screen-time.db");
let driver = null;

// ─── Domain Normalization ─────────────────────────────────────────────────
// Reduce any user-supplied domain/URL to a bare lowercase hostname.
// Strips scheme, www., port, path, query and hash — mirrors what the
// extension sends (window.location.hostname) and guards the server against
// payloads that arrive with full URLs (old clients, direct API calls).

function normalizeDomain(raw) {
  if (typeof raw !== "string") return "";
  let input = raw.trim().toLowerCase();
  if (!input) return "";

  // Prepend a scheme so new URL() parses bare hostnames like
  // "gemini.google.com" as well as full URLs.
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) {
    input = "http://" + input;
  }

  let hostname = "";
  try {
    hostname = new URL(input).hostname;
  } catch (_) {
    // Manual fallback: scheme → authority, then drop path/query/hash/port.
    let host = input.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "");
    host = host.split(/[/?#]/)[0];
    host = host.replace(/:\d+$/, "");
    hostname = host;
  }

  hostname = hostname.replace(/^www\./, "").replace(/\.$/, "").toLowerCase();
  // Must still look like a hostname (letters/digits/dots/hyphens)
  if (!hostname || !/^[a-z0-9][a-z0-9.-]*$/.test(hostname)) return "";
  return hostname;
}

/**
 * Normalize an application name for storage/display.
 * Unlike domains, app names are free-form (e.g. "Visual Studio Code", "Chrome").
 * We trim, collapse internal whitespace, and lowercase for dedup/grouping.
 * The original casing is preserved for display elsewhere if needed.
 */
function normalizeAppName(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  // Collapse multiple spaces and lowercase for grouping/dedup
  return trimmed.replace(/\s+/g, " ").toLowerCase();
}

// ─── SQLite Driver (sql.js — pure JS, no native compilation) ────────────────

async function createSqliteDriver() {
  const initSqlJs = require("sql.js");
  const SQL = await initSqlJs();

  let db;
  // Ensure the database directory exists (DATABASE_PATH may point anywhere)
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  if (fs.existsSync(DB_PATH)) {
    db = new SQL.Database(fs.readFileSync(DB_PATH));
    console.log(`[db] Loaded existing SQLite database from ${DB_PATH}`);
  } else {
    db = new SQL.Database();
    console.log(`[db] Created new SQLite database at ${DB_PATH}`);
  }

  function save() {
    fs.writeFileSync(DB_PATH, Buffer.from(db.export()));
  }

  return {
    isPostgres: false,

    init: async () => {
      db.run(sql_schema);

      // Migration: add user_id column if the table was created before multi-user support
      try {
        const tableInfo = db.exec("PRAGMA table_info('screen_time')");
        const columns = tableInfo[0]?.values?.map((v) => v[1]) || [];
        if (!columns.includes("user_id")) {
          db.run(
            "ALTER TABLE screen_time ADD COLUMN user_id TEXT NOT NULL DEFAULT ''",
          );
          console.log(
            "[db] SQLite migration: added user_id column to screen_time",
          );
        }
        // Create index AFTER we've verified/added the column — old DBs
        // without user_id would crash if this index were in the schema DDL.
        db.run(
          "CREATE INDEX IF NOT EXISTS idx_screen_time_user ON screen_time(user_id)",
        );
      } catch (err) {
        console.error("[db] SQLite migration error:", err.message);
      }

      // Migration: add seq_id column for deduplication
      // IMPORTANT: The index is created INSIDE the same try block, AFTER the ALTER TABLE.
      // This avoids crash on existing databases where sql_schema DDL's CREATE INDEX
      // would fail because seq_id didn't exist yet on the old table.
      try {
        const tableInfo = db.exec("PRAGMA table_info('screen_time')");
        const columns = tableInfo[0]?.values?.map((v) => v[1]) || [];
        if (!columns.includes("seq_id")) {
          db.run(
            "ALTER TABLE screen_time ADD COLUMN seq_id INTEGER DEFAULT NULL",
          );
          console.log(
            "[db] SQLite migration: added seq_id column to screen_time",
          );
        }
        // Create index AFTER we've verified/added the column
        db.run(
          "CREATE INDEX IF NOT EXISTS idx_screen_time_seq_id ON screen_time(seq_id)",
        );
        // Deduplicate any existing (user_id, seq_id) collisions before
        // enforcing uniqueness (legacy per-tab counters could collide).
        db.run(
          `DELETE FROM screen_time WHERE seq_id IS NOT NULL AND id NOT IN (
             SELECT MIN(id) FROM screen_time WHERE seq_id IS NOT NULL
             GROUP BY user_id, seq_id
           )`,
        );
        // UNIQUE index — enables INSERT ... ON CONFLICT dedup
        db.run(
          "CREATE UNIQUE INDEX IF NOT EXISTS idx_screen_time_user_seq ON screen_time(user_id, seq_id)",
        );
      } catch (err) {
        console.error("[db] SQLite migration error (seq_id):", err.message);
      }

      // Verify the unique index exists — INSERT ... ON CONFLICT depends on it
      try {
        const idxList = db.exec("PRAGMA index_list('screen_time')");
        const hasUserSeq = (idxList[0]?.values || []).some(
          (row) => row[1] === "idx_screen_time_user_seq",
        );
        if (!hasUserSeq) {
          console.error(
            "[db] WARNING: unique index idx_screen_time_user_seq missing — seq_id dedup (ON CONFLICT) will fail. Remove duplicate (user_id, seq_id) rows.",
          );
        }
      } catch (_) {}

      // Migration: add type and app_name columns for application tracking
      try {
        const stInfo = db.exec("PRAGMA table_info('screen_time')");
        const stCols = stInfo[0]?.values?.map((v) => v[1]) || [];
        if (!stCols.includes("type")) {
          db.run(
            "ALTER TABLE screen_time ADD COLUMN type TEXT NOT NULL DEFAULT 'website'",
          );
          console.log(
            "[db] SQLite migration: added type column to screen_time",
          );
        }
        if (!stCols.includes("app_name")) {
          db.run(
            "ALTER TABLE screen_time ADD COLUMN app_name TEXT NOT NULL DEFAULT ''",
          );
          console.log(
            "[db] SQLite migration: added app_name column to screen_time",
          );
        }
        // Index on type + app_name for fast app lookups
        db.run(
          "CREATE INDEX IF NOT EXISTS idx_screen_time_type_app ON screen_time(type, app_name)",
        );
        db.run(
          "CREATE INDEX IF NOT EXISTS idx_screen_time_user_type ON screen_time(user_id, type)",
        );
      } catch (err) {
        console.error(
          "[db] SQLite migration error (type/app_name):",
          err.message,
        );
      }

      // Migration: add user_id column to daily_goals
      try {
        const goalsInfo = db.exec("PRAGMA table_info('daily_goals')");
        const goalCols = goalsInfo[0]?.values?.map((v) => v[1]) || [];
        if (!goalCols.includes("user_id")) {
          db.run(
            "ALTER TABLE daily_goals ADD COLUMN user_id TEXT NOT NULL DEFAULT ''",
          );
          console.log(
            "[db] SQLite migration: added user_id column to daily_goals",
          );
        }
        // Create index on user_id (safe to run even if column already existed)
        db.run(
          "CREATE INDEX IF NOT EXISTS idx_daily_goals_user ON daily_goals(user_id)",
        );
      } catch (err) {
        console.error(
          "[db] SQLite migration error (daily_goals):",
          err.message,
        );
      }

      // Clean up old global goals (user_id is empty — created before per-user goals)
      try {
        db.run("DELETE FROM daily_goals WHERE user_id = ''");
      } catch (_) {}

      // Migration: ensure first_visits table exists (created by base DDL above)
      // Add any future first_visits migrations here, following the same
      // "verify column/table then alter" pattern used for user_id / seq_id.
      try {
        const fv = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='first_visits'");
        if (!fv[0]?.values?.length) {
          db.run(sql_schema_first_visits_fragment);
          console.log("[db] SQLite migration: ensured first_visits table");
        }
        // Migration: ensure first_domain column exists
        const fvInfo = db.exec("PRAGMA table_info('first_visits')");
        const fvCols = fvInfo[0]?.values?.map((v) => v[1]) || [];
        if (!fvCols.includes("first_domain")) {
          db.run("ALTER TABLE first_visits ADD COLUMN first_domain TEXT NOT NULL DEFAULT ''");
          console.log("[db] SQLite migration: added first_domain column to first_visits");
        }
      } catch (err) {
        console.error("[db] SQLite migration error (first_visits):", err.message);
      }

      // Migration: ensure site_visits table exists (created by base DDL above)
      try {
        const sv = db.exec("SELECT name FROM sqlite_master WHERE type='table' AND name='site_visits'");
        if (!sv[0]?.values?.length) {
          db.run(sql_schema_site_visits_fragment);
          console.log("[db] SQLite migration: ensured site_visits table");
        }
      } catch (err) {
        console.error("[db] SQLite migration error (site_visits):", err.message);
      }
      // Indexes are issued unconditionally: the unique index is what makes
      // visit dedup (ON CONFLICT) work, so an older database missing it must
      // still get it.
      try {
        db.run(sql_site_visits_indexes);
      } catch (err) {
        console.error("[db] SQLite index migration error (site_visits):", err.message);
      }

      save();
      console.log("[db] SQLite schema ready");
    },

    all(sql, params = []) {
      const stmt = db.prepare(sql);
      if (params.length > 0) stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      stmt.free();
      return rows;
    },

    get(sql, params = []) {
      const rows = this.all(sql, params);
      return rows.length > 0 ? rows[0] : null;
    },

    run(sql, params = []) {
      const stmt = db.prepare(sql);
      if (params.length > 0) stmt.bind(params);
      stmt.step();
      stmt.free();
      const idRow = db.exec("SELECT last_insert_rowid() AS id");
      const chRow = db.exec("SELECT changes() AS n");
      save();
      return {
        lastInsertRowid: idRow?.[0]?.values?.[0]?.[0] ?? null,
        changes: chRow?.[0]?.values?.[0]?.[0] ?? 0,
      };
    },

    close() {
      save();
      console.log("[db] SQLite saved and closed");
    },
  };
}

// ─── First-Visit Helpers ────────────────────────────────────────────────────
// Record the first trackable ping of the day for a user, keyed on UTC date.
// The *displayed* local time is derived later by the dashboard browser from the
// stored UTC ISO, so no timezone info needs to travel from the extension.

async function recordFirstVisitIfMissing(userId, pingIso) {
  if (!userId) return;
  if (typeof pingIso !== "string" || !pingIso.trim()) return;

  const date = pingIso.slice(0, 10); // YYYY-MM-DD (UTC date of the ping)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return;

  try {
    if (driver.isPostgres) {
      await driver.run(
        `INSERT INTO first_visits (user_id, date, first_ping_iso)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id, date) DO NOTHING`,
        [userId, date, pingIso],
      );
    } else {
      driver.run(
        `INSERT INTO first_visits (user_id, date, first_ping_iso)
         VALUES (?, ?, ?)
         ON CONFLICT(user_id, date) DO NOTHING`,
        [userId, date, pingIso],
      );
    }
  } catch (err) {
    // Never let first-visit bookkeeping break screen-time ingestion.
    console.error("[first-visit] Failed to record first visit:", err.message);
  }
}

/**
 * Get the earliest screen-time timestamp for a specific domain on a given
 * UTC date — powers the "First visit · site.com" line on the Top Site card.
 * Reads the earliest recorded ping directly (works retroactively for all
 * stored data, unlike first_visits which only records the day-wide first ping).
 */
async function getFirstVisitForDomain(userId, date, domain) {
  if (!userId || !date || !domain) return null;
  const row = await driver.get(
    `SELECT MIN("timestamp") AS first_iso
     FROM screen_time
     WHERE date("timestamp") = ? AND user_id = ? AND domain = ? AND "timestamp" IS NOT NULL`,
    [date, userId, domain],
  );
  return row && row.first_iso ? String(row.first_iso) : null;
}

/**
 * Same as getFirstVisitForDomain but scoped to a date range — used by the
 * week / month / custom period views (the first visit to the top domain
 * within the viewed period).
 */
async function getFirstVisitForDomainInRange(userId, startDate, endDate, domain) {
  if (!userId || !startDate || !endDate || !domain) return null;
  const row = await driver.get(
    `SELECT MIN("timestamp") AS first_iso
     FROM screen_time
     WHERE date("timestamp") BETWEEN ? AND ? AND user_id = ? AND domain = ? AND "timestamp" IS NOT NULL`,
    [startDate, endDate, userId, domain],
  );
  return row && row.first_iso ? String(row.first_iso) : null;
}

async function getFirstVisit(userId, date) {
  if (!userId || !date) return null;
  const row = await driver.get(
    `SELECT first_ping_iso FROM first_visits WHERE user_id = ? AND date = ?`,
    [userId, date],
  );
  if (row && row.first_ping_iso) return String(row.first_ping_iso);

  // Fallback: If no dedicated first_visit was recorded (e.g. browsing started before
  // table creation or on older logs), find the earliest timestamp in screen_time for that date.
  try {
    const fallbackRow = await driver.get(
      `SELECT MIN("timestamp") AS first_ping_iso
       FROM screen_time
       WHERE date("timestamp") = ? AND user_id = ? AND "timestamp" IS NOT NULL`,
      [date, userId],
    );
    if (fallbackRow && fallbackRow.first_ping_iso) {
      const iso = String(fallbackRow.first_ping_iso);
      // Auto-backfill into first_visits for instant subsequent lookups
      void recordFirstVisitIfMissing(userId, iso);
      return iso;
    }
  } catch (_) {}

  return null;
}

/**
 * Get the domain + ISO timestamp of the very first screen-time ping on a
 * given UTC date — powers the "First site visited" line under the Websites
 * section. Reads screen_time directly so every recorded domain is eligible
 * and works retroactively on all existing data.
 */
async function getFirstVisitDetails(userId, date) {
  if (!userId || !date) return null;
  const row = await driver.get(
    `SELECT domain, "timestamp" AS first_iso
     FROM screen_time
     WHERE date("timestamp") = ? AND user_id = ? AND "timestamp" IS NOT NULL
     ORDER BY "timestamp"
     LIMIT 1`,
    [date, userId],
  );
  if (!row || !row.first_iso || !row.domain) return null;
  return { domain: String(row.domain), iso: String(row.first_iso) };
}

// ─── PostgreSQL Driver ──────────────────────────────────────────────────────

async function createPostgresDriver(connectionString) {
  const { Pool } = require("pg");
  const pool = new Pool({
    connectionString,
    ssl: { rejectUnauthorized: false },
    max: 10,
  });

  // Test connection
  await pool.query("SELECT 1");

  // Convert ? placeholders to $1, $2, $3 ... for PostgreSQL
  const q = (sql, params = []) => {
    let idx = 0;
    const converted = sql.replace(/\?/g, () => `$${++idx}`);
    return pool.query(converted, params);
  };

  return {
    isPostgres: true,

    init: async () => {
      await pool.query(sql_schema_pg);

      // Migration: add user_id column if the table was created before multi-user support
      try {
        const colResult = await pool.query(`
          SELECT column_name FROM information_schema.columns
          WHERE table_name = 'screen_time' AND column_name = 'user_id'
        `);
        if (colResult.rows.length === 0) {
          await pool.query(
            `ALTER TABLE screen_time ADD COLUMN user_id TEXT NOT NULL DEFAULT ''`,
          );
          console.log("[db] PostgreSQL migration: added user_id column");
        }
        // Create index AFTER we've verified/added the column — old tables
        // without user_id would crash if this index were in the schema DDL.
        await pool.query(
          `CREATE INDEX IF NOT EXISTS idx_screen_time_user ON screen_time(user_id)`,
        );
      } catch (err) {
        console.error("[db] PostgreSQL migration error:", err.message);
      }

      // Migration: add seq_id column for deduplication
      // IMPORTANT: The index is created INSIDE the same try block, AFTER the ALTER
      // TABLE ADD COLUMN (or at least after we've verified the column exists).
      // This avoids crash on existing databases where sql_schema_pg DDL's CREATE
      // INDEX would fail because seq_id didn't exist yet on the old table.
      try {
        const colResult = await pool.query(`
          SELECT column_name FROM information_schema.columns
          WHERE table_name = 'screen_time' AND column_name = 'seq_id'
        `);
        if (colResult.rows.length === 0) {
          await pool.query(
            `ALTER TABLE screen_time ADD COLUMN seq_id INTEGER DEFAULT NULL`,
          );
          console.log("[db] PostgreSQL migration: added seq_id column");
        }
        // Create index AFTER we've verified/added the column
        await pool.query(
          `CREATE INDEX IF NOT EXISTS idx_screen_time_seq_id ON screen_time(seq_id)`,
        );
        // Widen seq_id to TEXT so UUID-based ids fit (legacy INTEGER column)
        const typeResult = await pool.query(`
          SELECT data_type FROM information_schema.columns
          WHERE table_name = 'screen_time' AND column_name = 'seq_id'
        `);
        if (
          typeResult.rows.length > 0 &&
          String(typeResult.rows[0].data_type).toLowerCase() === "integer"
        ) {
          await pool.query(
            `ALTER TABLE screen_time ALTER COLUMN seq_id TYPE TEXT USING seq_id::text`,
          );
          console.log("[db] PostgreSQL migration: widened seq_id to TEXT");
        }
        // Deduplicate any existing (user_id, seq_id) collisions before
        // enforcing uniqueness (legacy per-tab counters could collide).
        await pool.query(`
          DELETE FROM screen_time a USING screen_time b
          WHERE a.id > b.id
            AND a.user_id = b.user_id
            AND a.seq_id = b.seq_id
            AND a.seq_id IS NOT NULL
        `);
        // UNIQUE index — enables INSERT ... ON CONFLICT dedup
        await pool.query(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_screen_time_user_seq ON screen_time(user_id, seq_id)`,
        );
      } catch (err) {
        console.error("[db] PostgreSQL migration error (seq_id):", err.message);
      }

      // Verify the unique index exists — INSERT ... ON CONFLICT depends on it
      try {
        const idxRes = await pool.query(
          `SELECT 1 FROM pg_indexes WHERE tablename = 'screen_time' AND indexname = 'idx_screen_time_user_seq'`,
        );
        if (idxRes.rows.length === 0) {
          console.error(
            "[db] WARNING: unique index idx_screen_time_user_seq missing — seq_id dedup (ON CONFLICT) will fail.",
          );
        }
      } catch (_) {}

      // Migration: add type and app_name columns for application tracking
      try {
        const colResult = await pool.query(`
          SELECT column_name FROM information_schema.columns
          WHERE table_name = 'screen_time' AND column_name = 'type'
        `);
        if (colResult.rows.length === 0) {
          await pool.query(
            `ALTER TABLE screen_time ADD COLUMN type TEXT NOT NULL DEFAULT 'website'`,
          );
          console.log(
            "[db] PostgreSQL migration: added type column to screen_time",
          );
        }
        const appColResult = await pool.query(`
          SELECT column_name FROM information_schema.columns
          WHERE table_name = 'screen_time' AND column_name = 'app_name'
        `);
        if (appColResult.rows.length === 0) {
          await pool.query(
            `ALTER TABLE screen_time ADD COLUMN app_name TEXT NOT NULL DEFAULT ''`,
          );
          console.log(
            "[db] PostgreSQL migration: added app_name column to screen_time",
          );
        }
        await pool.query(
          `CREATE INDEX IF NOT EXISTS idx_screen_time_type_app ON screen_time(type, app_name)`,
        );
        await pool.query(
          `CREATE INDEX IF NOT EXISTS idx_screen_time_user_type ON screen_time(user_id, type)`,
        );
      } catch (err) {
        console.error(
          "[db] PostgreSQL migration error (type/app_name):",
          err.message,
        );
      }

      // Migration: ensure indexes exist for new columns
      try {
        await pool.query(
          `CREATE INDEX IF NOT EXISTS idx_screen_time_user ON screen_time(user_id)`,
        );
      } catch (err) {
        console.error("[db] PostgreSQL index migration error:", err.message);
      }

      // Migration: add user_id column to daily_goals
      try {
        const colResult = await pool.query(`
          SELECT column_name FROM information_schema.columns
          WHERE table_name = 'daily_goals' AND column_name = 'user_id'
        `);
        if (colResult.rows.length === 0) {
          await pool.query(
            `ALTER TABLE daily_goals ADD COLUMN user_id TEXT NOT NULL DEFAULT ''`,
          );
          console.log(
            "[db] PostgreSQL migration: added user_id column to daily_goals",
          );
        }
        // Create index on user_id (safe to run even if column already existed)
        await pool.query(
          `CREATE INDEX IF NOT EXISTS idx_daily_goals_user ON daily_goals(user_id)`,
        );
      } catch (err) {
        console.error(
          "[db] PostgreSQL migration error (daily_goals):",
          err.message,
        );
      }

      // Clean up old global goals
      try {
        await pool.query(`DELETE FROM daily_goals WHERE user_id = ''`);
      } catch (_) {}

      // Migration: ensure first_visits table exists (created by base DDL above).
      // Any future first_visits migrations go here, mirroring the SQLite path.
      try {
        const fv = await pool.query(`
          SELECT 1 FROM information_schema.tables
          WHERE table_name = 'first_visits'
        `);
        if (fv.rows.length === 0) {
          await pool.query(sql_schema_first_visits_fragment_pg);
          console.log("[db] PostgreSQL migration: ensured first_visits table");
        }
      } catch (err) {
        console.error("[db] PostgreSQL migration error (first_visits):", err.message);
      }

      // Migration: ensure site_visits table exists (created by base DDL above).
      try {
        const sv = await pool.query(`
          SELECT 1 FROM information_schema.tables
          WHERE table_name = 'site_visits'
        `);
        if (sv.rows.length === 0) {
          await pool.query(sql_schema_site_visits_fragment_pg);
          console.log("[db] PostgreSQL migration: ensured site_visits table");
        }
      } catch (err) {
        console.error("[db] PostgreSQL migration error (site_visits):", err.message);
      }
      // Indexes are issued unconditionally — the unique index is what makes
      // visit dedup (ON CONFLICT) work on an existing database too.
      try {
        await pool.query(sql_site_visits_indexes);
      } catch (err) {
        console.error("[db] PostgreSQL index migration error (site_visits):", err.message);
      }

      console.log("[db] PostgreSQL schema ready");
    },

    async all(sql, params = []) {
      const result = await q(sql, params);
      return result.rows;
    },

    async get(sql, params = []) {
      const rows = await this.all(sql, params);
      return rows.length > 0 ? rows[0] : null;
    },

    async run(sql, params = []) {
      // For INSERT queries, append RETURNING id so we get the inserted row back
      const sqlToRun = sql.trim().toUpperCase().startsWith("INSERT")
        ? sql + " RETURNING id"
        : sql;
      const result = await q(sqlToRun, params);
      return {
        lastInsertRowid: result.rows?.[0]?.id ?? null,
        changes: result.rowCount ?? 0,
      };
    },

    async close() {
      await pool.end();
      console.log("[db] PostgreSQL pool closed");
    },
  };
}

// ─── Schema SQL ─────────────────────────────────────────────────────────────

// Note: Double-quoted identifiers are needed for PostgreSQL case-sensitivity.
// SQLite accepts them too, so we use a single schema for both DDL.
const sql_schema = `
  CREATE TABLE IF NOT EXISTS screen_time (
    id              INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id         TEXT NOT NULL DEFAULT '',
    domain          TEXT NOT NULL,
    path            TEXT NOT NULL DEFAULT '/',
    durationSeconds REAL NOT NULL,
    timestamp       TEXT NOT NULL,
    type            TEXT NOT NULL DEFAULT 'website',
    app_name        TEXT NOT NULL DEFAULT '',
    seq_id          TEXT DEFAULT NULL,
    recovered       INTEGER NOT NULL DEFAULT 0,
    ingested_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_screen_time_domain ON screen_time(domain);
  CREATE INDEX IF NOT EXISTS idx_screen_time_timestamp ON screen_time(timestamp);

  CREATE TABLE IF NOT EXISTS daily_goals (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id       TEXT NOT NULL DEFAULT '',
    domain        TEXT NOT NULL,
    max_minutes   REAL NOT NULL,
    enabled       INTEGER NOT NULL DEFAULT 1,
    created_at    TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE INDEX IF NOT EXISTS idx_daily_goals_domain ON daily_goals(domain);

  CREATE TABLE IF NOT EXISTS first_visits (
    user_id         TEXT NOT NULL,
    date            TEXT NOT NULL,
    first_ping_iso TEXT NOT NULL,
    recorded_at    TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (user_id, date)
  );

  CREATE INDEX IF NOT EXISTS idx_first_visits_date ON first_visits(date);

  CREATE TABLE IF NOT EXISTS site_visits (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     TEXT NOT NULL,
    domain      TEXT NOT NULL,
    visit_id    TEXT NOT NULL,
    visited_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_site_visits_user_visit ON site_visits(user_id, visit_id);
  CREATE INDEX IF NOT EXISTS idx_site_visits_user_domain ON site_visits(user_id, domain);
  CREATE INDEX IF NOT EXISTS idx_site_visits_visited_at ON site_visits(visited_at);
`;

// PostgreSQL schema uses SERIAL instead of AUTOINCREMENT and BOOLEAN + NOW()
const sql_schema_pg = `
  CREATE TABLE IF NOT EXISTS screen_time (
    id              SERIAL PRIMARY KEY,
    user_id         TEXT NOT NULL DEFAULT '',
    domain          TEXT NOT NULL,
    path            TEXT NOT NULL DEFAULT '/',
    "durationSeconds" DOUBLE PRECISION NOT NULL,
    timestamp       TIMESTAMP NOT NULL,
    type            TEXT NOT NULL DEFAULT 'website',
    app_name        TEXT NOT NULL DEFAULT '',
    seq_id          TEXT DEFAULT NULL,
    recovered       BOOLEAN NOT NULL DEFAULT FALSE,
    ingested_at     TIMESTAMP NOT NULL DEFAULT NOW()
  );

  CREATE INDEX IF NOT EXISTS idx_screen_time_domain ON screen_time(domain);
  CREATE INDEX IF NOT EXISTS idx_screen_time_timestamp ON screen_time(timestamp);

  CREATE TABLE IF NOT EXISTS daily_goals (
    id            SERIAL PRIMARY KEY,
    user_id       TEXT NOT NULL DEFAULT '',
    domain        TEXT NOT NULL,
    max_minutes   DOUBLE PRECISION NOT NULL,
    enabled       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at    TIMESTAMP NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMP NOT NULL DEFAULT NOW()
  );

  CREATE INDEX IF NOT EXISTS idx_daily_goals_domain ON daily_goals(domain);

  CREATE TABLE IF NOT EXISTS first_visits (
    user_id         TEXT NOT NULL,
    date            TEXT NOT NULL,
    first_ping_iso TEXT NOT NULL,
    recorded_at    TIMESTAMP NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, date)
  );

  CREATE INDEX IF NOT EXISTS idx_first_visits_date ON first_visits(date);

  CREATE TABLE IF NOT EXISTS site_visits (
    id          SERIAL PRIMARY KEY,
    user_id     TEXT NOT NULL,
    domain      TEXT NOT NULL,
    visit_id    TEXT NOT NULL,
    visited_at  TIMESTAMP NOT NULL DEFAULT NOW()
  );

  CREATE UNIQUE INDEX IF NOT EXISTS idx_site_visits_user_visit ON site_visits(user_id, visit_id);
  CREATE INDEX IF NOT EXISTS idx_site_visits_user_domain ON site_visits(user_id, domain);
  CREATE INDEX IF NOT EXISTS idx_site_visits_visited_at ON site_visits(visited_at);
`;

// ─── first_visits DDL fragments (used by migrations to ensure the table exists)
// Kept separate from sql_schema / sql_schema_pg so migrations can re-run them
// safely even if the base DDL was added in a previous version.
const sql_schema_first_visits_fragment = `
  CREATE TABLE IF NOT EXISTS first_visits (
    user_id         TEXT NOT NULL,
    date            TEXT NOT NULL,
    first_ping_iso TEXT NOT NULL,
    recorded_at    TEXT NOT NULL DEFAULT (datetime('now')),\r\n    PRIMARY KEY (user_id, date)
  );

  CREATE INDEX IF NOT EXISTS idx_first_visits_date ON first_visits(date);
`;

const sql_schema_first_visits_fragment_pg = `
  CREATE TABLE IF NOT EXISTS first_visits (
    user_id         TEXT NOT NULL,
    date            TEXT NOT NULL,
    first_ping_iso TEXT NOT NULL,
    recorded_at    TIMESTAMP NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, date)
  );

  CREATE INDEX IF NOT EXISTS idx_first_visits_date ON first_visits(date);
`;

// ─── site_visits DDL fragments (used by migrations to ensure the table exists)
// Mirrors the first_visits fragment pattern: the base DDL above creates the
// table on a fresh database, and these fragments bring an EXISTING database
// up to the same shape. The unique index is what makes
// `ON CONFLICT(user_id, visit_id) DO NOTHING` work, so it is re-issued
// unconditionally by the migrations rather than only on creation.

const sql_schema_site_visits_fragment = `
  CREATE TABLE IF NOT EXISTS site_visits (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id     TEXT NOT NULL,
    domain      TEXT NOT NULL,
    visit_id    TEXT NOT NULL,
    visited_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
`;

const sql_schema_site_visits_fragment_pg = `
  CREATE TABLE IF NOT EXISTS site_visits (
    id          SERIAL PRIMARY KEY,
    user_id     TEXT NOT NULL,
    domain      TEXT NOT NULL,
    visit_id    TEXT NOT NULL,
    visited_at  TIMESTAMP NOT NULL DEFAULT NOW()
  );
`;

// Index DDL is identical on both engines (both accept IF NOT EXISTS), so it
// is shared by the two migration paths.
const sql_site_visits_indexes = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_site_visits_user_visit ON site_visits(user_id, visit_id);
  CREATE INDEX IF NOT EXISTS idx_site_visits_user_domain ON site_visits(user_id, domain);
  CREATE INDEX IF NOT EXISTS idx_site_visits_visited_at ON site_visits(visited_at);
`;

// ─── Database Helper Functions ──────────────────────────────────────────────

/**
 * Insert a screen-time log entry into storage with deduplication.
 *
 * DEDUP: If the entry includes a seq_id, we check if it has already been
 * processed. This prevents double-counting when crash-recovered payloads
 * are replayed after the original had already been saved.
 *
 * PRECISION: durationSeconds is stored at full precision (DOUBLE/REAL).
 * Only the aggregation queries round, preserving granularity.
 */
async function insertScreenTimeLog(entry) {
  const userId = entry.userId || "";

  // ─── Dedup by (user_id, seq_id) — atomic ──────────────────────────
  // INSERT ... ON CONFLICT DO NOTHING relies on the UNIQUE index
  // idx_screen_time_user_seq, so the check-and-insert happens atomically
  // in one statement — no SELECT-then-INSERT race, and dedup is scoped to
  // the user (two users can safely share the same seq_id).
  if (entry.seq_id != null) {
    const result = await driver.run(
      `INSERT INTO screen_time (user_id, domain, path, "durationSeconds", "timestamp", seq_id, recovered)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, seq_id) DO NOTHING`,
      [
        userId,
        entry.domain,
        entry.path,
        entry.durationSeconds,
        entry.timestamp,
        entry.seq_id,
        driver.isPostgres ? !!entry.recovered : entry.recovered ? 1 : 0,
      ],
    );

    if (result.changes === 0) {
      // Conflict — row already exists for this user + seq_id.
      const existing = await driver.get(
        `SELECT id FROM screen_time WHERE user_id = ? AND seq_id = ?`,
        [userId, entry.seq_id],
      );
      if (existing) {
        console.log(
          `[screen-time] Dedup: seq_id ${entry.seq_id} already exists (id=${existing.id})`,
        );
      }
      entry._id = existing ? existing.id : null;
      return entry; // Skip insert — already counted
    }

    entry._id = result.lastInsertRowid;
    return entry;
  }

  // No seq_id (e.g. seed data) — plain insert
  const result = await driver.run(
    `INSERT INTO screen_time (user_id, domain, path, "durationSeconds", "timestamp", seq_id, recovered)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [
      userId,
      entry.domain,
      entry.path,
      entry.durationSeconds,
      entry.timestamp,
      null,
      driver.isPostgres ? !!entry.recovered : entry.recovered ? 1 : 0,
    ],
  );
  entry._id = result.lastInsertRowid;
  return entry;
}

/**
 * Insert an application usage log entry into storage with deduplication.
 * Mirrors insertScreenTimeLog but stores type='application' and the app name
 * in app_name (domain is left empty for apps).
 */
async function insertAppTimeLog(entry) {
  const userId = entry.userId || "";

  if (entry.seq_id != null) {
    const result = await driver.run(
      `INSERT INTO screen_time (user_id, domain, path, "durationSeconds", "timestamp", type, app_name, seq_id, recovered)
       VALUES (?, '', '', ?, ?, 'application', ?, ?, ?)
       ON CONFLICT(user_id, seq_id) DO NOTHING`,
      [
        userId,
        entry.durationSeconds,
        entry.timestamp,
        entry.app_name,
        entry.seq_id,
        driver.isPostgres ? !!entry.recovered : entry.recovered ? 1 : 0,
      ],
    );

    if (result.changes === 0) {
      const existing = await driver.get(
        `SELECT id FROM screen_time WHERE user_id = ? AND seq_id = ?`,
        [userId, entry.seq_id],
      );
      if (existing) {
        console.log(
          `[app-time] Dedup: seq_id ${entry.seq_id} already exists (id=${existing.id})`,
        );
      }
      entry._id = existing ? existing.id : null;
      return entry;
    }

    entry._id = result.lastInsertRowid;
    return entry;
  }

  const result = await driver.run(
    `INSERT INTO screen_time (user_id, domain, path, "durationSeconds", "timestamp", type, app_name, seq_id, recovered)
     VALUES (?, '', '', ?, ?, 'application', ?, ?, ?)`,
    [
      userId,
      entry.durationSeconds,
      entry.timestamp,
      entry.app_name,
      null,
      driver.isPostgres ? !!entry.recovered : entry.recovered ? 1 : 0,
    ],
  );
  entry._id = result.lastInsertRowid;
  return entry;
}

/**
 * Retrieve all screen-time logs from storage.
 */
async function getAllScreenTimeLogs(userId) {
  const rows = await driver.all(
    `SELECT id, domain, path, "durationSeconds", "timestamp", type, app_name, recovered, ingested_at
     FROM screen_time
     WHERE user_id = ?
     ORDER BY id DESC`,
    [userId || ""],
  );
  return rows.map((row) => ({
    ...row,
    recovered: row.recovered === 1 || row.recovered === true,
  }));
}

/**
 * Aggregate screen-time logs grouped by domain for a given date.
 *
 * PRECISION FIX: Round to 6 decimal places instead of 2. This preserves
 * sub-second precision (1 second = 0.016666 minutes). With 2 decimal places,
 * anything below 0.005 minutes (~0.3 seconds) rounded to zero, losing data.
 * With 6 decimal places, sub-millisecond precision is preserved.
 */
async function getAggregatedByDomain(date, userId) {
  const dateValue = date || new Date().toISOString().slice(0, 10);
  const rows = await driver.all(
    `SELECT domain, ROUND(CAST(SUM("durationSeconds") / 60.0 AS NUMERIC), 6) AS "totalMinutes"
     FROM screen_time
     WHERE date("timestamp") = ? AND user_id = ? AND type = 'website'
     GROUP BY domain
     ORDER BY "totalMinutes" DESC`,
    [dateValue, userId || ""],
  );
  return rows.map((row) => ({
    domain: row.domain,
    totalMinutes: Number(row.totalMinutes) || 0,
  }));
}

/**
 * Return all distinct dates that have screen-time data, sorted descending.
 */
async function getAvailableDates(userId) {
  const rows = await driver.all(
    `SELECT DISTINCT date("timestamp") AS d
     FROM screen_time
     WHERE date("timestamp") IS NOT NULL AND user_id = ?
     ORDER BY d DESC`,
    [userId || ""],
  );
  return rows.map((row) => row.d);
}

/**
 * Calculate the start and end date of a period (week or month) containing
 * the given reference date.
 */
function getPeriodRange(dateStr, period) {
  const d = new Date(dateStr + "T00:00:00Z");
  if (isNaN(d.getTime())) return { start: dateStr, end: dateStr };

  if (period === "week") {
    const day = d.getUTCDay();
    const diff = day === 0 ? -6 : 1 - day;
    const start = new Date(d);
    start.setUTCDate(d.getUTCDate() + diff);
    const end = new Date(start);
    end.setUTCDate(start.getUTCDate() + 6);
    return {
      start: start.toISOString().slice(0, 10),
      end: end.toISOString().slice(0, 10),
    };
  }

  if (period === "month") {
    const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
    return {
      start: start.toISOString().slice(0, 10),
      end: end.toISOString().slice(0, 10),
    };
  }

  if (period === "7days") {
    const start = new Date(d);
    start.setUTCDate(d.getUTCDate() - 6);
    return {
      start: start.toISOString().slice(0, 10),
      end: dateStr,
    };
  }

  if (period === "30days") {
    const start = new Date(d);
    start.setUTCDate(d.getUTCDate() - 29);
    return {
      start: start.toISOString().slice(0, 10),
      end: dateStr,
    };
  }

  return { start: dateStr, end: dateStr };
}

/**
 * Calculate the start and end date for a visit time range.
 * Uses UTC dates consistently with the rest of the codebase.
 * Returns { start, end } as YYYY-MM-DD strings, or null for "all" (no filter).
 */
function getVisitDateRange(range) {
  const today = new Date().toISOString().slice(0, 10);
  const d = new Date(today + "T00:00:00Z");

  if (range === "today") {
    return { start: today, end: today };
  }

  if (range === "week") {
    // Week: Monday to Sunday (UTC)
    const day = d.getUTCDay(); // 0 = Sunday
    const diff = day === 0 ? -6 : 1 - day; // Monday is day 1
    const start = new Date(d);
    start.setUTCDate(d.getUTCDate() + diff);
    const end = new Date(start);
    end.setUTCDate(start.getUTCDate() + 6);
    return {
      start: start.toISOString().slice(0, 10),
      end: end.toISOString().slice(0, 10),
    };
  }

  if (range === "month") {
    // Month: first to last day of current month (UTC)
    const start = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1));
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0));
    return {
      start: start.toISOString().slice(0, 10),
      end: end.toISOString().slice(0, 10),
    };
  }

  if (range === "all" || range === undefined || range === null) {
    return null; // No filter
  }

  throw new Error(`Invalid range: ${range}`);
}

/**
 * Aggregate screen-time logs grouped by domain for a date range.
 */
async function getAggregatedByDomainForPeriod(startDate, endDate, userId) {
  const rows = await driver.all(
    `SELECT domain, ROUND(CAST(SUM("durationSeconds") / 60.0 AS NUMERIC), 6) AS "totalMinutes"
     FROM screen_time
     WHERE date("timestamp") >= ? AND date("timestamp") <= ? AND user_id = ? AND type = 'website'
     GROUP BY domain
     ORDER BY "totalMinutes" DESC`,
    [startDate, endDate, userId || ""],
  );
  return rows.map((row) => ({
    domain: row.domain,
    totalMinutes: Number(row.totalMinutes) || 0,
  }));
}

/**
 * Aggregate application usage grouped by app_name for a specific date.
 */
async function getAggregatedByAppForDate(date, userId) {
  const dateValue = date || new Date().toISOString().slice(0, 10);
  const rows = await driver.all(
    `SELECT app_name, ROUND(CAST(SUM("durationSeconds") / 60.0 AS NUMERIC), 6) AS "totalMinutes"
     FROM screen_time
     WHERE date("timestamp") = ? AND user_id = ? AND type = 'application' AND app_name <> ''
     GROUP BY app_name
     ORDER BY "totalMinutes" DESC`,
    [dateValue, userId || ""],
  );
  return rows.map((row) => ({
    app_name: row.app_name,
    totalMinutes: Number(row.totalMinutes) || 0,
  }));
}

/**
 * Aggregate application usage grouped by app_name for a date range.
 */
async function getAggregatedByAppForPeriod(startDate, endDate, userId) {
  const rows = await driver.all(
    `SELECT app_name, ROUND(CAST(SUM("durationSeconds") / 60.0 AS NUMERIC), 6) AS "totalMinutes"
     FROM screen_time
     WHERE date("timestamp") >= ? AND date("timestamp") <= ? AND user_id = ? AND type = 'application' AND app_name <> ''
     GROUP BY app_name
     ORDER BY "totalMinutes" DESC`,
    [startDate, endDate, userId || ""],
  );
  return rows.map((row) => ({
    app_name: row.app_name,
    totalMinutes: Number(row.totalMinutes) || 0,
  }));
}

/**
 * Return total minutes per day for a date range.
 */
async function getDailyBreakdownForPeriod(startDate, endDate, userId) {
  const rows = await driver.all(
    `SELECT date("timestamp") AS d, ROUND(CAST(SUM("durationSeconds") / 60.0 AS NUMERIC), 6) AS "totalMinutes"
     FROM screen_time
     WHERE date("timestamp") IS NOT NULL AND date("timestamp") >= ? AND date("timestamp") <= ? AND user_id = ?
     GROUP BY date("timestamp")
     ORDER BY d ASC`,
    [startDate, endDate, userId || ""],
  );
  return rows.map((row) => ({
    date: row.d,
    totalMinutes: Number(row.totalMinutes) || 0,
  }));
}

// ─── Site Visit Helpers ────────────────────────────────────────────────────
// One row per engaged visit. DEDUP mirrors insertScreenTimeLog: a UNIQUE
// index on (user_id, visit_id) plus INSERT ... ON CONFLICT DO NOTHING, so
// the check-and-insert is a single atomic statement and two users may safely
// share the same visit_id.

/** Longest accepted visit_id. Keeps a hostile payload out of the index. */
const VISIT_ID_MAX_LENGTH = 128;

/**
 * Validate + normalize a client-supplied visit identifier.
 * Returns the trimmed id, or null when it is not usable.
 */
function normalizeVisitId(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  // URN-ish charset: UUIDs, base36 timestamps, opaque client ids.
  if (!/^[A-Za-z0-9._:-]+$/.test(trimmed)) return null;
  if (trimmed.length > VISIT_ID_MAX_LENGTH) return null;
  return trimmed;
}

/**
 * Insert one engaged site visit, duplicate-safe on (user_id, visit_id).
 *
 * `userId` MUST be the authenticated principal — never a client-supplied
 * value. `domain` is already normalized by the route.
 *
 * @returns {Promise<{inserted: boolean, id: number|string|null}>}
 */
async function insertSiteVisit({ userId, domain, visitId, visitedAt }) {
  const result = await driver.run(
    `INSERT INTO site_visits (user_id, domain, visit_id, visited_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, visit_id) DO NOTHING`,
    [userId || "", domain, visitId, visitedAt],
  );
  // changes === 0 means the row already existed for this user + visit_id.
  return { inserted: result.changes > 0, id: result.lastInsertRowid ?? null };
}

/**
 * Read a user's stored site visits. Used by the focused tests (and available
 * to the future aggregation work) — there is deliberately no HTTP read route
 * for visits yet.
 */
async function getSiteVisitsForUser(userId) {
  if (!userId) return [];
  return driver.all(
    `SELECT id, user_id, domain, visit_id, visited_at
     FROM site_visits
     WHERE user_id = ?
     ORDER BY id ASC`,
    [userId],
  );
}

/**
 * Get visit counts grouped by domain for a user.
 * Returns domains with their visit counts, ordered by count descending.
 * @param {string} userId - The user ID
 * @param {string} [range] - Optional time range: "today", "week", "month", "all"
 */
async function getSiteVisitCountsForUser(userId, range) {
  if (!userId) return [];

  const dateRange = getVisitDateRange(range);

  let sql = `SELECT domain, COUNT(*) AS visit_count
      FROM site_visits
      WHERE user_id = ?`;
  const params = [userId];

  if (dateRange) {
    sql += ` AND date(visited_at) >= ? AND date(visited_at) <= ?`;
    params.push(dateRange.start, dateRange.end);
  }

  sql += ` GROUP BY domain ORDER BY visit_count DESC`;

  const rows = await driver.all(sql, params);
  return rows.map((row) => ({
    domain: row.domain,
    visitCount: Number(row.visit_count) || 0,
  }));
}

// ─── Daily Goals Helper Functions ───────────────────────────────────────────

/**
 * Get daily goals for a specific user.
 */
async function getGoals(userId) {
  if (!userId) return [];
  const rows = await driver.all(
    `SELECT id, user_id, domain, max_minutes, enabled, created_at, updated_at
     FROM daily_goals
     WHERE user_id = ?
     ORDER BY created_at DESC`,
    [userId],
  );
  return rows.map((row) => ({
    ...row,
    enabled: row.enabled === 1 || row.enabled === true,
    max_minutes: Number(row.max_minutes),
  }));
}

/**
 * Create a new daily goal for a specific user.
 */
async function createGoal(domain, maxMinutes, userId) {
  // domain is already normalized by the route via normalizeDomain()
  const result = await driver.run(
    `INSERT INTO daily_goals (user_id, domain, max_minutes) VALUES (?, ?, ?)`,
    [userId || "", domain, maxMinutes],
  );
  return { id: result.lastInsertRowid };
}

/**
 * Update an existing daily goal (only if it belongs to the user).
 */
async function updateGoal(id, fields, userId) {
  const goal = await driver.get(
    "SELECT user_id FROM daily_goals WHERE id = ?",
    [id],
  );
  if (!goal || goal.user_id !== userId) return { updated: false };

  const sets = [];
  const values = [];

  if (fields.domain !== undefined) {
    const cleanedDomain = normalizeDomain(fields.domain);
    if (!cleanedDomain) return { updated: false, invalidDomain: true };
    sets.push("domain = ?");
    values.push(cleanedDomain);
  }
  if (fields.max_minutes !== undefined) {
    sets.push("max_minutes = ?");
    values.push(fields.max_minutes);
  }
  if (fields.enabled !== undefined) {
    sets.push("enabled = ?");
    values.push(fields.enabled ? 1 : 0);
  }

  if (sets.length === 0) return { updated: false };

  // Use correct "now" for each database
  const nowExpr = driver.isPostgres ? "NOW()" : "datetime('now')";
  sets.push(`updated_at = ${nowExpr}`);
  values.push(id);

  const result = await driver.run(
    `UPDATE daily_goals SET ${sets.join(", ")} WHERE id = ?`,
    values,
  );
  return { updated: result.changes > 0 };
}

/**
 * Delete a daily goal (only if it belongs to the user).
 */
async function deleteGoal(id, userId) {
  const goal = await driver.get(
    "SELECT user_id FROM daily_goals WHERE id = ?",
    [id],
  );
  if (!goal || goal.user_id !== userId) return { deleted: false };

  const result = await driver.run("DELETE FROM daily_goals WHERE id = ?", [id]);
  return { deleted: result.changes > 0 };
}

/**
 * Get today's usage minutes for a specific domain.
 */
async function getTodayMinutesForDomain(domain, userId) {
  const today = new Date().toISOString().slice(0, 10);
  const row = await driver.get(
    `SELECT ROUND(CAST(SUM("durationSeconds") / 60.0 AS NUMERIC), 6) AS "totalMinutes"
     FROM screen_time
     WHERE date("timestamp") = ? AND domain = ? AND user_id = ?`,
    [today, domain, userId || ""],
  );
  return (row && Number(row.totalMinutes)) || 0;
}

/**
 * Get goal status — compare today's usage against the user's enabled goals.
 */
async function getGoalStatus(userId) {
  const goals = await getGoals(userId);
  const enabledGoals = goals.filter((g) => g.enabled);

  if (enabledGoals.length === 0) return [];

  // Batch query: fetch today's minutes for ALL enabled domains in one
  // GROUP BY instead of N separate queries (N+1 fix).
  const today = new Date().toISOString().slice(0, 10);
  const placeholders = enabledGoals.map(() => '?').join(',');
  const rows = await driver.all(
    `SELECT domain, ROUND(CAST(SUM("durationSeconds") / 60.0 AS NUMERIC), 6) AS "totalMinutes"
     FROM screen_time
     WHERE date("timestamp") = ? AND user_id = ? AND domain IN (${placeholders})
     GROUP BY domain`,
    [today, userId || '', ...enabledGoals.map((g) => g.domain)],
  );

  // Build lookup map: domain → todayMinutes
  const minutesMap = {};
  for (const row of rows) {
    minutesMap[row.domain] = Number(row.totalMinutes) || 0;
  }

  const result = [];
  for (const goal of enabledGoals) {
    const todayMinutes = minutesMap[goal.domain] || 0;
    const percentage =
      goal.max_minutes > 0
        ? Math.min(Math.round((todayMinutes / goal.max_minutes) * 100), 999)
        : 0;

    result.push({
      id: goal.id,
      domain: goal.domain,
      maxMinutes: goal.max_minutes,
      todayMinutes,
      percentage,
      remainingMinutes: Math.max(0, goal.max_minutes - todayMinutes),
      exceeded: todayMinutes > goal.max_minutes,
      approaching: percentage >= 80 && percentage < 100,
    });
  }
  return result;
}

// ─── Routes ─────────────────────────────────────────────────────────────────

/**
 * POST /api/screen-time
 * Accepts screen-time payloads sent by the tracking snippet.
 */
app.post("/api/screen-time", requireAuth, async (req, res) => {
  try {
    let payload = req.body;

    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch (parseErr) {
        return res.status(400).json({
          status: "error",
          message: "Invalid JSON in request body",
        });
      }
    }

    // Identity comes exclusively from requireAuth. A client-supplied
    // userToken in the body is ignored — data is always attributed to the
    // authenticated principal.
    const userToken = req.authenticatedUser;

    if (!payload || !payload.domain || !payload.durationSeconds) {
      return res.status(400).json({
        status: "error",
        message: "Missing required fields: domain, durationSeconds",
        received: payload,
      });
    }

    if (
      typeof payload.durationSeconds !== "number" ||
      payload.durationSeconds < 0
    ) {
      return res.status(400).json({
        status: "error",
        message: "durationSeconds must be a non-negative number",
      });
    }

    if (payload.durationSeconds > 3600) {
      return res.status(400).json({
        status: "error",
        message: "durationSeconds exceeds maximum allowed (3600)",
      });
    }

    const entry = {
      userId: userToken,
      domain: normalizeDomain(payload.domain),
      path: String(payload.path || "/"),
      durationSeconds: payload.durationSeconds,
      timestamp: payload.timestamp || new Date().toISOString(),
      seq_id: payload.seq_id != null ? String(payload.seq_id) : null,
      recovered: payload.recovered === true,
    };

    if (
      entry.domain === "localhost" ||
      entry.domain === "127.0.0.1" ||
      entry.domain === ""
    ) {
      return res.status(200).json({ status: "ignored", reason: "localhost" });
    }

    await insertScreenTimeLog(entry);

    // Record the first trackable ping of the day (UTC date), if this is the first.
    // The dashboard later converts the stored UTC ISO to the viewer's local time, so
    // no timezone travels from the extension and users need do nothing.
    recordFirstVisitIfMissing(entry.userId, entry.timestamp);

    // Invalidate cached reads for this user so the next dashboard/badge
    // request reflects the freshly-inserted data.
    cacheInvalidateUser(entry.userId);

    console.log(
      `[screen-time] ${entry.domain}${entry.path} — ${entry.durationSeconds}s` +
        (entry.recovered ? " (recovered)" : ""),
    );

    return res.status(201).json({
      status: "ok",
      id: entry._id,
      badgeMaxHours: BADGE_MAX_HOURS,
      flushIntervalSeconds: FLUSH_INTERVAL_SECONDS,
    });
  } catch (err) {
    console.error("[screen-time] Error processing request:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

/**
 * POST /api/app-time
 * Accepts application usage payloads sent by the desktop app tracker.
 * Body: { app_name, durationSeconds, timestamp, seq_id, recovered? }
 */
app.post("/api/app-time", requireAuth, async (req, res) => {
  try {
    let payload = req.body;

    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch (parseErr) {
        return res.status(400).json({
          status: "error",
          message: "Invalid JSON in request body",
        });
      }
    }

    const userId = req.authenticatedUser;

    if (!payload || !payload.app_name || !payload.durationSeconds) {
      return res.status(400).json({
        status: "error",
        message: "Missing required fields: app_name, durationSeconds",
        received: payload,
      });
    }

    if (
      typeof payload.durationSeconds !== "number" ||
      payload.durationSeconds < 0
    ) {
      return res.status(400).json({
        status: "error",
        message: "durationSeconds must be a non-negative number",
      });
    }

    if (payload.durationSeconds > 3600) {
      return res.status(400).json({
        status: "error",
        message: "durationSeconds exceeds maximum allowed (3600)",
      });
    }

    const appName = normalizeAppName(payload.app_name);
    if (!appName) {
      return res.status(400).json({
        status: "error",
        message: "app_name must be a non-empty string",
      });
    }

    const entry = {
      userId: userId,
      app_name: appName,
      durationSeconds: payload.durationSeconds,
      timestamp: payload.timestamp || new Date().toISOString(),
      seq_id: payload.seq_id != null ? String(payload.seq_id) : null,
      recovered: payload.recovered === true,
    };

    await insertAppTimeLog(entry);

    recordFirstVisitIfMissing(entry.userId, entry.timestamp);
    cacheInvalidateUser(entry.userId);

    console.log(
      `[app-time] ${entry.app_name} — ${entry.durationSeconds}s` +
        (entry.recovered ? " (recovered)" : ""),
    );

    return res.status(201).json({
      status: "ok",
      id: entry._id,
      badgeMaxHours: BADGE_MAX_HOURS,
      flushIntervalSeconds: FLUSH_INTERVAL_SECONDS,
    });
  } catch (err) {
    console.error("[app-time] Error processing request:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

// ─── Site Visits Route (Most Visited Sites) ───────────────────────────
//
// POST /api/site-visits
// Records ONE engaged visit for the authenticated user. The client sends a
// visit_id and nothing else of consequence: the user comes exclusively from
// requireAuth (req.authenticatedUser), the domain is normalized here, and the
// timestamp is generated by the server. Storing is duplicate-safe, so a
// retried request for the same (user, visit_id) is a no-op rather than a
// second row.
//
// Deliberately NOT implemented here: aggregation, rankings, read routes,
// dashboard presentation. This endpoint only accepts and stores a visit.

app.post("/api/site-visits", requireAuth, async (req, res) => {
  try {
    let payload = req.body;
    if (typeof payload === "string") {
      try {
        payload = JSON.parse(payload);
      } catch (parseErr) {
        return res.status(400).json({
          status: "error",
          message: "Invalid JSON in request body",
        });
      }
    }

    // Identity comes exclusively from requireAuth. A client-supplied
    // `user` / `user_id` / `email` is ignored by construction — no such field
    // is read anywhere below.
    const userId = req.authenticatedUser;

    if (!payload || typeof payload.domain !== "string" || !payload.domain.trim()) {
      return res.status(400).json({
        status: "error",
        message: "Missing required field: domain",
      });
    }

    const visitId = normalizeVisitId(payload.visit_id);
    if (!visitId) {
      return res.status(400).json({
        status: "error",
        message: "Missing or invalid field: visit_id",
      });
    }

    // A bare hostname only. Scheme, www., port, path, query and hash are all
    // stripped by normalizeDomain(); a value that is not a hostname at all is
    // rejected outright. No path, query, title or page data is accepted.
    const domain = normalizeDomain(payload.domain);
    if (!domain) {
      return res.status(400).json({
        status: "error",
        message: "Invalid domain. Use a bare hostname like gemini.google.com",
      });
    }

    // Same exclusion the screen-time collector applies.
    if (domain === "localhost" || domain === "127.0.0.1") {
      return res.status(200).json({ status: "ignored", reason: "localhost" });
    }

    // Server-generated timestamp — a client clock is never trusted.
    const visitedAt = new Date().toISOString();

    const result = await insertSiteVisit({ userId, domain, visitId, visitedAt });

    if (!result.inserted) {
      // Same visit_id already recorded for this user: report it, store nothing.
      console.log(`[site-visits] Duplicate visit ignored for ${domain}`);
      return res.status(200).json({ status: "duplicate" });
    }

    console.log(`[site-visits] ${domain} — visit recorded`);
    return res.status(201).json({ status: "ok", id: result.id });
  } catch (err) {
    console.error("[site-visits] Error processing request:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

/**
 * GET /api/site-visits
 * Returns visit counts grouped by domain for the authenticated user.
 * Ordered by visit count descending (most visited first).
 * Query param: ?range=today|week|month|all (default: all)
 */
app.get("/api/site-visits", requireAuth, async (req, res) => {
  try {
    const userId = req.authenticatedUser;
    const range = req.query.range;

    const validRanges = ["today", "week", "month", "all"];
    if (range && !validRanges.includes(range)) {
      return res.status(400).json({
        status: "error",
        message: `Invalid range. Use one of: ${validRanges.join(", ")}`,
      });
    }

    const counts = await getSiteVisitCountsForUser(userId, range);
    return res.json({ domains: counts });
  } catch (err) {
    console.error("[site-visits] Error fetching visit counts:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

/**
 * GET /api/dashboard
 * Returns aggregated screen-time data grouped by domain for a given date.
 */
app.get("/api/dashboard", requireAuth, async (req, res) => {
  try {
    const requestedDate = req.query.date || null;

    if (requestedDate && !/^\d{4}-\d{2}-\d{2}$/.test(requestedDate)) {
      return res
        .status(400)
        .json({
          status: "error",
          message: "Invalid date format. Use YYYY-MM-DD.",
        });
    }

    const userId = req.authenticatedUser;
    const domains = await getAggregatedByDomain(requestedDate, userId);
    const availableDates = await getAvailableDates(userId);

    const totalMinutes = domains.reduce((sum, d) => sum + d.totalMinutes, 0);
    const totalDomains = domains.length;
    const topDomain = domains.length > 0 ? domains[0].domain : null;

    const effectiveDate =
      requestedDate || new Date().toISOString().slice(0, 10);

    const firstVisitIso = await getFirstVisit(userId, effectiveDate);
    const topDomainFirstVisitIso = topDomain
      ? await getFirstVisitForDomain(userId, effectiveDate, topDomain)
      : null;
    const firstVisitDetails = await getFirstVisitDetails(userId, effectiveDate);

    return res.json({
      date: effectiveDate,
      totalDomains,
      totalMinutes: Math.round(totalMinutes * 100) / 100,
      topDomain,
      domains,
      availableDates,
      firstVisit: firstVisitIso || null,
      firstVisitDomain: firstVisitDetails ? firstVisitDetails.domain : null,
      topDomainFirstVisit: topDomainFirstVisitIso || null,
      allowSeed: !driver.isPostgres,
    });
  } catch (err) {
    console.error("[dashboard] Error aggregating data:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

/**
 * GET /api/summary
 * Returns aggregated screen-time data grouped by domain for a week or month period.
 */
app.get("/api/summary", requireAuth, async (req, res) => {
  try {
    const period = req.query.period || "week";
    const referenceDate =
      req.query.date || new Date().toISOString().slice(0, 10);

    if (!["week", "month", "7days", "30days", "custom"].includes(period)) {
      return res
        .status(400)
        .json({
          status: "error",
          message:
            "Invalid period. Use 'week', 'month', '7days', '30days', or 'custom'.",
        });
    }

    let start, end;
    if (period === "custom") {
      start = req.query.startDate;
      end = req.query.endDate;
      if (!start || !end) {
        return res
          .status(400)
          .json({
            status: "error",
            message: "startDate and endDate are required for custom period",
          });
      }
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(start) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(end)
      ) {
        return res
          .status(400)
          .json({
            status: "error",
            message: "Invalid date format. Use YYYY-MM-DD.",
          });
      }
    } else {
      if (referenceDate && !/^\d{4}-\d{2}-\d{2}$/.test(referenceDate)) {
        return res
          .status(400)
          .json({
            status: "error",
            message: "Invalid date format. Use YYYY-MM-DD.",
          });
      }
      const range = getPeriodRange(referenceDate, period);
      start = range.start;
      end = range.end;
    }
    const userId = req.authenticatedUser;

    const domains = await getAggregatedByDomainForPeriod(start, end, userId);
    const dailyBreakdown = await getDailyBreakdownForPeriod(start, end, userId);
    const availableDates = await getAvailableDates(userId);

    const totalMinutes = domains.reduce((sum, d) => sum + d.totalMinutes, 0);
    const totalDomains = domains.length;
    const topDomain = domains.length > 0 ? domains[0].domain : null;
    const topDomainFirstVisitIso = topDomain
      ? await getFirstVisitForDomainInRange(userId, start, end, topDomain)
      : null;
    const firstVisitDetails = await getFirstVisitDetails(userId, end);

    return res.json({
      period,
      startDate: start,
      endDate: end,
      totalDomains,
      totalMinutes: Math.round(totalMinutes * 100) / 100,
      topDomain,
      domains,
      dailyBreakdown,
      availableDates,
      firstVisit: await getFirstVisit(userId, end) || null,
      firstVisitDomain: firstVisitDetails ? firstVisitDetails.domain : null,
      topDomainFirstVisit: topDomainFirstVisitIso || null,
      allowSeed: !driver.isPostgres,
    });
  } catch (err) {
    console.error("[summary] Error aggregating data:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

/**
 * GET /api/app-summary
 * Returns aggregated application usage grouped by app_name for a date range.
 * Query params: period, startDate, endDate, date
 */
app.get("/api/app-summary", requireAuth, async (req, res) => {
  try {
    const period = req.query.period || "week";
    const referenceDate =
      req.query.date || new Date().toISOString().slice(0, 10);

    if (!["day", "week", "month", "7days", "30days", "custom"].includes(period)) {
      return res
        .status(400)
        .json({
          status: "error",
          message:
            "Invalid period. Use 'day', 'week', 'month', '7days', '30days', or 'custom'.",
        });
    }

    let start, end;
    if (period === "custom") {
      start = req.query.startDate;
      end = req.query.endDate;
      if (!start || !end) {
        return res
          .status(400)
          .json({
            status: "error",
            message: "startDate and endDate are required for custom period",
          });
      }
      if (
        !/^\d{4}-\d{2}-\d{2}$/.test(start) ||
        !/^\d{4}-\d{2}-\d{2}$/.test(end)
      ) {
        return res
          .status(400)
          .json({
            status: "error",
            message: "Invalid date format. Use YYYY-MM-DD.",
          });
      }
    } else {
      if (referenceDate && !/^\d{4}-\d{2}-\d{2}$/.test(referenceDate)) {
        return res
          .status(400)
          .json({
            status: "error",
            message: "Invalid date format. Use YYYY-MM-DD.",
          });
      }
      const range = getPeriodRange(referenceDate, period);
      start = range.start;
      end = range.end;
    }

    const userId = req.authenticatedUser;

    const apps = await getAggregatedByAppForPeriod(start, end, userId);

    const totalMinutes = apps.reduce((sum, a) => sum + a.totalMinutes, 0);
    const totalApps = apps.length;
    const topApp = apps.length > 0 ? apps[0].app_name : null;

    return res.json({
      period,
      startDate: start,
      endDate: end,
      totalApps,
      totalMinutes: Math.round(totalMinutes * 100) / 100,
      topApp,
      apps,
    });
  } catch (err) {
    console.error("[app-summary] Error aggregating data:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

// ─── Goals Routes ───────────────────────────────────────────────────────────

app.get("/api/goals", requireAuth, async (req, res) => {
  try {
    const userId = req.authenticatedUser;
    const goals = await getGoals(userId);
    return res.json({ goals });
  } catch (err) {
    console.error("[goals] Error fetching goals:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

app.post("/api/goals", requireAuth, async (req, res) => {
  try {
    // The goal is always created for the authenticated principal. No client-supplied
    // identity field is read or required.
    const { domain, max_minutes } = req.body;
    const userId = req.authenticatedUser;

    if (!domain || !max_minutes) {
      return res
        .status(400)
        .json({
          status: "error",
          message: "Missing required fields: domain, max_minutes",
        });
    }

    if (typeof max_minutes !== "number" || max_minutes <= 0) {
      return res
        .status(400)
        .json({
          status: "error",
          message: "max_minutes must be a positive number",
        });
    }

    const cleanedDomain = normalizeDomain(domain);
    if (!cleanedDomain) {
      return res
        .status(400)
        .json({
          status: "error",
          message: "Invalid domain. Use a bare hostname like gemini.google.com",
        });
    }

    const result = await createGoal(cleanedDomain, max_minutes, userId);
    return res.status(201).json({ status: "ok", id: result.id });
  } catch (err) {
    console.error("[goals] Error creating goal:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

app.put("/api/goals/:id", requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid goal ID" });
    }

    const userId = req.authenticatedUser;
    const result = await updateGoal(id, req.body, userId);
    if (result.invalidDomain) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid domain. Use a bare hostname like gemini.google.com" });
    }
    if (!result.updated) {
      return res
        .status(404)
        .json({ status: "error", message: "Goal not found" });
    }

    return res.json({ status: "ok" });
  } catch (err) {
    console.error("[goals] Error updating goal:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

app.delete("/api/goals/:id", requireAuth, async (req, res) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (isNaN(id)) {
      return res
        .status(400)
        .json({ status: "error", message: "Invalid goal ID" });
    }

    const userId = req.authenticatedUser;
    const result = await deleteGoal(id, userId);
    if (!result.deleted) {
      return res
        .status(404)
        .json({ status: "error", message: "Goal not found" });
    }

    return res.json({ status: "ok" });
  } catch (err) {
    console.error("[goals] Error deleting goal:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

app.get("/api/goals/status", requireAuth, async (req, res) => {
  try {
    const userId = req.authenticatedUser;
    const statuses = await getGoalStatus(userId);
    return res.json({ goals: statuses });
  } catch (err) {
    console.error("[goals] Error getting goal status:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

// ─── Donation (Intouch) Routes ────────────────────────────────────────
//
// These routes integrate with IntouchPay (Rwanda mobile money) to accept
// donations via MTN MoMo and Airtel Money.
//
// To enable live payments, set these environment variables:
//   INTOUCH_USERNAME          — Your IntouchPay API username
//   INTOUCH_ACCOUNT_NO         — Your IntouchPay account number
//   INTOUCH_PARTNER_PASSWORD   — Your IntouchPay partner password
//   INTOUCH_API_URL            — Intouch API base URL (default: https://api.intouchpay.co.rw)
//   DONATION_CALLBACK_URL      — Public URL for Intouch to send callbacks
//
// When credentials are NOT set, the donation runs in "demo mode" — the UI
// shows a confirmation without actually charging anyone.

const registerDonationRoutes = require("./donation");

registerDonationRoutes(app);

// ─── Simple In-Memory Cache ───────────────────────────────────────────────
// TTL-based cache for frequently-accessed read queries. Invalidated on
// data writes (POST /api/screen-time) per-user to keep reads fresh while
// avoiding redundant DB hits within the same second.

const _cache = new Map(); // key → { value, expiresAt }
const CACHE_TTL_MS = 3_000; // 3 seconds — short enough to feel fresh,
// long enough to collapse burst reads (e.g.
// badge + goal-check + sync within the same
// second).

function cacheGet(key) {
  const entry = _cache.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= Date.now()) {
    _cache.delete(key);
    return undefined;
  }
  return entry.value;
}

function cacheSet(key, value) {
  _cache.set(key, { value, expiresAt: Date.now() + CACHE_TTL_MS });
}

/** Invalidate all cached entries for a given user. */
function cacheInvalidateUser(userId) {
  const prefix = userId || '';
  for (const key of _cache.keys()) {
    if (key.startsWith(prefix + ':')) _cache.delete(key);
  }
}

/**
 * GET /api/today
 * Lightweight endpoint for toolbar badge updates. Returns only the total
 * minutes for today — no per-domain breakdown, no available-dates list.
 * Called every minute by the extension's badge alarm.
 */
app.get("/api/today", requireAuth, async (req, res) => {
  try {
    const userId = req.authenticatedUser;
    const today = new Date().toISOString().slice(0, 10);
    const cacheKey = `${userId}:today:${today}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json(cached);

    const row = await driver.get(
      `SELECT ROUND(CAST(SUM("durationSeconds") / 60.0 AS NUMERIC), 6) AS "totalMinutes"
       FROM screen_time
       WHERE date("timestamp") = ? AND user_id = ?`,
      [today, userId],
    );
    const totalMinutes = (row && Number(row.totalMinutes)) || 0;
    const result = { date: today, totalMinutes: Math.round(totalMinutes * 100) / 100 };
    cacheSet(cacheKey, result);
    return res.json(result);
  } catch (err) {
    console.error('[today] Error:', err);
    return res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

/**
 * GET /api/domain-breakdown
 * Server-side aggregation for a single domain's daily breakdown.
 * Avoids loading ALL logs just to show one domain in the modal.
 */
app.get("/api/domain-breakdown", requireAuth, async (req, res) => {
  try {
    const userId = req.authenticatedUser;
    const domain = req.query.domain || '';
    if (!domain) {
      return res.status(400).json({ status: 'error', message: 'Missing domain parameter' });
    }
    const cacheKey = `${userId}:breakdown:${domain}`;
    const cached = cacheGet(cacheKey);
    if (cached) return res.json(cached);

    const rows = await driver.all(
      `SELECT date("timestamp") AS d,
              ROUND(CAST(SUM("durationSeconds") / 60.0 AS NUMERIC), 6) AS "totalMinutes",
              COUNT(*) AS visits
       FROM screen_time
       WHERE domain = ? AND user_id = ?
       GROUP BY date("timestamp")
       ORDER BY d DESC`,
      [domain, userId],
    );

    const totalSeconds = rows.reduce((s, r) => s + (Number(r.totalMinutes) || 0) * 60, 0);
    const totalVisits = rows.reduce((s, r) => s + (Number(r.visits) || 0), 0);

    const result = {
      domain,
      totalMinutes: Math.round((totalSeconds / 60) * 100) / 100,
      totalVisits,
      breakdown: rows.map((r) => ({
        date: r.d,
        totalMinutes: Number(r.totalMinutes) || 0,
        visits: Number(r.visits) || 0,
      })),
    };
    cacheSet(cacheKey, result);
    return res.json(result);
  } catch (err) {
    console.error('[domain-breakdown] Error:', err);
    return res.status(500).json({ status: 'error', message: 'Internal server error' });
  }
});

app.get("/api/logs", requireAuth, async (req, res) => {
  try {
    const userId = req.authenticatedUser;
    const logs = await getAllScreenTimeLogs(userId);
    return res.json({ total: logs.length, logs });
  } catch (err) {
    console.error("[logs] Error fetching logs:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

/**
 * GET /api/trends
 * Compares screen-time between the current period and the previous period
 * of the same length, returning per-domain percentage changes.
 *
 * Query params:
 *   period — '7days', '30days', 'week', 'month' (default: '7days')
 *   date   — reference date (default: today)
 *   user   — user token
 */
app.get("/api/trends", requireAuth, async (req, res) => {
  try {
    const period = req.query.period || "7days";
    const referenceDate =
      req.query.date || new Date().toISOString().slice(0, 10);

    if (!["week", "month", "7days", "30days"].includes(period)) {
      return res
        .status(400)
        .json({
          status: "error",
          message: "Invalid period. Use 'week', 'month', '7days', or '30days'.",
        });
    }
    if (referenceDate && !/^\d{4}-\d{2}-\d{2}$/.test(referenceDate)) {
      return res
        .status(400)
        .json({
          status: "error",
          message: "Invalid date format. Use YYYY-MM-DD.",
        });
    }

    const userId = req.authenticatedUser;

    // Get current period range
    const currentRange = getPeriodRange(referenceDate, period);

    // Calculate previous period (same length, going back)
    const prevEnd = new Date(currentRange.start + "T00:00:00Z");
    prevEnd.setUTCDate(prevEnd.getUTCDate() - 1);
    const prevEndStr = prevEnd.toISOString().slice(0, 10);

    const periodLengths = { "7days": 7, "30days": 30, week: 7, month: 30 };
    const length = periodLengths[period] || 7;
    const prevStart = new Date(prevEnd);
    prevStart.setUTCDate(prevStart.getUTCDate() - length + 1);
    const prevStartStr = prevStart.toISOString().slice(0, 10);

    // Fetch both periods in parallel
    const [currentDomains, previousDomains] = await Promise.all([
      getAggregatedByDomainForPeriod(
        currentRange.start,
        currentRange.end,
        userId,
      ),
      getAggregatedByDomainForPeriod(prevStartStr, prevEndStr, userId),
    ]);

    // ─── RANK-BASED TREND CALCULATION ────────────────────────────────────
    //
    // BUG FIX: Previous implementation calculated trends as minute-based
    // percentage change (e.g., "▲ 919%"). This produced absurd percentages
    // when a domain had a tiny previous baseline but grew modestly.
    //
    // FIX: Compare domain POSITIONS (ranks) between the two periods:
    //   - Build ranked leaderboards for each period by totalMinutes DESC
    //   - rankChange = PreviousRank - CurrentRank
    //     (positive = moved up in rank, negative = moved down)
    //   - New domains (no previous data) get status: 'new' instead of a fake %
    // ───────────────────────────────────────────────────────────────────────

    // 1. Build ranked leaderboards (1-based index, sorted by time DESC)
    function buildRankedList(domains) {
      // Shallow copy before sort to avoid mutating the original array
      return [...domains]
        .sort((a, b) => b.totalMinutes - a.totalMinutes)
        .map((d, i) => ({
          domain: d.domain,
          totalMinutes: d.totalMinutes,
          rank: i + 1,
        }));
    }

    const currentRanked = buildRankedList(currentDomains);
    const previousRanked = buildRankedList(previousDomains);

    // 2. Build fast lookup maps: domain -> { totalMinutes, rank }
    const currentMap = {};
    for (const entry of currentRanked) {
      currentMap[entry.domain] = entry;
    }
    const previousMap = {};
    for (const entry of previousRanked) {
      previousMap[entry.domain] = entry;
    }

    let prevTotal = previousDomains.reduce((s, d) => s + d.totalMinutes, 0);
    const currTotal = currentDomains.reduce((s, d) => s + d.totalMinutes, 0);

    // 3. Calculate rank-based trend for every domain that exists in
    //    EITHER period (we track from current perspective, but also
    //    include domains that dropped off entirely)
    const trends = [];
    const allDomains = new Set([
      ...currentDomains.map((d) => d.domain),
      ...previousDomains.map((d) => d.domain),
    ]);

    for (const domain of allDomains) {
      const curr = currentMap[domain];
      const prev = previousMap[domain];

      const currMinutes = curr ? curr.totalMinutes : 0;
      const prevMinutes = prev ? prev.totalMinutes : 0;
      const currentRank = curr ? curr.rank : null;
      const previousRank = prev ? prev.rank : null;

      let rankChange = null;
      let status = "same";

      if (curr && !prev) {
        // NEWLY tracked domain — no previous data to compare
        status = "new";
        rankChange = null;
      } else if (!curr && prev) {
        // Domain dropped off entirely — still show it (currentRank = null)
        status = "dropped";
        rankChange = null;
      } else if (previousRank !== null && currentRank !== null) {
        // Domain exists in both periods — compare rank positions
        rankChange = previousRank - currentRank;
        if (rankChange > 0) status = "up";
        else if (rankChange < 0) status = "down";
        else status = "same";
      }

      trends.push({
        domain,
        currentMinutes: Math.round(currMinutes * 100) / 100,
        previousMinutes: Math.round(prevMinutes * 100) / 100,
        currentRank,
        previousRank,
        rankChange,
        status,
      });
    }

    // Sort so that current-period domains (with data) come first, ordered
    // by currentMinutes descending; dropped domains go to the bottom
    trends.sort((a, b) => {
      // Domains with current data come first
      if (a.currentRank !== null && b.currentRank === null) return -1;
      if (a.currentRank === null && b.currentRank !== null) return 1;
      // Both have current data — sort by current rank
      if (a.currentRank !== null && b.currentRank !== null) {
        return a.currentRank - b.currentRank;
      }
      // Both dropped — sort by previous rank
      return (a.previousRank || 999) - (b.previousRank || 999);
    });

    // 4. Overall total change (kept as minute-percentage for the summary badge)
    const totalChange = currTotal - prevTotal;
    const totalChangePercent =
      prevTotal > 0
        ? Math.round((totalChange / prevTotal) * 100)
        : currTotal > 0
          ? 100
          : 0;

    return res.json({
      period,
      currentPeriod: { start: currentRange.start, end: currentRange.end },
      previousPeriod: { start: prevStartStr, end: prevEndStr },
      totalCurrent: Math.round(currTotal * 100) / 100,
      totalPrevious: Math.round(prevTotal * 100) / 100,
      totalChange: Math.round(totalChange * 100) / 100,
      totalChangePercent,
      totalDirection:
        totalChange > 0 ? "up" : totalChange < 0 ? "down" : "flat",
      trends,
    });
  } catch (err) {
    console.error("[trends] Error:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

// ─── Seed Data Route ─────────────────────────────────────────────────────────
// ONLY available when using SQLite (local dev). Never available on PostgreSQL (production).

const SEED_DOMAINS = [
  { domain: "youtube.com", duration: 2700, path: "/watch" },
  { domain: "github.com", duration: 1800, path: "/" },
  { domain: "stackoverflow.com", duration: 1200, path: "/questions" },
  { domain: "reddit.com", duration: 1500, path: "/r/programming" },
  { domain: "google.com", duration: 900, path: "/search" },
  { domain: "gmail.com", duration: 600, path: "/inbox" },
  { domain: "twitter.com", duration: 900, path: "/home" },
  { domain: "medium.com", duration: 480, path: "/" },
  { domain: "news.ycombinator.com", duration: 300, path: "/" },
  { domain: "docs.google.com", duration: 720, path: "/document" },
];

const SEED_GOALS = [
  { domain: "youtube.com", max_minutes: 60 },
  { domain: "reddit.com", max_minutes: 20 },
  { domain: "twitter.com", max_minutes: 10 },
  { domain: "github.com", max_minutes: 45 },
];

const SEED_APPS = [
  { app_name: "Visual Studio Code", duration: 14400 },
  { app_name: "Google Chrome", duration: 10800 },
  { app_name: "Slack", duration: 7200 },
  { app_name: "Spotify", duration: 5400 },
  { app_name: "Microsoft Teams", duration: 3600 },
  { app_name: "Postman", duration: 1800 },
  { app_name: "Discord", duration: 2700 },
];

/**
 * POST /api/seed
 * Generates sample screen-time data and goals for local development testing.
 * Only works with SQLite (local). Returns 403 on PostgreSQL (production).
 */
app.post("/api/seed", requireAuth, async (req, res) => {
  try {
    if (driver.isPostgres) {
      return res.status(403).json({
        status: "error",
        message:
          "Seed data is only available in local development (SQLite) mode.",
      });
    }

    // Seeds only the caller's own data — the authenticated principal, never a
    // client-supplied id.
    const userId = req.authenticatedUser;
    const today = new Date().toISOString().slice(0, 10);
    const now = new Date();

    // Clear existing data for this user
    await driver.run(`DELETE FROM screen_time WHERE user_id = ?`, [userId]);
    await driver.run(`DELETE FROM daily_goals WHERE user_id = ?`, [userId]);

    let screenTimeCount = 0;

    // Generate data for the past 6 days + today (7 days total)
    for (let dayOffset = 6; dayOffset >= 0; dayOffset--) {
      const date = new Date(now);
      date.setDate(date.getDate() - dayOffset);
      const dateStr = date.toISOString().slice(0, 10);

      // Vary the amount per day for realistic patterns
      const dayFactor = 0.5 + Math.random() * 1.0;

      for (const site of SEED_DOMAINS) {
        // Some days randomly skip some sites
        if (Math.random() < 0.2) continue;

        const randomVariation = 0.7 + Math.random() * 0.6;
        const seconds = Math.round(site.duration * dayFactor * randomVariation);

        if (seconds < 10) continue;

        // Spread visits throughout the day
        const hour = Math.floor(Math.random() * 14) + 8; // 8am to 10pm
        const minute = Math.floor(Math.random() * 60);
        date.setHours(hour, minute, 0, 0);
        const timestamp = date.toISOString();

        await driver.run(
          `INSERT INTO screen_time (user_id, domain, path, "durationSeconds", "timestamp", recovered)
           VALUES (?, ?, ?, ?, ?, ?)`,
          [
            userId,
            site.domain,
            site.path,
            seconds,
            timestamp,
            driver.isPostgres ? false : 0,
          ],
        );
        screenTimeCount++;
      }
    }

    // Generate sample application usage data
    let appTimeCount = 0;
    for (let dayOffset = 6; dayOffset >= 0; dayOffset--) {
      const date = new Date(now);
      date.setDate(date.getDate() - dayOffset);

      const dayFactor = 0.5 + Math.random() * 1.0;

      for (const app of SEED_APPS) {
        if (Math.random() < 0.2) continue;

        const randomVariation = 0.7 + Math.random() * 0.6;
        const seconds = Math.round(app.duration * dayFactor * randomVariation);

        if (seconds < 10) continue;

        const hour = Math.floor(Math.random() * 14) + 8; // 8am to 10pm
        const minute = Math.floor(Math.random() * 60);
        date.setHours(hour, minute, 0, 0);
        const timestamp = date.toISOString();

        await driver.run(
          `INSERT INTO screen_time (user_id, domain, path, "durationSeconds", "timestamp", type, app_name, recovered)
           VALUES (?, '', '', ?, ?, 'application', ?, ?)`,
          [
            userId,
            seconds,
            timestamp,
            app.app_name,
            driver.isPostgres ? false : 0,
          ],
        );
        appTimeCount++;
      }
    }

    // Create sample goals for this user
    let goalCount = 0;
    for (const goal of SEED_GOALS) {
      await driver.run(
        `INSERT INTO daily_goals (user_id, domain, max_minutes) VALUES (?, ?, ?)`,
        [userId, goal.domain, goal.max_minutes],
      );
      goalCount++;
    }

    console.log(
      `[seed] Created ${screenTimeCount} screen-time records, ${appTimeCount} app-time records and ${goalCount} goals for user "${userId}"`,
    );

    return res.status(201).json({
      status: "ok",
      message: `Generated sample data for the past 7 days.`,
      stats: {
        screenTimeRecords: screenTimeCount,
        appTimeRecords: appTimeCount,
        goals: goalCount,
        userId: userId,
        daysGenerated: 7,
      },
    });
  } catch (err) {
    console.error("[seed] Error generating seed data:", err);
    return res
      .status(500)
      .json({ status: "error", message: "Internal server error" });
  }
});

// ─── Startup ────────────────────────────────────────────────────────────────

/**
 * Initialize the database driver and start listening.
 *
 * Returns the http.Server so tests can read the bound port (PORT=0 picks an
 * ephemeral one). Auto-start is guarded by `require.main === module` so that
 * `require("./server")` from a test can drive the app without binding a port
 * or opening the database.
 */
async function start() {
  if (USE_PG) {
    console.log("[db] DATABASE_URL detected — using PostgreSQL");
    driver = await createPostgresDriver(process.env.DATABASE_URL);
  } else {
    console.log("[db] No DATABASE_URL — using SQLite (sql.js)");
    driver = await createSqliteDriver();
  }

  await driver.init();
  console.log("[db] Database initialized successfully");

  const server = await new Promise((resolve) => {
    const s = app.listen(PORT, () => resolve(s));
  });

  server.on("error", (err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });

  console.log(`
╔══════════════════════════════════════════════════╗
║     Web Screen-Time Tracker — Server Running     ║
╠══════════════════════════════════════════════════╣
║  POST  /api/screen-time   ← Collector           ║
║  GET   /api/dashboard     ← Dashboard API        ║
║  GET   /api/logs          ← Raw logs (debug)     ║
║  POST  /api/seed          ← Seed data (local)    ║
║                                                  ║
║  Listening on http://localhost:${String(PORT).padEnd(5)}              ║
║  Database: ${USE_PG ? "PostgreSQL".padEnd(43) : "SQLite (sql.js)".padEnd(43)} ║
╚══════════════════════════════════════════════════╝
    `);

  return server;
}

if (require.main === module) {
  start().catch((err) => {
    console.error("Failed to start server:", err);
    process.exit(1);
  });
}

// ─── Graceful Shutdown ──────────────────────────────────────────────────────

process.on("SIGINT", async () => {
  console.log("\n[db] Shutting down...");
  if (driver) await driver.close();
  process.exit(0);
});

process.on("SIGTERM", async () => {
  console.log("\n[db] Shutting down...");
  if (driver) await driver.close();
  process.exit(0);
});

// Exported for tests: drive the app in-process without binding a fixed port.
// getSiteVisitsForUser is exported so the visit tests can assert on stored
// rows without adding an HTTP read route for visits (none exists by design).
// getSiteVisitCountsForUser is exported for the aggregation tests.
// insertSiteVisit is exported for tests to create visits with specific dates.
module.exports = {
  app,
  start,
  requireAuth,
  SESSION_COOKIE,
  getSiteVisitsForUser,
  getSiteVisitCountsForUser,
  insertSiteVisit,
};
