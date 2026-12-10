# webblox-built

Roblox's official browser client (binary type `WebClientApp`, an Emscripten
build) running on your own server, already built. Drop it into your site or
run it as-is.

Roblox's engine files are **not** in this repo. `bun run fetch:webblox` pulls
them straight from Roblox's CDN.

> Prefer having your agent build it from scratch? See
> [x8rr/webblox](https://github.com/x8rr/webblox).

## Quick start

Needs [Bun](https://bun.sh) and Node 18+ (for the fetch script).

```sh
bun install
bun run fetch:webblox   # ~255 MB into vendor/webblox/engine/
bun start               # http://127.0.0.1:8080/blox/
```

`PORT` and `HOST` change where it listens. The page must be served over HTTPS
(or from `localhost`) for service workers and `SharedArrayBuffer`.

Open `/blox/`: it first asks for your `.ROBLOSECURITY` cookie, then shows a
home page with your friends (who is online or in a game; click one in a
game to join their server; Add friends to search people and answer requests),
an Avatar editor (items, outfits, R6/R15, skin colour) and games, one row per Roblox category (Trending, Popular, your
recommendations), and a search box that finds Roblox games by name, or go
straight to a game with `/blox/?placeId=<id>` (`&gameInstanceId=<job id>` for
one server of it). Joining needs a signed-in Roblox session; see
[Signing in](#signing-in).

## jsDelivr

This fork loads its static front end from [jsDelivr](https://www.jsdelivr.com):

- `webblox/host.js` and `webblox/host.css` from
  `https://cdn.jsdelivr.net/gh/lego61109/webblox-built@414f3ba…/webblox/ (pinned to a commit)`
- epoxy from `https://cdn.jsdelivr.net/npm/@mercuryworkshop/epoxy-transport@3.0.1/dist/index.mjs`

With no engine on disk, the server streams every engine file from the current
production upload on Roblox's CDN, so `bun run fetch:webblox` is optional:

```sh
bun install
bun start   # http://127.0.0.1:8080/blox/
```

Your server still has to serve `index.html` and `sw.js` and run the Wisp relay.
jsDelivr serves HTML as plain text and cannot send the COOP/COEP headers the
engine needs, a service worker must come from the page's own origin, and the
100 MB `WebClient.wasm` is far over jsDelivr's file size limit (and is
Roblox's, so it is not in this repo).

The `host.js`/`host.css` links in `webblox/index.html` are pinned to a commit
hash, so a release never waits on jsDelivr's cache. After changing either
file: push, then put the new commit's hash in `webblox/index.html` and push
again. Keep `sw.js` in step with the `host.js` it pairs with.

## GitHub Pages

The repo also runs as a static site:

1. Settings → Pages → Build and deployment → Source: **Deploy from a branch**,
   branch `main`, folder `/ (root)`. Save.
2. Open `https://lego61109.github.io/webblox-built/` (it forwards to
   `webblox/`, query string included, e.g. `?placeId=…`).
3. It uses the public Wisp server `wss://wisp.mercurywork.shop/` by default
   (`<meta name="blox-wisp">` in `webblox/index.html`; empty it to have the
   page ask instead). It is shared, so Roblox may rate-limit it; open the page
   with `?wisp=wss://your.server/wisp/` to use your own (remembered in that
   browser; `?wisp=reset` forgets it and goes back to the default). The
   **Wisp** button in the bottom-right corner, on every screen including in
   game, shows the server in use and changes it. TLS ends in your browser, so the Wisp server never sees your
   Roblox session.

How it gets around what Pages cannot do:

- **No COOP/COEP headers on Pages:** `sw.js` adds them to every same-origin
  response, and the page reloads itself once so the worker is in control.
- **No engine on Pages:** with no `engine/` folder on the host, `sw.js` takes
  each engine file from Roblox's current production upload (directly if
  Roblox allows CORS, otherwise over Wisp) and keeps it in the browser's Cache
  API, so only the first load downloads the ~255 MB.
- **No Wisp server on Pages:** you need one somewhere else. `bun start` from
  this repo runs one limited to Roblox; behind HTTPS its address is
  `wss://your.host/wisp/`. Roblox rate-limits per IP, and the IP it sees is the
  Wisp server's.

## How it works

```mermaid
flowchart LR
  E[Engine<br/>WasmPlayer.js + workers] -- fetch/XHR to *.roblox.com --> SW[sw.js]
  SW -- postMessage --> H[host.js<br/>epoxy, cookie jar]
  H -- TLS inside the browser --> W[Wisp server /wisp/]
  W --> R[Roblox HTTPS APIs]
  E -- WebTransport, direct --> Q[*.qdmux.roblox.com<br/>game servers]
```

- `/blox/` is served **cross-origin isolated** (COOP `same-origin` + COEP
  `require-corp`): the engine runs on pthreads over a shared
  `WebAssembly.Memory`. It must be a top-level page in its own tab or window,
  never an iframe inside a page without COEP.
- Every HTTP request the engine makes to Roblox (from the page or its
  workers) is caught by `sw.js` and handed to the page. `host.js` sends it
  over Wisp with [epoxy](https://github.com/MercuryWorkshop/epoxy-transport),
  which terminates TLS in the browser, so the Wisp server never sees the
  session. Cookies live in a jar in `localStorage`.
- Game traffic is WebTransport straight to `*.qdmux.roblox.com`, not through
  Wisp.
- Join quirks handled in `host.js`: `gamejoin` is called with
  `rbx-user-agent: Roblox/Darwin` and the `*.qdmux.roblox.com` name is derived
  from the join response when Roblox leaves `gameFqdn` out; other requests get
  a native client user agent; `?gameInstanceId=` turns `/v1/join-game` into
  `/v1/join-game-instance`.
- The engine's feature flags are pinned next to it
  (`engine/PinnedFlags.json`, written by the fetch script) so a later Roblox
  flag push cannot break an older engine.

## Files

| Path | Role |
|---|---|
| `webblox/index.html`, `host.css` | Host page. Every DOM id in it is looked up by `WasmPlayer.js`; keep them. |
| `webblox/host.js` | Relay (sw → epoxy → Wisp), cookie jar, session, launcher, engine boot. |
| `webblox/sw.js` | Service worker scoped to `/blox/` that hands cross-origin requests to the page. |
| `server/blox.ts` | `createBloxHandler(paths)`: serves `/blox/*` with the isolation headers, sends the gzip copy of `WebClient.wasm`, falls back to Roblox's CDN for engine files missing on disk. |
| `server.ts` | Standalone server: `/blox/` plus a Wisp server at `/wisp/` limited to Roblox hosts on port 443. |
| `scripts/fetch-webblox.mjs` | Downloads the engine from `setup.rbxcdn.com` (resumable, size-checked). |
| `integrations/scramjet/` | Optional: a Scramjet 2 frame plugin that turns Play on roblox.com into `/blox/`. |

## Engine

```sh
bun run fetch:webblox                            # current production version
bun run fetch:webblox version-f807b21caba84809   # a specific upload
```

It resolves the version from
`clientsettings.roblox.com/v2/client-version/WebClientApp`, downloads
`WasmPlayer.js`, `WebClient.js`, `WebClient.wasm` (~100 MB),
`WebClient.metadata.json`, `audio-processor-fast.js` and the ~2900 content
files the metadata lists, gzips `WebClient.wasm`, and pins the live flags.
Files already on disk with the right size are skipped, so an interrupted run
resumes. A new version replaces the old one. Rerun it to update.

## Embedding in your own server

1. Copy `webblox/`, `server/blox.ts` and `scripts/fetch-webblox.mjs`, and add
   `@mercuryworkshop/epoxy-transport` (3.x) as a dependency.
2. Mount the handler (Bun):

   ```ts
   import { BLOX_PREFIX, createBloxHandler } from "./server/blox";

   const handleBlox = createBloxHandler({
     host: "webblox",
     engine: "vendor/webblox/engine",
     epoxy: Bun.resolveSync("@mercuryworkshop/epoxy-transport", import.meta.dir),
   });

   // in your fetch handler
   if (pathname.startsWith(BLOX_PREFIX)) return handleBlox(req, pathname);
   ```

   Not on Bun? The handler is ~130 lines of Request/Response; swap `Bun.file`
   for your runtime's file API. Whatever serves it must keep the
   COOP/COEP/CORP headers.
3. Give the page a Wisp server. It uses `/wisp/` on its own host unless
   opened with `?wisp=wss://…`, which it then remembers. If you run your own,
   restrict it to Roblox like `server.ts` does, or it is an open proxy.
   Roblox rate-limits per IP, and the IP it sees is the Wisp server's.
4. Open `/blox/?placeId=…` in a new tab or popup, never an iframe.

## Scramjet integration

`integrations/scramjet/plugin.ts` is a Scramjet 2 frame plugin. Inside the
proxy it catches every way roblox.com launches the desktop app
(`roblox-player:` / `roblox://` URIs set as a hidden iframe `src`, passed to
`window.open` or used as a link, and `/games/start?placeId=` by link,
`window.open` or navigation) and opens `/blox/` on that place instead. "Join"
on a friend looks up their presence to find the server.

```ts
import { bloxUrl, createBloxLaunchPlugin } from "./integrations/scramjet/plugin";

// next to your other Scramjet controller plugins
createBloxLaunchPlugin(plugins.ManagedPlugin, {
  url: (launch) => bloxUrl("/blox/", launch, "wss://your.host/wisp/"),
  // optional: open(url) => Window | null, notify(message) => void
});
```

When `/blox/` shares an origin with the Scramjet 2 controller, `host.js` reads
`.ROBLOSECURITY` from the controller's cookie jar (IndexedDB
`__scramjet_controller` → `state` → `cookies`), so signing in to roblox.com in
the proxy signs in the player too.

## Signing in

Joining needs a `.ROBLOSECURITY` session (without one Roblox answers 524 "Not
authorized"). Two ways:

- **Through a Scramjet 2 proxy on the same origin:** sign in to roblox.com
  there with "Email me a One Time Code" (password sign-in does not get
  through the proxy). If you get a CAPTCHA, use audio mode; for 2FA, pick
  "More options" → "Email". Then press Sign in on `/blox/`.
- **Paste the cookie:** the sign-in prompt accepts the `.ROBLOSECURITY` value.
  It stays in that browser's `localStorage` and is only sent to Roblox, over
  TLS that ends in the browser.

Using a modified client carries a small risk of an account warning from
Roblox. Proceed with caution.

## Tests

```sh
bun test
bun run typecheck
```

## Credits

- Roblox's `WebClientApp` engine belongs to Roblox and is downloaded from
  their CDN, not distributed here.
- [epoxy-transport](https://github.com/MercuryWorkshop/epoxy-transport) and
  [wisp-js](https://github.com/MercuryWorkshop/wisp-js) by MercuryWorkshop.
