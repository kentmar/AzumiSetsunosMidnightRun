# NIGHT RUN: NYC

Browser arcade-racing prototype — Midnight Club / NFS / Burnout lineage — set in a
stylized night-storm Manhattan. Three.js rendering + Rapier (WASM) raycast-vehicle
physics, fixed 60 Hz timestep decoupled from render with interpolation.

## Run it

```bash
npm i
npm run dev        # → http://localhost:5173
```

**Controls:** `W/↑` throttle · `S/↓` brake + reverse · `A D / ← →` steer ·
`SPACE` handbrake (drift) · `R` flip rescue · `ENTER` drive / drive again ·
`D` run today's Daily Route (attract screen; or click/tap the DAILY ROUTE panel) ·
`E` endurance race (attract screen; or click/tap the ENDURANCE panel) ·
`ESC` pause. GM only: `G` GM mode · `P` tuning panel (both free in `npm run dev`)

## Where things live

| System | File | Notes |
|---|---|---|
| **Vehicle tuning** | [src/tuning.ts](src/tuning.ts) | The `TUNING` block: mass, enginePower, brakeForce, suspension, front/rear grip, handbrakeGripCut, steer, downforce, comHeight… Live-editable via the **P** panel (persists to localStorage, COPY JSON button). |
| Vehicle physics | [src/vehicle.ts](src/vehicle.ts) | Rapier `DynamicRayCastVehicleController`, 4 suspension rays, RWD (AWD slider), slip-angle-driven rear grip fade, handbrake grip cut, low ballast for `comHeight`. |
| **Crash system** | [src/crash.ts](src/crash.ts) | Burnout-lite: one-step Δv impact detection, detachable hood/bumpers/doors/wheels as rigid bodies, vertex-displacement crumple, slow-mo (`crashSlowmo`), crash cam, shake, health → TOTALED → credit-continue. Thresholds in `TUNING.crashDv*`. |
| **Camera** | [src/camera.ts](src/camera.ts) | Spring-arm chase cam; building-collision ray hard-clamps the arm (never clips); FOV 62→82 with speed; drift trails the velocity vector; crash-cam override. `TUNING.cam*`. |
| **City (real OSM)** | [src/city.ts](src/city.ts) | Real midtown Manhattan from OpenStreetMap: 1700 true building footprints + heights (Empire State, One Vanderbilt, 432 Park…), all 16 real avenues (one-way, real positions) + 37 cross-streets, merged into one draw call with world-space lit windows, storefront glow, neon signs, streetlights, phased signals, skyline ring, bridge towers. Data: [src/assets/midtown.json](src/assets/midtown.json). |
| OSM bake | [scripts/bake-osm.mjs](scripts/bake-osm.mjs) | One-time Overpass fetch → projects + rotates 29° so the Manhattan grid is axis-aligned → writes the JSON above. Re-run to change the bounding box; the game itself needs no network. |
| Car model | [src/carModel.ts](src/carModel.ts) | '88 Toyota Supra Turbo A (`public/models/supra.glb`, Draco-compressed, decoder in `public/draco/`; hidden-line wireframe restyle). Real wheel nodes drive physics hardpoints; color-matched detach panels; procedural greybox fallback if the file is missing. |
| Sky / storm | [src/sky.ts](src/sky.ts) | Red-sunset dome shader, lightning flashes (lights streets + windows), rain streaks. Parameterised `SKY_STATES` (red storm = default/most common, clear violet dusk, supercell, teal pre-dawn fog) rotate daily by date; touch never exceeds its lighter rain budget. Preview with `NR.setSky('supercell')`, `NR.setSky()` restores today's. |
| **Daily return** | [src/daily.ts](src/daily.ts) | One seeded Daily Route per local date (mulberry32 over an FNV hash of `YYYY-MM-DD`, same junction pool as the arcade sprint, legs 260–720 m) — identical for every player. First clear each day +3 credits; streak of consecutive cleared days, +1 credit at 3/7/14/30 (once per streak). Per-day top-5 + all-time best sprint on the results screen. `LeaderboardSource` is the async seam for a future server board (local only today, no network). localStorage: `nightrun-daily`, `nightrun-best-sprint`. |
| Traffic | [src/traffic.ts](src/traffic.ts) | ~11 lane-following kinematic cars that stop at lights; convert to dynamic bodies and go flying when rammed. |
| Game loop | [src/game.ts](src/game.ts) | Attract → free play / checkpoint sprint / Daily Route run → results / fuel + gas pickups / bridge-boundary detonation. A total plays the explosion cutscene (`crash.ts`), then the DMV sign-up screen; Drive again (free) unlocks after 1.5 s. |
| **Endurance** | [src/endurance.ts](src/endurance.ts) | "Midtown Night Loop": 3 laps round the map edge (11th Ave → 40th St → FDR → 23rd St, ~8.9 km), built at runtime by a road-preferring Dijkstra over the OSM graph. Final lap goes down 9th Ave into the Lincoln Tunnel, warps out of Queens–Midtown, and runs home via 3rd Ave (~7.4 km). No pits: 8 gas cans on the racing line (25 s respawn). +8 CR/lap, +25 CR finish (once/day), local best time. Racing line on the minimap. A total ends the race. |
| **Credits** | [src/credits.ts](src/credits.ts) | Earned Credits (100 = $1 store discount): +2 per checkpoint set, +15 first Daily clear, streak bonuses 10/25/50/100, 200/day cap. **Provisional**: localStorage only, not redeemable until the server ledger + DMV ship (docs/PRD.md). |
| HUD | [src/hud.ts](src/hud.ts) | Tactical amber/cyan: big MPH, fuel, integrity, credits, checkpoints, boundary warning, attract-screen daily panel (status, streak, tonight's sky), Daily Route clock + results screen. |
| Bootstrap | [src/main.ts](src/main.ts) | 60 Hz fixed-step accumulator (slow-mo scales sim time), render interpolation, one-shot cubemap for wet-road/paint reflections. `window.NR` = debug handle. |

## Restoration garage

The Supra starts as a rough project car. [shared/parts.ts](shared/parts.ts) lists the 9 parts,
their award rules and handling bonuses (shared by client and server). Installed parts restyle
the car (`applyGarage` in [src/carModel.ts](src/carModel.ts)) and scale handling
(`setGarage` in [src/vehicle.ts](src/vehicle.ts)).

## Backend (Pages Functions + D1)

`functions/api/[[path]].ts` → [server/app.ts](server/app.ts): guest sessions, the server Credit ledger
([server/economy.ts](server/economy.ts) holds the rates/caps), email-code DMV licenses, race boards.
Schema in [migrations/](migrations/). Client side: [src/api.ts](src/api.ts), [src/credits.ts](src/credits.ts)
(server-backed wallet, local fallback), [src/dmv.ts](src/dmv.ts) (the DMV desk).

Local: `npx wrangler d1 migrations apply DB --local`, `npm run build`, then
`npx wrangler pages dev dist --port 8788` (launch config "api"). `.dev.vars` with
`DEV_EMAIL_ECHO=1` shows the DMV code on screen instead of emailing it. `npm run dev`
proxies `/api` to :8788; without it the game runs offline on a local balance.

Production: `npx wrangler d1 migrations apply DB --remote` once per migration, and
`npx wrangler pages secret put RESEND_API_KEY --project-name night-run-nyc` to open the
DMV (until then it answers "not open yet"; guests and Credits still work).

## Owner GM (passkey)

GM mode (invulnerable, collider overlay, flags, ghosting, tuning) is owner-only outside `npm run dev`.
The owner is the license whose email matches the `OWNER_EMAIL` secret:

1. `npx wrangler pages secret put OWNER_EMAIL --project-name night-run-nyc`
2. Sign in at the DMV with that email → **ADD A PASSKEY** (Face ID / Touch ID / device PIN).
3. While driving: **G** → passkey check → GM for 4 h. New device: **SHIFT+G** signs in by passkey.

GM sessions earn nothing and post no times (enforced by the server). Audit log: `gm_audit` table.
Locally, put `OWNER_EMAIL=...` in `.dev.vars`. Logic: [server/app.ts](server/app.ts) ("owner + GM"),
[src/owner.ts](src/owner.ts).

## Deploy (Cloudflare Pages)

Build `npm run build`, then `npx wrangler pages deploy dist --project-name night-run-nyc`
(config in [wrangler.jsonc](wrangler.jsonc)). The project name must stay
`night-run-nyc`: **drive.azumisetsuno.com** is a CNAME to `night-run-nyc.pages.dev`
held at Google Cloud DNS, where this domain's records live.

Pages rather than Workers, because a Workers Custom Domain requires the hostname to
be in an active Cloudflare zone, and this domain is not — only Pages validates a
custom domain over external DNS. After the first deploy, attach the hostname under
Workers & Pages -> night-run-nyc -> Custom domains; it verifies against the CNAME
that already exists.

Production builds are hardened in [vite.config.ts](vite.config.ts): game code is
obfuscated (libraries are left minified), no source maps, and [src/guard.ts](src/guard.ts)
locks the game to its own domain — a copy re-hosted elsewhere shows a "not authorized"
notice linking back to drive.azumisetsuno.com. `azumisetsuno.com` and its subdomains are
always allowed (so the main site can embed it); add the project's own
`night-run-nyc.pages.dev` address or any other host via the `ALLOWED_HOSTS` env var
(comma list) — note that the bare `.pages.dev` URL is blocked by the lock until you do.
`npm run dev` and localhost are never locked. This is a deterrent, not DRM.

## Feel-tuning workflow

1. Press **P** in game (`npm run dev`, or GM mode in production) — sliders bind directly to `TUNING`; vehicle keys re-apply physics live.
2. Iterate grip balance (`frontGrip` vs `rearGrip`), `suspStiffness`/damping for body roll,
   `handbrakeGripCut` for drift entry, `crashDvHard` for how survivable crashes are.
3. **COPY JSON** and paste the values into `src/tuning.ts` to make them the new defaults.

## Scope guards honored

No soft-body/FEM (detachable rigid parts + crumple + slow-mo only), no multiplayer/payments
(credits are a local integer; daily streak/leaderboard are local-only), no *streamed* map tiles (the OSM data is baked to a static
JSON at build time), pure client-side web.

Not yet in this pass: audio, gamepad, skid marks, server leaderboard, Google Photorealistic
3D Tiles mode (possible later; needs a billed Google Cloud API key).
