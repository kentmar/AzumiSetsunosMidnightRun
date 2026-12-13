# AZUMI SETSUNO / NIGHT RUN: NYC — Product Requirements (Upgrade)

Rev 3 • 9 December 2026 • Draft for owner review

This document upgrades the game that is already live at https://drive.azumisetsuno.com/. It does not describe a rebuild. Section 01 lists what exists today; every later requirement is written as a change to that build.

## Outcome

A first-time visitor is already driving the '88 Supra through wireframe midtown within seconds. The upgrade adds: progress that survives (a project car you restore), a DMV license at the NYC Public Library for a permanent garage and store credit, up to 50 drivers on one map, a full-perimeter endurance race, and an owner GM mode that works live inside a shared map.

## 01 Current build (baseline — keep)

| Area | What exists | Where |
|---|---|---|
| Stack & deploy | Vite + TS + Three.js + Rapier (WASM), 60 Hz fixed step. Static site on Cloudflare Pages, domain-locked, obfuscated. **No backend.** | `main.ts`, `guard.ts`, `vite.config.ts` |
| Map | Real OSM **midtown Manhattan** (≈1,700 buildings, 16 avenues, 37 cross-streets, one-ways, FDR, West Side Hwy, Lincoln Tunnel), real altimetry, bounded by rivers/seawall and pulled-in N/S borders; bridge-boundary detonation | `city.ts`, `scripts/bake-osm.mjs` |
| Art direction | Hidden-line wireframe: dark fills, cyan buildings, amber landmarks, lit windows, topo ground. **This is the visual identity and stays.** | `city.ts`, `sky.ts` |
| Car | '88 Toyota Supra Turbo A (MK3), wireframe restyle, live tuning panel (P) | `carModel.ts`, `vehicle.ts`, `tuning.ts` |
| Damage | Burnout-lite crash: detachable hood/bumpers/doors/wheels, crumple, slow-mo, crash cam, health → TOTALED | `crash.ts` |
| Arcade loop | Attract → insert credit → checkpoint sprint (+1 credit per set) → TOTALED/out of fuel → continue for a credit. **Coin/continue gating is being removed (§02.1).** Fuel drains with speed and slope; gas pickups | `game.ts` |
| Daily return | Seeded Daily Route (same for everyone), streak bonuses, local top-5 + best sprint, `LeaderboardSource` seam for a server board, sky state rotates daily | `daily.ts`, `sky.ts` |
| World | ~11 traffic cars with signals + instanced parked cars, rain/lightning storm, minimap, procedural engine/turbo/tunnel audio | `traffic.ts`, `minimap.ts`, `audio.ts` |
| Input | Keyboard + touch controls (mobile playable) | `input.ts`, `touch.ts` |
| GM mode (local) | Toggle on the client: invulnerable, collider overlay, map-discrepancy flags with notes (F), building ghosting (hold V), JSON export (X), traffic density. **No authentication; stored in localStorage.** | `main.ts`, `city.ts` |

**Everything is local today:** credits, streaks, leaderboards and GM flags live in `localStorage`. Anything below that says "server" is new infrastructure.

## 02 Decisions this upgrade must settle (conflicts with the current build)

1. **One currency — decided.** The arcade coin system (insert coin, pay a credit to continue, `C` key, INSERT COIN prompts) is **removed**. Driving is always free. Players earn **Credits** in game (checkpoint sets, Daily Route, streaks, endurance laps, events), and Credits convert to discounts in the e-commerce store. Because Credits are worth real money, the server ledger is the only source of truth. Until it exists, earnings show as *provisional* and cannot be redeemed.
2. **What a total costs.** A total ends the run. Credits and parts already earned are kept, and respawning is free. The penalty is losing the run in progress (streak segment, endurance position, unbanked run bonus), never Credits already earned.
3. **Map extent.** The map is midtown Manhattan, not five boroughs. The endurance race uses this map's perimeter. Expanding the map (via a new OSM bake) is a separate, later decision.
4. **Instant play is already met.** The attract screen + ENTER satisfies "automatic play". Phase 0 only measures it on a phone.
5. **GM mode evolves rather than being replaced.** The existing tools (flags, ghosting, invulnerability) become owner-only behind passkey auth and gain live multiplayer controls.

## 03 Player upgrades

Each item ends with a **Pass** test.

**P1 First drive (polish existing).** Keep attract → drive. Add first-run contextual prompts for steer, throttle, brake, handbrake and R-rescue, a mute toggle, and a first objective. The first checkpoint set awards one named restoration part.
*Pass:* 4 of 5 new testers per input type (keyboard, touch) move within 30 s and finish the first set without coaching.

**P2 Restoration garage (new).** Start the Supra as a rough project car. Parts earned from sprints, Daily Routes and endurance install onto it, and each installed part is visible on the wireframe model and/or changes a `TUNING` value within limits (e.g. better brakes or tires). This reuses the crash system's panel structure: a restored panel replaces a beat-up one.

*Built (10 Dec 2026):* 9 parts in 3 stages ([shared/parts.ts](../shared/parts.ts)). Headlights, tail lamps, glass, rims, coilovers (ride height) and bodywork change the look; brakes +12%, tires +6% grip, coilovers +10% spring rate; the turbo rebuild (+8% power, +2.5 m/s top speed) comes only from an endurance finish. Awards: the 1st arcade set then every 3rd, each first Daily clear, each endurance finish. The server grants parts (table `garage`) and they move with the guest save into a license. Parts are not capped by the daily Credit cap.
*Pass:* earning and installing a part changes the car visibly and persists across a reload.

**P3 Guest progress (moves saves server-side).** Opaque, expiring, first-party guest cookie. Garage, parts, route completions and streak are stored server-side. The guest cookie lasts 7 days from last activity, and its expiry is shown in the UI. With no cookies, play is explicit session-only, as it works today. The Credit balance is server-only.
*Pass:* a reload restores the garage; an expired token starts fresh; editing localStorage cannot change parts or the store balance.

**P4 Total and recovery (extend TOTALED screen).** Totaling ends the run exactly once. Guests see **"Get your DMV license"** next to **Drive again** (free), plus the Credits they keep and a warning that guest Credits expire with the guest save. Licensed drivers see repair, respawn and library shortcuts.
*Pass:* three consecutive totals → one prompt each, no double penalty, and free respawn still works if registration is dismissed.

**P4a Total cutscene (new — intentional micro-friction).** On a total, play a ~3–4 s non-skippable cutscene: slow-mo, the existing crash cam pulls out, the Supra explodes (fireball, panels thrown via the crash system's detachable parts, wireframe embers), then cuts to black. Then a full **DMV screen**: "TOTALED — your Credits are at risk. Register at the DMV to keep them forever." It shows the run's Credits, total balance and guest expiry, with **[ Go to the DMV ]** (primary) and **[ Drive again ]** (secondary, active after ~1.5 s). Licensed drivers get the same explosion (shorter, ~2 s, skippable after the first) and a recap screen without the sign-up pitch.
*Pass:* the cutscene plays once per total and never stacks; Drive again respawns at the nearest safe road node; it holds 30+ fps on the reference phone.

**P5 DMV license (new).** The library is placed on the map (NYPL Main Branch, 5th Ave & 42nd, is inside the current bake). Drive-up desk: preview the garage to be claimed → verify the account → link the guest record → rotate the session → issue a fictional license with a display name. Each guest record can be claimed once.
*Pass:* sign-in on a second device restores the garage; an interrupted registration retried completes once; two accounts cannot claim one guest save.

**P6 Server leaderboard (finish existing seam).** Implement `LeaderboardSource` against the server for the Daily Route, best sprint and endurance. Only licensed drivers post scores; guests see their time and a license prompt.
*Pass:* the same Daily Route shows the same board on two devices; a client-edited time is rejected.

**P7 Live shop (new, gated).** At the library counter: stock, eligible items, Credit balance, rate, max discount and cash price shown before confirming. Credits are reserved per checkout and debited on the confirmed payment webhook; they are released on cancel or expiry.
*Pass:* two simultaneous carts cannot overspend; a duplicate webhook produces one debit; a sold-out item releases its hold; a failed checkout retries from the correct balance.
*Integration (store is on Wix — stay on Wix for the pilot).* Use **Wix Headless** (`@wix/sdk` with Stores/eCom modules) so the library counter lists real Wix products and builds the cart in game. On redeem, the server uses the **Coupons API** to mint a unique, random, single-use coupon (usage limit 1, expires in ~48 h, value = reserved Credits, capped at 20% of the order) and sends the player to Wix's hosted checkout with it applied. Wix webhooks for paid/refunded orders settle or reverse the Credit reservation. Wix coupons likely can't be locked to one customer, so the safeguards are a random code, single use and a short expiry; unused coupons return their Credits when they expire. **Deferred — secondary build (phase 6).** Before phase 6, spike: confirm on the actual Wix plan that the Coupons API, headless checkout and order webhooks work as described. **Migrating to Shopify** is the fallback if the spike fails or if the store needs per-customer discount logic later.
*Gate:* real redemption stays off until the owner approves rate, cap, refunds and merchant.

**P8 Endurance race — "Midtown Night Loop" (new).**
- **Course.** A closed loop around the full edge of the current map: **West Side Highway** north along the Hudson → the northern border street east → down the **FDR** along the East River → the southern border street west back to the start. Optionally it dips through the Lincoln Tunnel approach. It is built from the existing road graph (`EDGES`/`NODES`) and reuses the sphere checkpoints. It is a fixed, versioned route, not seeded like the Daily Route. It runs multiple laps (owner sets 3–5) so a race lasts roughly 10–20 min.
- **Endurance mechanics** use systems that already exist: damage persists across laps (crash system), fuel drains (existing fuel model), and gas pickups are replaced by 2–3 marked **pit lanes** that refuel and repair at a time cost scaled to damage. Running out of fuel or totaling ends the race. Traffic stays on and can be tuned for race density.
- **Format.** A solo time trial is available anytime from the attract screen (like Daily Route, `E` key / panel). A scheduled 50-car start is the weekly event once multiplayer ships.
- **Rewards.** Finishing earns a dedicated restoration part (once) plus Credits scaled to laps completed. Lap and full-race times go on the server leaderboard. A total at lap N pays for N completed laps exactly once.
- **Integrity.** The server checks checkpoint order, timestamps and plausible speed between checkpoints. GM/invulnerable runs never rank.
*Pass:* a full lap drives cleanly on desktop and the reference phone with no dead ends or boundary detonations on the racing line; a skipped checkpoint cannot finish; fuel and pit balance let an average driver finish only with at least one pit stop; reconnect within grace keeps position (multiplayer); a GM run is excluded from the board.

## 04 Shared map and owner operations

**M1 Multiplayer (new infrastructure).** An authoritative map server (e.g. on Cloudflare Durable Objects to match the current host, or a separate service) owns positions, collisions between players, damage, events and rewards. Rapier stays the client simulation; remote cars interpolate. The current local traffic must either become server-driven or stay client-cosmetic (decide in phase 3). Full map → queue/another instance; the GM counts within 50 (to be confirmed).
*Gate:* 50 clients, 30 min, including a boss event, a pile-up, an endurance start and 10 reconnects; the 51st client gets the capacity response. At 20 ticks/s and 100 ms RTT: p95 sim step ≤ 50 ms, p95 remote-event visibility ≤ 300 ms, zero duplicate rewards. Also: client frame time on the reference phone stays playable with 49 remote wireframe cars.

**G1 Owner identity (secures existing GM).** The existing GM toggle requires a passkey with fresh user verification, verified server-side; player sessions cannot enter GM. Biometric-only vs. device-PIN fallback is an owner decision. A recovery credential and revocation path are documented.

*Built (10 Dec 2026):* the owner is the license whose email equals the `OWNER_EMAIL` secret. From the DMV desk the owner registers passkeys (user verification required, `passkeys` table). **G** asks for a fresh passkey check and the server opens GM for that session for 4 h; **SHIFT+G** signs the owner in by passkey on a new device. GM sessions are refused Credits, parts and leaderboard posts on the server, and the client marks any run that saw GM so it pays nothing. Every passkey add, GM open/close and refusal goes to `gm_audit`. **Recovery:** sign in by email code and add a new passkey. **Revocation:** change `OWNER_EMAIL` (all keys stop working) or delete rows in `passkeys`. The tuning panel (P) is GM-only in production; `npm run dev` keeps the free G toggle.

**G2 Live GM controls (extend existing).** Keep invulnerability, flags, ghosting and density. Add: a map selector; start/end a timed **boss encounter** while driving a tagged boss car; a **flight** toggle independent of invulnerability; **weather/time** driven by the existing `SKY_STATES` (`NR.setSky` becomes a broadcast command); start/abort the endurance race. Changes are versioned and broadcast to late joiners, with a snapshot + Undo; temporary effects expire when the owner disconnects. Ghosted buildings become world edits that are previewed and undoable before broadcast.

**G3 Notes and capture (extend existing flags).** The current F-flag notes become private server-stored notes tagged with map, event, server time and position. Add cinematographer mode: free cam and chase cam (building on `camera.ts`), smoothing, HUD toggle, record/stop/export at 1080p30 locally. Players see a recording indicator; notes and IDs never appear in frame.

*GM gate:* every privileged command is denied to player and guest sessions. In a full map: toggle flight, immunity and supercell sky; join mid-event with a second client; undo the sky; disconnect the owner → all clients converge. A 5-min clip exports without the private note visible, and the note matches the event timestamp.

## 04a Credit economy

**Target: 1 hour of active play ≈ $1 off. 100 Credits = $1.00.**

| Activity | Credits | Approx. per hour |
|---|---|---|
| Checkpoint set cleared (~1.5–2 min) | 2 | ~60 |
| Daily Route first clear (once/day) | 15 | — |
| Streak bonus at 3 / 7 / 14 / 30 days | 10 / 25 / 50 / 100 | — |
| Endurance lap | 8 | ~35 when racing |
| Endurance finish (once/day) | 25 | — |
| Weekly event participation / top 3 | 20 / +30 | — |

- A steady sprint player earns ~60–80/hr; a mixed session with Daily + endurance earns ~100/hr.
- **Daily earn cap: 200 Credits (~$2).** Weekly cap: 1,000. Caps limit farming and discount exposure.
- **Redemption:** minimum 500 Credits ($5), and at most 20% off any order (owner can change). One redemption per order.
- **Credits are not cash:** no cash-out, no transfer; they expire after 12 months of inactivity.
- All values live in `tuning.ts` / server config and are re-tuned from beta data.

## 05 Retention

| Horizon | Loop | Status |
|---|---|---|
| First session | First checkpoint set → part → install → see it on the Supra | New (P1, P2) |
| Daily | Daily Route, streak bonuses, rotating sky | **Exists** — move it to the server (P3, P6) and pay out parts |
| Weekly | Scheduled endurance race or owner boss encounter; solo endurance between events | New (P8, G2) |
| Long term | Complete Supra restoration stages, customize, unlock a second garage slot | New |

Out of scope for this upgrade: trading, passive income, resale, rare/seasonal parts, more maps or cars.

**Telemetry (new; none exists today):** first spawn, first set cleared, part installed, total, DMV offer, registration, Daily Route clear, endurance start/finish, event attendance, redemption settled. One pseudonymous key survives guest→license. Activation = first part installed ÷ first-time drivers; D1/D7 by UTC cohort; establish the baseline in beta before setting targets.

## 06 Services and security

**Backend as built (decided 9 Dec 2026; Wix deferred).** Cloudflare Pages Functions (`functions/api`, logic in `server/app.ts`) on the same origin as the game, plus D1 (`migrations/`). Guest session = opaque HttpOnly cookie, sliding 7 days. DMV license = **email one-time code** (6 digits, 10 min, 5 tries, sent via Resend); no passwords. Server-side Credit ledger: append-only, idempotent per `ref`, 200/day cap, interval limits per earn kind; the server decides every amount. A guest's Credits and race bests are claimed into a license exactly once. Leaderboards: licensed drivers only, with plausibility floors.

**Built to migrate.** Everything references our own stable `players.id`; ways to sign in live in `identities(provider, subject)`. Adding Wix later = adding `provider='wix'` rows matched by verified email, either at redeem time (keep email codes) or by switching the DMV to Wix-managed login. The ledger is ours; a store only ever receives a single-use coupon, so changing or adding stores never touches balances.


New services behind the existing static client: **account** (guest + license), **progress** (garage, parts, streaks, leaderboards), **ledger + merchant adapter** (Credits, redemption), **map server** (multiplayer), **GM command service**. Durable records: player, vehicle, part, milestone, guest claim, ledger entry, redemption, race result, world snapshot, GM audit, note.

Security: Secure/HttpOnly/SameSite cookies, origin checks, short-lived map tickets, per-owner authorization, server validation of checkpoints/awards, rate limits on economic actions, an audit log for every grant/debit/GM command, and merchant secrets only in the adapter. The current client domain lock and obfuscation stay as deterrents. They are not security, and no game value may depend on them.

Kill switches: pause redemptions, disable GM, drain a map, freeze leaderboards. Rollback preserves settled balances.

## 07 Phases

| # | Phase | Builds on | Exit |
|---|---|---|---|
| 0 | Baseline | Live build | Phone + desktop recording of the current flow; reference device chosen; frame-time budget measured; decisions in §02 made |
| 1 | Restoration loop | `game.ts`, `crash.ts`, `carModel.ts` | P1, P2 (still local) |
| 2 | Solo endurance | road graph, checkpoints, fuel | P8 solo time trial, local board |
| 3 | Backend + identity | static site → services | P3, P4, P5, P6 |
| 4 | Multiplayer | Rapier client, traffic | M1 gate, endurance 50-car start |
| 5 | GM upgrade | existing GM mode | G1 → G2 → G3, GM gate |
| 6 | Shop (Wix, deferred) | ledger | P7 in merchant test mode; live only on owner approval |
| 7 | Beta & launch | all | End-to-end guest/licensed/GM rehearsal; cohort baseline |

Phases 1–2 need no backend and can ship to the current Cloudflare Pages deploy right away.

## 08 Owner decisions

- **Now:** Credit earn rates per activity and a daily earn cap (needed before Credits have real value); reference phone; first reward part.
- **Decided (9 Dec 2026):** endurance = 3 laps; the final lap goes through the Lincoln Tunnel; no pit stops, gas cans on the racing line instead.
- **Decided (9 Dec 2026):** backend on Cloudflare (Pages Functions + D1); DMV sign-in by email one-time code; guest lifetime 7 days sliding; Wix deferred and migration-ready. **Open:** email sender (Resend proposed) and its DNS records; in-world library look.
- **Before 4:** GM inside or outside the 50 seats; server-driven vs. cosmetic traffic; region and budget.
- **Before 5:** biometric-only vs. PIN fallback; recovery; capture device and retention.
- **Before 6:** merchant, products, Credit→discount rate, max discount per order, refunds, whether guest-earned Credits qualify after licensing, pilot budget.
- **Later:** expand the map beyond midtown (new OSM bake) for a longer endurance course.

## Appendix — Build process

Work in ~5-hour blocks with one acceptance test per block. Keep this PRD, the backlog and a dev log in the repo, and leave a handoff note per block (issue, commit, files, tested result, open decision, next step). Check current AI-tool usage limits at the start of each block; they are not product requirements.
