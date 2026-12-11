// Service worker code for /blox/, loaded by sw.js with importScripts (from jsDelivr). Roblox's web client talks to *.roblox.com and
// *.rbxcdn.com with ordinary fetch/XHR, from the page and from its pthread
// workers. Those hosts may be unreachable from here, so every cross-origin
// request is handed to a page in this scope, which sends it over Wisp
// (host.js) with the Roblox session attached, and the reply comes back here.
// Same-origin responses get the cross-origin isolation headers the engine's
// SharedArrayBuffer needs, so the page also works from a static host that
// cannot send them (GitHub Pages). Engine files the host does not have
// (engine/...) come from Roblox's CDN and are kept in the Cache API.

const SCOPE = new URL(self.registration.scope);
const PINNED_FLAGS = new URL("engine/PinnedFlags.json", SCOPE).href;
// WasmPlayer.js loads the engine's flags from here. The engine on disk is one
// pinned version, so it gets the flags fetched alongside it, not whatever
// Roblox's live flags are for a newer engine.
const FLAGS_URL = /^https:\/\/clientsettingscdn\.roblox\.com\/v2\/settings\/application\/WebClientApp(?:\/bucket\/[^?#]*)?(?:[?#]|$)/;
const NULL_BODY = new Set([101, 103, 204, 205, 304]);
const RELAY_TIMEOUT_MS = 120_000;
const ROBLOX_HOST = /(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i;
const ENGINE_PREFIX = new URL("engine/", SCOPE).href;
const CDN = "https://setup.rbxcdn.com/webclient";
const CLIENT_VERSION_URL = "https://clientsettings.roblox.com/v2/client-version/WebClientApp";
const CACHE_PREFIX = "blox-engine-";
const MIME_TYPES = {
  css: "text/css", js: "text/javascript", json: "application/json", mjs: "text/javascript",
  otf: "font/otf", png: "image/png", ttf: "font/ttf", wasm: "application/wasm",
};

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (!/^https?:/.test(request.url)) return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    // Only Roblox goes over Wisp (the only hosts a Wisp server for this
    // allows); anything else, such as jsDelivr, is fetched as usual.
    if (ROBLOX_HOST.test(url.hostname)) event.respondWith(crossOrigin(request, event.clientId));
    return;
  }
  if (!request.url.startsWith(SCOPE.href)) return;
  if (request.url.startsWith(ENGINE_PREFIX) && request.method === "GET") return event.respondWith(engineFile(request, event.clientId));
  // Revalidate the page and its files every time: GitHub Pages lets browsers
  // reuse them for 10 minutes, which would keep an old host.js after an update.
  const fresh = request.mode === "navigate"
    ? fetch(request.url, { cache: "no-cache", credentials: "same-origin", redirect: "manual" })
    : fetch(request, { cache: "no-cache" });
  event.respondWith(fresh.then(isolate));
});

// What a server would send for the engine's shared memory to work.
function isolate(response) {
  if (response.type === "opaqueredirect" || response.status === 0) return response;
  const headers = new Headers(response.headers);
  headers.set("cross-origin-opener-policy", "same-origin");
  headers.set("cross-origin-embedder-policy", "require-corp");
  headers.set("cross-origin-resource-policy", "same-origin");
  return new Response(NULL_BODY.has(response.status) ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// ---- Engine from Roblox's CDN -------------------------------------------------

// Set once the host answered 404 for an engine file (a static host with no
// engine/ folder), so later files skip that round trip.
let cdnOnly = false;
let live = null;

// Prepended to the engine's worker scripts: reports each WebTransport (game
// server) connection made from a worker to the page, which can't see them.
const WORKER_PROBE = `(() => {
  if (typeof WebTransport === "undefined" || self.__bloxProbe) return;
  self.__bloxProbe = true;
  const channel = new BroadcastChannel("blox-diag");
  const say = (entry) => { try { channel.postMessage(entry); } catch {} };
  const Native = WebTransport;
  self.WebTransport = class extends Native {
    constructor(url, options) {
      super(url, options);
      const host = new URL(url).host;
      say({ host, state: "connecting", from: "worker" });
      this.ready.then(() => say({ host, state: "connected", from: "worker" }), (e) => say({ host, state: "failed", error: String((e && e.message) || e), from: "worker" }));
      this.closed.then((i) => say({ host, state: "closed", error: (i && i.reason) || "", from: "worker" }), (e) => say({ host, state: "dropped", error: String((e && e.message) || e), from: "worker" }));
    }
  };
})();
`;

async function withWorkerProbe(request, response) {
  if (request.destination !== "worker" || !response.ok) return response;
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  return new Response(WORKER_PROBE + (await response.text()), { status: response.status, headers });
}

async function engineFile(request, clientId) {
  return withWorkerProbe(request, await engineFileRaw(request, clientId));
}

async function engineFileRaw(request, clientId) {
  if (!cdnOnly) {
    const local = await fetch(request).catch(() => null);
    if (local && local.status !== 404) return isolate(local);
    cdnOnly = true;
  }
  const relative = decodeURIComponent(request.url.slice(ENGINE_PREFIX.length).split(/[?#]/)[0]);
  // Pinned flags only exist beside an engine fetched to disk; without them the
  // live flags (which match the live engine) are used.
  if (relative === "PinnedFlags.json" || relative.split("/").some((part) => part === "..")) {
    return isolate(new Response("Not found", { status: 404 }));
  }
  try {
    const source = await liveSource(clientId);
    const cache = await caches.open(CACHE_PREFIX + source.upload);
    const url = `${source.base}/${encodeURI(relative)}`;
    let response = await cache.match(url);
    if (!response) {
      response = await robloxGet(url, clientId);
      if (!response.ok) return isolate(new Response("Not found", { status: 404 }));
      const ext = relative.split(".").pop().toLowerCase();
      response = new Response(await response.arrayBuffer(), {
        headers: { "content-type": MIME_TYPES[ext] || response.headers.get("content-type") || "application/octet-stream" },
      });
      await cache.put(url, response.clone());
    }
    return isolate(response);
  } catch (error) {
    return isolate(new Response(String(error?.message || error), { status: 502 }));
  }
}

// The current production upload. Rechecked every 10 minutes; caches of other
// uploads are dropped when it changes.
async function liveSource(clientId) {
  if (live && Date.now() - live.at < 10 * 60_000) return live;
  const res = await robloxGet(CLIENT_VERSION_URL, clientId);
  const upload = res.ok ? (await res.json()).clientVersionUpload : null;
  if (typeof upload !== "string" || !/^version-[0-9a-f]{16}$/.test(upload)) {
    if (live) return live;
    throw new Error("could not find Roblox's current web client version");
  }
  live = { upload, base: `${CDN}/${upload}-RobloxWebClient`, at: Date.now() };
  for (const name of await caches.keys()) {
    if (name.startsWith(CACHE_PREFIX) && name !== CACHE_PREFIX + upload) caches.delete(name);
  }
  return live;
}

// Straight from Roblox when it allows CORS, otherwise over Wisp via the page.
async function robloxGet(url, clientId) {
  const direct = await fetch(url, { mode: "cors", credentials: "omit" }).catch(() => null);
  if (direct?.ok) return direct;
  const result = await relay(clientId, { url, method: "GET", headers: [], body: null });
  return new Response(NULL_BODY.has(result.status) ? null : result.body, { status: result.status, headers: result.headers });
}

async function crossOrigin(request, clientId) {
  if (request.method === "GET" && FLAGS_URL.test(request.url)) {
    const pinned = await fetch(PINNED_FLAGS, { cache: "no-cache" }).catch(() => null);
    if (pinned?.ok) return reply(200, "", [["content-type", "application/json"]], await pinned.arrayBuffer());
  }
  try {
    const body = request.method === "GET" || request.method === "HEAD" ? null : await request.arrayBuffer();
    const result = await relay(clientId, {
      url: request.url,
      method: request.method,
      headers: [...request.headers],
      body,
    });
    return reply(result.status, result.statusText, result.headers, result.body);
  } catch (error) {
    return reply(502, "Bad Gateway", [["content-type", "application/json"]], JSON.stringify({ error: String(error?.message || error) }));
  }
}

function reply(status, statusText, headers, body) {
  const out = new Headers(headers);
  // The page is cross-origin isolated (COEP require-corp): without this, any
  // no-cors load (an <img>) of a relayed response would be blocked.
  out.set("cross-origin-resource-policy", "cross-origin");
  // The engine fetches with credentials and reads headers such as
  // x-csrf-token, so answer as Roblox would to its own site.
  out.set("access-control-allow-origin", self.location.origin);
  out.set("access-control-allow-credentials", "true");
  const names = [...new Set([...out.keys()])].join(", ");
  if (names) out.set("access-control-expose-headers", names);
  return new Response(NULL_BODY.has(status) ? null : body, { status, statusText, headers: out });
}

// A page of ours in this scope. Requests from the engine's workers carry the
// worker's client id, so fall back to any window.
async function relayPage(clientId) {
  const own = clientId ? await self.clients.get(clientId) : null;
  if (own?.type === "window") return own;
  const pages = await self.clients.matchAll({ type: "window" });
  const page = pages.find((client) => client.frameType === "top-level") ?? pages[0];
  if (!page) throw new Error("no page to relay through");
  return page;
}

async function relay(clientId, message) {
  const page = await relayPage(clientId);
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => {
      channel.port1.close();
      reject(new Error("relay timed out"));
    }, RELAY_TIMEOUT_MS);
    channel.port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      channel.port1.close();
      if (data.ok) resolve(data);
      else reject(new Error(data.error));
    };
    const transfer = message.body ? [channel.port2, message.body] : [channel.port2];
    page.postMessage({ type: "blox-fetch", ...message }, transfer);
  });
}
