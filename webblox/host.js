// Host page for Roblox's own browser client (binary type WebClientApp, pulled
// into vendor/webblox/engine by scripts/fetch-webblox.mjs).
//
// 1. Answers sw.js: every cross-origin request the engine makes arrives here
//    and goes out over Wisp through epoxy, which runs TLS in this page, so the
//    Wisp server never sees the session. Cookies live in a jar in localStorage.
// 2. Takes the Roblox session (.ROBLOSECURITY) from a Scramjet 2 browser on
//    this origin, if you signed in to roblox.com there, or asks for it.
// 3. Boots WasmPlayer.js the way Roblox's WasmLoader.js does, pointed at the
//    engine on this server.
//
// ?placeId=<id> joins that experience (&gameInstanceId=<job id> one server of
// it); without a place the page is a launcher. With a Scramjet 2 proxy,
// roblox.com's Play button opens this page (integrations/scramjet/plugin.ts).

// This script itself may come from jsDelivr (see index.html), so everything
// that must stay on this origin (sw.js, the engine, /wisp/) is resolved
// against the page, never against import.meta.url.
const ROOT = new URL("./", location.href);
// The epoxy Wisp client, from jsDelivr's npm mirror (CORS-enabled, so it loads
// under COEP require-corp). The server still serves a copy at ./epoxy.mjs.
const EPOXY_URL = "https://cdn.jsdelivr.net/npm/@mercuryworkshop/epoxy-transport@3.0.1/dist/index.mjs";
const ENGINE_BASE = new URL("engine", ROOT).href;
const WISP_KEY = "blox.wisp";
const JAR_KEY = "blox.cookies";
const MANUAL_KEY = "blox.manual";
// ?placeId=…&gameInstanceId=…: join that server of the place (roblox.com's
// Join on a server or a friend). The id is a job id, a UUID in practice.
const JOIN_SERVER = (() => {
  const params = new URLSearchParams(location.search);
  const placeId = params.get("placeId");
  const serverId = params.get("gameInstanceId");
  return placeId && serverId && /^[A-Za-z0-9-]{1,64}$/.test(serverId) ? { placeId, serverId } : null;
})();
const SESSION = ".ROBLOSECURITY";
const SESSION_PREFIX = "_|WARNING:-DO-NOT-SHARE-THIS.";
const SESSION_CHECK = "https://users.roblox.com/v1/users/authenticated";
const ROBLOX_HOST = /(^|\.)(roblox\.com|rbxcdn\.com|robloxlabs\.com)$/i;
// Dropped from what the engine sent: the browser's own values describe this
// page, not www.roblox.com, and epoxy sets length and host itself.
const DROP_REQUEST = new Set(["cookie", "content-length", "host", "origin", "referer", "connection"]);
// Dropped from what Roblox sent: epoxy already decoded the body, the cookies
// went into the jar, and the CORS and isolation headers are set by sw.js.
const DROP_RESPONSE = new Set([
  "content-encoding", "content-length", "transfer-encoding", "connection", "keep-alive", "set-cookie",
  "access-control-allow-origin", "access-control-allow-credentials", "access-control-allow-headers",
  "access-control-allow-methods", "access-control-expose-headers", "cross-origin-opener-policy",
  "cross-origin-embedder-policy", "cross-origin-resource-policy", "strict-transport-security",
]);

const status = document.getElementById("status");
const say = (text) => {
  status.textContent = text;
};

// ---- Wisp transport ---------------------------------------------------------

// Opened with ?wisp=<server> (the opener may be on another origin, so
// localStorage cannot carry it), the page remembers that server for the joins
// that follow. Otherwise /wisp/ on this host, which server.ts serves; on
// GitHub Pages, the default below.

function wispUrl() {
  const url = new URL(location.href);
  const given = url.searchParams.get("wisp");
  if (given !== null) {
    // ?wisp=wss://… remembers that server; ?wisp=reset (or anything else)
    // forgets the remembered one and goes back to the default.
    if (/^wss?:\/\//i.test(given)) localStorage.setItem(WISP_KEY, given);
    else localStorage.removeItem(WISP_KEY);
    url.searchParams.delete("wisp");
    history.replaceState(history.state, "", url);
  }
  const stored = localStorage.getItem(WISP_KEY);
  if (stored && /^wss?:\/\//i.test(stored)) return stored;
  // A static host (GitHub Pages) has no /wisp/ of its own: use the default
  // in index.html's <meta name="blox-wisp">, or ask if there is none.
  if (location.hostname.endsWith(".github.io")) {
    const meta = document.querySelector('meta[name="blox-wisp"]')?.content?.trim();
    return meta && /^wss?:\/\//i.test(meta) ? meta : null;
  }
  return `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/wisp/`;
}

const WISP = wispUrl();
// Epoxy waits forever on a Wisp server that never answers; give up instead.
const REQUEST_TIMEOUT_MS = 30_000;

const transport = !WISP ? new Promise(() => {}) : (async () => {
  const { default: EpoxyTransport } = await import(EPOXY_URL);
  const epoxy = new EpoxyTransport({ wisp: WISP });
  await epoxy.init();
  return epoxy;
})();

// ---- Cookie jar ---------------------------------------------------------------
// { name, value, domain, hostOnly, path, expires (ms, 0 = session) }

function readJar() {
  try {
    const jar = JSON.parse(localStorage.getItem(JAR_KEY) || "[]");
    return Array.isArray(jar) ? jar.filter((c) => !c.expires || c.expires > Date.now()) : [];
  } catch {
    return [];
  }
}

function writeJar(jar) {
  localStorage.setItem(JAR_KEY, JSON.stringify(jar));
}

function domainMatches(host, cookie) {
  return host === cookie.domain || (!cookie.hostOnly && host.endsWith(`.${cookie.domain}`));
}

function pathMatches(path, cookiePath) {
  return path === cookiePath || path.startsWith(cookiePath.endsWith("/") ? cookiePath : `${cookiePath}/`);
}

function cookieHeader(url) {
  return readJar()
    .filter((c) => domainMatches(url.hostname, c) && pathMatches(url.pathname, c.path))
    .map((c) => `${c.name}=${c.value}`)
    .join("; ");
}

function putCookie(jar, cookie) {
  const kept = jar.filter((c) => !(c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path));
  if (!cookie.expires || cookie.expires > Date.now()) kept.push(cookie);
  return kept;
}

function parseSetCookie(url, line) {
  const [pair, ...attributes] = line.split(";");
  const eq = pair.indexOf("=");
  if (eq <= 0) return null;
  const cookie = {
    name: pair.slice(0, eq).trim(),
    value: pair.slice(eq + 1).trim(),
    domain: url.hostname,
    hostOnly: true,
    path: "/",
    expires: 0,
  };
  let maxAge = null;
  for (const attribute of attributes) {
    const at = attribute.indexOf("=");
    const key = (at < 0 ? attribute : attribute.slice(0, at)).trim().toLowerCase();
    const value = at < 0 ? "" : attribute.slice(at + 1).trim();
    if (key === "domain" && value) {
      const domain = value.replace(/^\./, "").toLowerCase();
      // A host may only set cookies for itself or a parent domain.
      if (url.hostname !== domain && !url.hostname.endsWith(`.${domain}`)) return null;
      cookie.domain = domain;
      cookie.hostOnly = false;
    } else if (key === "path" && value.startsWith("/")) {
      cookie.path = value;
    } else if (key === "expires") {
      const time = Date.parse(value);
      if (Number.isFinite(time)) cookie.expires = time;
    } else if (key === "max-age" && /^-?\d+$/.test(value)) {
      maxAge = Number(value);
    }
  }
  // Max-Age wins over Expires; zero or less deletes the cookie.
  if (maxAge !== null) cookie.expires = maxAge <= 0 ? 1 : Date.now() + maxAge * 1000;
  return cookie;
}

// `manual`: pasted here rather than taken from the Scramjet browser.
function storeSession(value, manual) {
  let jar = readJar().filter((c) => c.name !== SESSION);
  jar = putCookie(jar, { name: SESSION, value, domain: "roblox.com", hostOnly: false, path: "/", expires: 0 });
  writeJar(jar);
  localStorage.setItem(MANUAL_KEY, manual ? "1" : "0");
}

function forgetSession() {
  writeJar(readJar().filter((c) => c.name !== SESSION));
}

const savedSession = () => readJar().find((c) => c.name === SESSION)?.value ?? null;

// ---- Requests -----------------------------------------------------------------

// Roblox's game servers are reached over WebTransport at *.qdmux.roblox.com.
// gamejoin only returns that name (gameFqdn) to the web client; with a native
// client's user agent it returns the UDMUX relay and a net stack token
// instead, from which the name is derived. Both rules are taken from a working
// deployment of this client, not from Roblox documentation.
function nativeUserAgent(value) {
  return value.replace(/Roblox\/Web\s+\w+\s+Desktop/, "Roblox/WinInet").replace(/\s*Browser\/\S+/, "");
}

function qdmuxFqdn(joinScript) {
  const udmux = joinScript.UdmuxEndpoints?.[0];
  const netStackToken = String(joinScript.NetStackTokenValue || "");
  if (!udmux || !netStackToken || !joinScript.MachineAddress || !joinScript.NetStackPort) return null;
  let token = netStackToken.toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(token)) {
    try {
      token = [...atob(netStackToken)].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
    } catch {
      return null;
    }
  }
  if (token.length !== 32) return null;
  const relay = String(udmux.Address).split(".").map(Number);
  const machine = String(joinScript.MachineAddress).split(".").map(Number);
  const octets = (list) => list.length === 4 && list.every((n) => Number.isInteger(n) && n >= 0 && n <= 255);
  if (!octets(relay) || !octets(machine)) return null;
  relay[3] += 1;
  if (relay[3] > 255) return null;
  const hex = (list) => list.map((n) => n.toString(16).padStart(2, "0")).join("");
  return `${token}-${hex(machine)}-${Number(joinScript.NetStackPort).toString(16)}.${hex(relay)}.qdmux.roblox.com`;
}

function withGameFqdn(body) {
  try {
    const json = JSON.parse(new TextDecoder().decode(body));
    if (!json?.joinScript || json.joinScript.gameFqdn) return body;
    const fqdn = qdmuxFqdn(json.joinScript);
    if (!fqdn) return body;
    json.joinScript.gameFqdn = fqdn;
    return new TextEncoder().encode(JSON.stringify(json)).buffer;
  } catch {
    return body;
  }
}

// roblox.com's Join on a server or a friend names one server (game instance).
// The engine always asks gamejoin for any server of the place; for that
// place's first join (not a teleport), ask for the named one instead.
function joinNamedServer(target, body) {
  if (!JOIN_SERVER || target.pathname !== "/v1/join-game" || !body) return body;
  try {
    const request = JSON.parse(new TextDecoder().decode(body));
    if (String(request.placeId) !== JOIN_SERVER.placeId || request.isTeleport) return body;
    target.pathname = "/v1/join-game-instance";
    return new TextEncoder().encode(JSON.stringify({ ...request, gameId: JOIN_SERVER.serverId })).buffer;
  } catch {
    return body;
  }
}

async function upstream({ url, method, headers, body }) {
  const target = new URL(url);
  const out = new Map();
  for (const [name, value] of headers) {
    const key = name.toLowerCase();
    if (!DROP_REQUEST.has(key) && !key.startsWith("sec-")) out.set(key, value);
  }
  const roblox = ROBLOX_HOST.test(target.hostname);
  const gameJoin = roblox && target.hostname === "gamejoin.roblox.com" && method === "POST";
  out.set("origin", roblox ? "https://www.roblox.com" : target.origin);
  out.set("referer", roblox ? "https://www.roblox.com/" : `${target.origin}/`);
  if (gameJoin) {
    out.set("rbx-user-agent", "Roblox/Darwin");
    body = joinNamedServer(target, body);
  } else if (roblox && out.has("rbx-user-agent")) {
    out.set("rbx-user-agent", nativeUserAgent(out.get("rbx-user-agent")));
  }
  const cookies = cookieHeader(target);
  if (cookies) out.set("cookie", cookies);

  const epoxy = await transport;
  let timer;
  const response = await Promise.race([
    epoxy.request(target, method, body && body.byteLength ? body : null, [...out], undefined),
    new Promise((_, reject) => {
      timer = setTimeout(
        () => reject(new Error(`no answer from ${target.hostname} through the Wisp server ${WISP} in ${REQUEST_TIMEOUT_MS / 1000}s. If that is not a working Wisp server, change it with the Wisp button in the corner.`)),
        REQUEST_TIMEOUT_MS,
      );
    }),
  ]).finally(() => clearTimeout(timer));
  let data = await new Response(response.body).arrayBuffer();

  let jar = null;
  const kept = [];
  for (const [name, value] of response.headers) {
    const key = name.toLowerCase();
    if (key === "set-cookie") {
      const cookie = parseSetCookie(target, value);
      if (cookie) jar = putCookie(jar ?? readJar(), cookie);
    } else if (key === "location") {
      kept.push([key, new URL(value, target).href]);
    } else if (!DROP_RESPONSE.has(key)) {
      kept.push([key, value]);
    }
  }
  if (jar) writeJar(jar);
  if (gameJoin && response.status === 200) data = withGameFqdn(data);
  return { status: response.status, statusText: response.statusText, headers: kept, body: data };
}

navigator.serviceWorker.addEventListener("message", async (event) => {
  const message = event.data;
  if (message?.type !== "blox-fetch") return;
  const [port] = event.ports;
  try {
    const result = await upstream(message);
    port.postMessage({ ok: true, ...result }, [result.body]);
  } catch (error) {
    console.error("[blox] relay failed:", message.method, message.url, error);
    port.postMessage({ ok: false, error: String(error?.message || error) });
  }
});
navigator.serviceWorker.startMessages();

// ---- Session ------------------------------------------------------------------

async function sessionAccepted() {
  const result = await upstream({ url: SESSION_CHECK, method: "GET", headers: [], body: null });
  return result.status === 200;
}

// A Scramjet 2 browser on this origin (its controller) keeps its cookie jar in
// IndexedDB, so signing in to roblox.com there leaves .ROBLOSECURITY where
// this page can read it. Never creates the database when it is missing.
function proxySession() {
  return new Promise((resolve) => {
    const open = indexedDB.open("__scramjet_controller");
    open.onupgradeneeded = () => open.transaction.abort();
    open.onerror = () => resolve(null);
    open.onsuccess = () => {
      const db = open.result;
      const finish = (value) => {
        db.close();
        resolve(value);
      };
      try {
        const get = db.transaction("state", "readonly").objectStore("state").get("cookies");
        get.onsuccess = () => finish(sessionFromDump(get.result?.cookies));
        get.onerror = () => finish(null);
      } catch {
        finish(null);
      }
    };
  });
}

// The controller stores CookieJar.dump(): JSON of { [key]: { name, value, domain, … } }.
function sessionFromDump(dump) {
  if (typeof dump !== "string") return null;
  let cookies;
  try {
    cookies = JSON.parse(dump);
  } catch {
    return null;
  }
  for (const cookie of Object.values(cookies ?? {})) {
    if (cookie?.name !== SESSION || typeof cookie.value !== "string" || !cookie.value) continue;
    if (/^\.?(?:[^.]+\.)*roblox\.com$/i.test(String(cookie.domain))) return cookie.value;
  }
  return null;
}

// Puts a candidate session in the jar and keeps it only if Roblox accepts it.
async function trySession(value, manual) {
  storeSession(value, manual);
  if (await sessionAccepted()) return true;
  forgetSession();
  return false;
}

// Joining needs a signed-in account (gamejoin answers 524 "Not authorized"
// otherwise), so this runs first, on the front page, before any game.
function askForSession(expired) {
  return new Promise((resolve) => {
    const shade = document.createElement("div");
    shade.className = "session";
    shade.innerHTML = `
      <form novalidate aria-labelledby="session-title">
        <h1 id="session-title"></h1>
        <p>Paste the value of your <code>.ROBLOSECURITY</code> cookie to play. It stays in this browser and is sent only to Roblox, encrypted end to end. Anyone with this cookie can use your account, so only paste it on a copy of this site you trust.</p>
        <input name="cookie" type="password" autocomplete="off" spellcheck="false" placeholder="_|WARNING:-DO-NOT-SHARE-THIS.…" aria-label=".ROBLOSECURITY cookie" aria-describedby="session-error">
        <p class="hint">Signed in to roblox.com in this site's proxy browser instead? Leave it empty and press Sign in.</p>
        <p class="error" id="session-error" role="alert"></p>
        <div class="actions">
          <button type="button" class="secondary">Back</button>
          <button type="submit">Sign in</button>
        </div>
      </form>`;
    const form = shade.querySelector("form");
    const input = form.querySelector("input");
    const error = form.querySelector(".error");
    const [back, submit] = form.querySelectorAll("button");
    form.querySelector("h1").textContent = expired ? "Your Roblox cookie expired" : "Enter your Roblox cookie";
    // On the front page there is nothing to go back to.
    if (!new URLSearchParams(location.search).get("placeId")) back.hidden = true;
    const fail = (text) => {
      error.textContent = text;
      input.setAttribute("aria-invalid", "true");
      input.focus();
    };
    input.addEventListener("input", () => {
      error.textContent = "";
      input.removeAttribute("aria-invalid");
    });
    back.addEventListener("click", () => location.assign(ROOT.href));
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const pasted = input.value.trim().replace(/^\.ROBLOSECURITY=/, "");
      if (pasted && !pasted.startsWith(SESSION_PREFIX)) return fail("That isn't a .ROBLOSECURITY value.");
      const value = pasted || (await proxySession());
      if (!value) return fail("No Roblox sign-in found in this site's proxy browser. Paste your .ROBLOSECURITY instead.");
      submit.disabled = true;
      let accepted = false;
      try {
        accepted = await trySession(value, Boolean(pasted));
      } catch (err) {
        forgetSession();
        submit.disabled = false;
        return fail(`Couldn't reach Roblox: ${err.message || err}`);
      }
      submit.disabled = false;
      if (!accepted) return fail(pasted ? "Roblox rejected that session." : "The sign-in in this site's proxy browser has expired. Sign in there again.");
      shade.remove();
      resolve();
    });
    document.body.append(shade);
    input.focus();
  });
}

// Signing in on roblox.com in the Scramjet browser is the usual way in, so that
// session wins (an account switched there follows here), unless one was
// pasted here on purpose. The other is the fallback.
async function ensureSession() {
  const saved = savedSession();
  const manual = localStorage.getItem(MANUAL_KEY) === "1";
  const proxied = await proxySession();
  const order = manual ? [saved, proxied] : [proxied, saved];
  for (const value of new Set(order.filter(Boolean))) {
    if (await trySession(value, value === saved && manual)) return;
  }
  return askForSession(saved !== null);
}

// ---- Launcher -----------------------------------------------------------------

async function robloxJson(url) {
  const result = await upstream({ url, method: "GET", headers: [["accept", "application/json"]], body: null });
  // Roblox limits requests per IP, and the IP it sees is the Wisp server's.
  if (result.status === 429) throw new Error(`Roblox is rate-limiting the Wisp server (${WISP}). Try again in a minute, or open this page with ?wisp=<another server>.`);
  if (result.status !== 200) throw new Error(`Roblox answered HTTP ${result.status}`);
  return JSON.parse(new TextDecoder().decode(result.body));
}

async function searchGames(query) {
  const search = await robloxJson(
    `https://apis.roblox.com/search-api/omni-search?searchQuery=${encodeURIComponent(query)}&sessionId=${crypto.randomUUID()}&pageType=all`,
  );
  const games = (search.searchResults ?? [])
    .filter((group) => group.contentGroupType === "Game")
    .flatMap((group) => group.contents ?? [])
    .filter((game) => game.rootPlaceId && game.universeId)
    .slice(0, 30);
  return withIcons(games.map(gameFrom));
}

// One game as the search and explore APIs both describe it.
function gameFrom(game) {
  const up = Number(game.totalUpVotes);
  const down = Number(game.totalDownVotes);
  return {
    universeId: game.universeId,
    placeId: String(game.rootPlaceId),
    name: game.name,
    creator: game.creatorName,
    players: game.playerCount,
    rating: up + down > 0 ? Math.round((100 * up) / (up + down)) : null,
  };
}

// Game icons, 100 universes per request (the thumbnails API's limit).
async function withIcons(games) {
  const ids = [...new Set(games.map((game) => game.universeId))];
  const iconOf = new Map();
  await Promise.all(
    Array.from({ length: Math.ceil(ids.length / 100) }, async (_, i) => {
      const icons = await robloxJson(
        `https://thumbnails.roblox.com/v1/games/icons?universeIds=${ids.slice(i * 100, i * 100 + 100).join(",")}&size=150x150&format=Webp&isCircular=false`,
      ).catch(() => ({ data: [] }));
      for (const icon of icons.data ?? []) iconOf.set(icon.targetId, icon.imageUrl);
    }),
  );
  return games.map((game) => ({ ...game, icon: iconOf.get(game.universeId) }));
}

// ---- Friends ------------------------------------------------------------------

// Roblox answers a first POST with 403 and the CSRF token to repeat it with.
async function robloxPost(url, data) {
  const body = new TextEncoder().encode(JSON.stringify(data)).buffer;
  const headers = [["accept", "application/json"], ["content-type", "application/json"]];
  let result = await upstream({ url, method: "POST", headers, body: body.slice(0) });
  const csrf = result.status === 403 ? result.headers.find(([name]) => name === "x-csrf-token")?.[1] : null;
  if (csrf) result = await upstream({ url, method: "POST", headers: [...headers, ["x-csrf-token", csrf]], body: body.slice(0) });
  if (result.status === 429) throw new Error("Roblox is rate-limiting the Wisp server. Try again in a minute.");
  if (result.status !== 200) throw new Error(`Roblox answered HTTP ${result.status}`);
  return JSON.parse(new TextDecoder().decode(result.body));
}

const chunks = (list, size) => Array.from({ length: Math.ceil(list.length / size) }, (_, i) => list.slice(i * size, i * size + size));

// Presence types: 0 offline, 1 online, 2 in a game, 3 in Studio, 4 invisible.
const IN_GAME = 2;

async function loadFriends() {
  const me = await robloxJson("https://users.roblox.com/v1/users/authenticated");
  const list = (await robloxJson(`https://friends.roblox.com/v1/users/${me.id}/friends`)).data ?? [];
  const ids = list.map((friend) => friend.id).filter(Number.isFinite);
  if (!ids.length) return [];
  const byId = new Map(list.map((friend) => [friend.id, { id: friend.id, name: friend.name, displayName: friend.displayName }]));
  // The friends list may leave names out; the users API fills them in.
  const unnamed = ids.filter((id) => !byId.get(id).name);
  const [names, presences, heads] = await Promise.all([
    Promise.all(chunks(unnamed, 100).map((userIds) => robloxPost("https://users.roblox.com/v1/users", { userIds, excludeBannedUsers: false }).catch(() => ({ data: [] })))),
    Promise.all(chunks(ids, 50).map((userIds) => robloxPost("https://presence.roblox.com/v1/presence/users", { userIds }).catch(() => ({ userPresences: [] })))),
    Promise.all(chunks(ids, 100).map((userIds) => robloxJson(`https://thumbnails.roblox.com/v1/users/avatar-headshot?userIds=${userIds.join(",")}&size=150x150&format=Webp&isCircular=true`).catch(() => ({ data: [] })))),
  ]);
  for (const user of names.flatMap((page) => page.data ?? [])) Object.assign(byId.get(user.id) ?? {}, { name: user.name, displayName: user.displayName });
  for (const presence of presences.flatMap((page) => page.userPresences ?? [])) {
    const friend = byId.get(presence.userId);
    if (!friend) continue;
    friend.presence = presence.userPresenceType;
    friend.location = presence.lastLocation || "";
    friend.placeId = presence.rootPlaceId || presence.placeId || null;
    friend.gameId = presence.gameId || null;
  }
  for (const head of heads.flatMap((page) => page.data ?? [])) {
    const friend = byId.get(head.targetId);
    if (friend) friend.avatar = head.imageUrl;
  }
  const rank = (friend) => (friend.presence === IN_GAME ? 0 : friend.presence === 1 || friend.presence === 3 ? 1 : 2);
  return [...byId.values()].sort((a, b) => rank(a) - rank(b) || String(a.displayName || a.name).localeCompare(String(b.displayName || b.name)));
}

function joinFriend(friend) {
  const url = new URL(ROOT.href);
  url.searchParams.set("placeId", String(friend.placeId));
  if (friend.gameId && /^[A-Za-z0-9-]{1,64}$/.test(friend.gameId)) url.searchParams.set("gameInstanceId", friend.gameId);
  location.assign(url);
}

function friendItem(friend) {
  const item = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  const state = friend.presence === IN_GAME ? "in-game" : friend.presence === 1 || friend.presence === 3 ? "online" : "offline";
  button.className = `friend ${state}`;
  const avatar = document.createElement("img");
  avatar.alt = "";
  avatar.loading = "lazy";
  if (friend.avatar) avatar.src = friend.avatar;
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = friend.displayName || friend.name || `User ${friend.id}`;
  const status = document.createElement("span");
  status.className = "meta";
  status.textContent = state === "in-game" ? friend.location || "In a game" : state === "online" ? "Online" : "Offline";
  button.append(avatar, name, status);
  const joinable = state === "in-game" && friend.placeId;
  button.title = joinable
    ? `Join ${name.textContent}${friend.location ? ` in ${friend.location}` : ""}`
    : `${name.textContent}${friend.name && friend.displayName && friend.name !== friend.displayName ? ` (@${friend.name})` : ""}`;
  if (joinable) button.addEventListener("click", () => joinFriend(friend));
  else button.disabled = true;
  item.append(button);
  return item;
}

function friendsRow() {
  const section = document.createElement("section");
  section.className = "home-row friends-row";
  const heading = document.createElement("h2");
  heading.textContent = "Friends";
  const note = document.createElement("p");
  note.className = "launcher-status";
  note.textContent = "Loading friends…";
  const list = document.createElement("ul");
  list.className = "friends-list";
  section.append(heading, note, list);
  loadFriends().then(
    (friends) => {
      const online = friends.filter((friend) => friend.presence === IN_GAME || friend.presence === 1 || friend.presence === 3).length;
      heading.textContent = `Friends (${friends.length})${online ? ` · ${online} online` : ""}`;
      note.textContent = friends.length ? "" : "No friends yet.";
      note.hidden = Boolean(friends.length);
      list.replaceChildren(...friends.map(friendItem));
    },
    (error) => {
      note.textContent = `Couldn't load friends: ${error.message || error}`;
    },
  );
  return section;
}

// ---- Home: Roblox's explore sorts (Trending, Popular, …), one row each --------

const EXPLORE_SESSION = crypto.randomUUID();

// One page of sorts. Personalized rows ("Recommended For You", "Continue")
// appear when the cookie jar holds a session.
async function exploreSorts(pageToken) {
  const url = new URL("https://apis.roblox.com/explore-api/v1/get-sorts");
  url.searchParams.set("sessionId", EXPLORE_SESSION);
  url.searchParams.set("device", "computer");
  url.searchParams.set("country", "all");
  if (pageToken) url.searchParams.set("sortsPageToken", pageToken);
  const page = await robloxJson(url.href);
  const sorts = (page.sorts ?? [])
    .filter((sort) => Array.isArray(sort.games) && sort.games.length && sort.contentType !== "Filters")
    .map((sort) => ({
      title: sort.sortDisplayName || sort.topic || "Games",
      games: sort.games.filter((game) => game.rootPlaceId && game.universeId).map(gameFrom),
    }))
    .filter((sort) => sort.games.length);
  // One icon request batch for the whole page instead of one per row.
  const withIcon = await withIcons(sorts.flatMap((sort) => sort.games));
  const iconOf = new Map(withIcon.map((game) => [game.universeId, game.icon]));
  for (const sort of sorts) for (const game of sort.games) game.icon = iconOf.get(game.universeId);
  return { sorts, next: page.nextSortsPageToken || null };
}

function sortRow(sort) {
  const section = document.createElement("section");
  section.className = "home-row";
  const heading = document.createElement("h2");
  heading.textContent = sort.title;
  const list = document.createElement("ul");
  list.className = "launcher-games home-games";
  list.append(...sort.games.map(gameItem));
  section.append(heading, list);
  return section;
}

function showHome(home, status) {
  let next = null;
  let loading = false;
  const more = document.createElement("button");
  more.type = "button";
  more.className = "home-more";
  more.textContent = "Show more";
  more.hidden = true;
  home.replaceChildren(friendsRow(), more);
  async function load(token) {
    if (loading) return;
    loading = true;
    more.disabled = true;
    if (!token) status.textContent = "Loading games…";
    try {
      const page = await exploreSorts(token);
      more.before(...page.sorts.map(sortRow));
      next = page.next;
      status.textContent = page.sorts.length || token ? "" : "Roblox returned no games. Search instead.";
    } catch (error) {
      status.textContent = `Couldn't load games: ${error.message || error}`;
    }
    more.hidden = !next;
    more.disabled = false;
    loading = false;
  }
  more.addEventListener("click", () => load(next));
  load(null);
}

function play(placeId) {
  const url = new URL(location.href);
  url.search = `?placeId=${placeId}`;
  location.assign(url);
}

function gameItem(game) {
  const item = document.createElement("li");
  const button = document.createElement("button");
  button.type = "button";
  const icon = document.createElement("img");
  icon.alt = "";
  icon.loading = "lazy";
  if (game.icon) icon.src = game.icon;
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = game.name;
  const meta = document.createElement("span");
  meta.className = "meta";
  meta.textContent = [
    Number.isFinite(game.rating) ? `${game.rating}% 👍` : "",
    Number.isFinite(game.players) ? `${game.players.toLocaleString()} playing` : "",
  ].filter(Boolean).join(" · ") || game.creator || "";
  if (game.creator) button.title = `${game.name} by ${game.creator}`;
  button.append(icon, name, meta);
  button.addEventListener("click", () => play(game.placeId));
  item.append(button);
  return item;
}

function showLauncher() {
  document.getElementById("loading-overlay").hidden = true;
  const launcher = document.createElement("main");
  launcher.className = "launcher";
  launcher.innerHTML = `
    <form role="search">
      <input type="search" placeholder="Search Roblox games" aria-label="Search Roblox games by name" autocomplete="off" spellcheck="false">
      <button type="submit">Search</button>
      <button type="button" class="sign-out" title="Forget your Roblox cookie on this browser">Sign out</button>
    </form>
    <p class="launcher-status" role="status"></p>
    <div class="search-results" hidden>
      <button type="button" class="home-back">← Home</button>
      <ul class="launcher-games"></ul>
    </div>
    <div class="home"></div>`;
  const form = launcher.querySelector("form");
  const input = launcher.querySelector("input");
  const status = launcher.querySelector(".launcher-status");
  const results = launcher.querySelector(".search-results");
  const list = results.querySelector(".launcher-games");
  const home = launcher.querySelector(".home");
  let search = 0;
  const backHome = () => {
    search++;
    input.value = "";
    status.textContent = "";
    results.hidden = true;
    home.hidden = false;
  };
  results.querySelector(".home-back").addEventListener("click", backHome);
  launcher.querySelector(".sign-out").addEventListener("click", () => {
    forgetSession();
    localStorage.removeItem(MANUAL_KEY);
    location.reload();
  });
  input.addEventListener("input", () => {
    if (!input.value.trim() && !results.hidden) backHome();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const query = input.value.trim();
    if (!query) return;
    const current = ++search;
    status.textContent = "Searching…";
    list.replaceChildren();
    home.hidden = true;
    results.hidden = false;
    try {
      const games = await searchGames(query);
      if (current !== search) return;
      status.textContent = games.length ? "" : "No games found.";
      list.replaceChildren(...games.map(gameItem));
    } catch (error) {
      if (current === search) status.textContent = `Search failed: ${error.message || error}`;
    }
  });
  document.body.append(launcher);
  showHome(home, status);
  input.focus();
}

// ---- Wisp server prompt (static hosts) -------------------------------------------

function askForWisp() {
  document.getElementById("loading-overlay").hidden = true;
  const panel = document.createElement("main");
  panel.className = "launcher";
  panel.innerHTML = `
    <form>
      <input type="url" placeholder="wss://your-server/wisp/" aria-label="Wisp server address" autocomplete="off" spellcheck="false" required>
      <button type="submit">Connect</button>
    </form>
    <p class="launcher-status" role="status">This page is on a static host, so it needs a Wisp server to reach Roblox. Enter its address (wss://…). Run your own with <code>bun start</code> from this repo, or use any Wisp server that allows roblox.com and rbxcdn.com.</p>`;
  const input = panel.querySelector("input");
  const status = panel.querySelector(".launcher-status");
  panel.querySelector("form").addEventListener("submit", (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!/^wss?:\/\/[^\s]+$/i.test(value)) {
      status.textContent = "The address must start with wss:// (or ws://).";
      return;
    }
    localStorage.setItem(WISP_KEY, value);
    location.reload();
  });
  document.body.append(panel);
  input.focus();
}

// ---- Leaving a game -------------------------------------------------------------

function goHome() {
  location.assign(ROOT.href);
}

// Once a game is running, every way out of it lands back on the home page:
// the engine's Leave (as an app it closes its window, navigates away to
// roblox.com or reloads), the Leave on a join error, the loading screen's ×,
// and a Home button in the corner.
function returnHomeOnLeave() {
  window.close = goHome;
  document.getElementById("loading-error-leave")?.addEventListener("click", goHome);
  document.getElementById("loading-cancel")?.addEventListener("click", goHome);
  // The Navigation API sees navigations the page starts itself (not the
  // browser's own reload or back), so the player can still press F5.
  window.navigation?.addEventListener("navigate", (event) => {
    if (!event.cancelable || event.navigationType === "traverse") return;
    const target = new URL(event.destination.url);
    const ours = target.origin === location.origin && target.pathname.startsWith(ROOT.pathname);
    if (ours && event.navigationType !== "reload") return;
    if (ours && target.searchParams.get("placeId") === null) return;
    event.preventDefault();
    goHome();
  });
  const home = document.createElement("button");
  home.type = "button";
  home.className = "corner-button home-button";
  home.textContent = "Home";
  home.title = "Leave this game and go back to the home page";
  home.addEventListener("click", goHome);
  document.body.append(home);
}

// ---- Wisp server settings (always reachable) -------------------------------------

// A small button in the corner on every screen (launcher, sign-in, loading,
// in game) to see which Wisp server is in use and change it.
function wispSettings() {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "corner-button wisp-button";
  button.textContent = "Wisp";
  button.title = `Wisp server: ${WISP ?? "none"}. Click to change.`;
  button.addEventListener("click", openWispSettings);
  document.body.append(button);
}

function openWispSettings() {
  if (document.querySelector(".wisp-settings")) return;
  const defaultWisp = location.hostname.endsWith(".github.io")
    ? document.querySelector('meta[name="blox-wisp"]')?.content?.trim() || null
    : `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/wisp/`;
  const shade = document.createElement("div");
  shade.className = "session wisp-settings";
  shade.innerHTML = `
    <form>
      <h1>Wisp server</h1>
      <p>Requests to Roblox go through this server. It never sees your session: TLS ends in this page.</p>
      <p>In use: <code class="current"></code></p>
      <input type="text" inputmode="url" placeholder="wss://your-server/wisp/" aria-label="Wisp server address" autocomplete="off" spellcheck="false">
      <p class="error" role="alert"></p>
      <div class="actions">
        <button type="button" class="secondary cancel">Cancel</button>
        <button type="button" class="secondary default">Use default</button>
        <button type="submit">Save and reload</button>
      </div>
    </form>`;
  shade.querySelector(".current").textContent = WISP ?? "none";
  const input = shade.querySelector("input");
  input.value = WISP ?? "";
  const error = shade.querySelector(".error");
  const defaultButton = shade.querySelector(".default");
  defaultButton.title = defaultWisp ? `Go back to ${defaultWisp}` : "Forget the saved server";
  shade.querySelector(".cancel").addEventListener("click", () => shade.remove());
  defaultButton.addEventListener("click", () => {
    localStorage.removeItem(WISP_KEY);
    location.reload();
  });
  shade.querySelector("form").addEventListener("submit", (event) => {
    event.preventDefault();
    const value = input.value.trim();
    if (!/^wss?:\/\/[^\s]+$/i.test(value)) {
      input.setAttribute("aria-invalid", "true");
      error.textContent = "The address must start with wss:// (or ws://).";
      return;
    }
    localStorage.setItem(WISP_KEY, value);
    location.reload();
  });
  document.body.append(shade);
  input.focus();
  input.select();
}

// ---- Boot ---------------------------------------------------------------------

const ISOLATION_RELOAD_KEY = "blox.isolation-reload";

async function controlled() {
  if (!("serviceWorker" in navigator)) throw new Error("This browser has no service worker support.");
  await navigator.serviceWorker.register(new URL("sw.js", ROOT), { scope: ROOT.pathname });
  await navigator.serviceWorker.ready;
  if (navigator.serviceWorker.controller) return;
  // First visit: the worker claims this page once it activates.
  await new Promise((resolve) => {
    navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true });
    setTimeout(resolve, 3000);
  });
  if (!navigator.serviceWorker.controller) throw new Error("The service worker did not take control of this page. Reload to try again.");
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.onload = resolve;
    script.onerror = () => reject(new Error(`Failed to load ${src}`));
    document.body.append(script);
  });
}

async function boot() {
  say("Connecting…");
  await controlled();
  // On a host that cannot send COOP/COEP (GitHub Pages), sw.js adds them; the
  // first visit loaded before it was in control, so load once more through it.
  if (!window.crossOriginIsolated) {
    if (!sessionStorage.getItem(ISOLATION_RELOAD_KEY)) {
      sessionStorage.setItem(ISOLATION_RELOAD_KEY, "1");
      location.reload();
      return;
    }
    throw new Error("This page is not cross-origin isolated, so the engine cannot use shared memory.");
  }
  sessionStorage.removeItem(ISOLATION_RELOAD_KEY);
  if (!WISP) return askForWisp();
  await transport;
  // The Roblox cookie comes first, on every page, the front one included.
  say("Checking your Roblox session…");
  await ensureSession();
  const placeId = new URLSearchParams(location.search).get("placeId");
  // The engine only joins experiences: without a place it logs "no startup
  // place id" and exits, so pick one here first.
  if (!placeId || !/^[1-9]\d{0,18}$/.test(placeId)) return showLauncher();
  say("Starting…");
  // What Roblox's WasmLoader.js leaves behind for WasmPlayer.js. channel null
  // keeps the engine on the production flags and channel.
  window.__wasmLoaderContext = { engineBase: ENGINE_BASE, channel: null, server: "prod" };
  returnHomeOnLeave();
  await loadScript(`${ENGINE_BASE}/WasmPlayer.js`);
}

wispSettings();
boot().catch((error) => {
  console.error("[blox]", error);
  say(error.message || String(error));
});
