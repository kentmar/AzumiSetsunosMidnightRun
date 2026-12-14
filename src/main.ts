import * as THREE from 'three';
import * as RAPIER from '@dimforge/rapier3d-compat';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { setCarTemplate } from './carModel';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { TUNING } from './tuning';
import { Input } from './input';
import { TouchControls, IS_TOUCH } from './touch';
import { DmvDesk } from './dmv';
import { OwnerGate } from './owner';
import { Particles } from './particles';
import { Sky, SKY_STATES, dailySkyState, type SkyState } from './sky';
import { localDateKey } from './daily';
import { City, FOG, SPAWN, META, nearestEdgePoint, EDGES, elevationAt } from './city';
import { PlayerVehicle } from './vehicle';
import { CrashSystem } from './crash';
import { ChaseCamera } from './camera';
import { Traffic, ParkedCars } from './traffic';
import { Hud } from './hud';
import { Panel } from './panel';
import { Game } from './game';
import { Minimap } from './minimap';
import { Library } from './library';
import { AudioSystem } from './audio';
import { domainAllowed } from './guard';

// Boot + fixed-timestep (60 Hz) physics loop decoupled from render, with
// interpolation. crash.timeScale drives the slow-mo.

const FIXED_DT = 1 / 60;
const IDLE_INPUT = { throttle: 0, brake: 0, steer: 0, handbrake: false };

async function boot() {
  await RAPIER.init();

  // mobile preset: no MSAA, 1x pixels, lighter rain — bloom hides most of it
  const renderer = new THREE.WebGLRenderer({ antialias: !IS_TOUCH, powerPreference: 'high-performance' });
  renderer.setSize(innerWidth, innerHeight);
  renderer.setPixelRatio(IS_TOUCH ? 1 : Math.min(devicePixelRatio, 1.5));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;
  document.getElementById('app')!.appendChild(renderer.domElement);

  const scene = new THREE.Scene();
  scene.fog = new THREE.FogExp2(FOG.color, FOG.density);

  const world = new RAPIER.World({ x: 0, y: -10.5, z: 0 });

  // wireframe restyle: the procedural hidden-line car IS the look — no glTF,
  // which drops ~2MB of model + Draco decoder from the load
  const input = new Input();
  const hud = new Hud();
  const sky = new Sky(scene, IS_TOUCH ? 0.45 : 1);
  const city = new City(scene, world, RAPIER);
  const library = new Library(scene, world, RAPIER);
  const particles = new Particles(scene);
  const vehicle = new PlayerVehicle(world, scene, RAPIER);
  const chase = new ChaseCamera(world, RAPIER);
  chase.onShot = (c) => hud.setShot(c);

  let game: Game;
  const crash = new CrashSystem(
    world,
    RAPIER,
    scene,
    vehicle,
    particles,
    (s) => hud.flash(s),
    (reason) => game.onTotaled(reason)
  );
  const traffic = new Traffic(world, RAPIER, scene, particles, TUNING.trafficCars);
  const parked = new ParkedCars(world, RAPIER, scene, TUNING.parkedCars);
  game = new Game(scene, city, vehicle, crash, hud, input);
  game.onRespawn = () => chase.snap(vehicle);

  // NYC Public Library DMV desk (email-code license) + server session
  const owner = new OwnerGate(game.wallet);
  const dmv = new DmvDesk(game.wallet, owner);
  hud.onDmv = () => dmv.open();
  library.onDesk = () => { game.arrivedAtDmv(); dmv.open(); }; // Rose Main Reading Room
  void game.wallet.connect();
  const minimap = new Minimap(hud.root, IS_TOUCH);
  minimap.dmv = library.desk.clone();
  game.dmvTarget = library.desk;

  // tonight's weather rotates with the local date (NR.setSky overrides)
  const applySky = (st: SkyState) => {
    sky.setState(st);
    city.setFog(st.fogColor, st.fogDensity);
    hud.setSkyLabel(st.label);
  };
  applySky(dailySkyState(localDateKey()));

  // daily panel click/tap = run today's route; touch drops the coin first,
  // same as the tap-anywhere start
  hud.onDailyTap = () => {
    const key = (code: string) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code }));
    };
    key('KeyD');
  };

  if (IS_TOUCH) {
    hud.setTouchMode();
    const key = (code: string) => {
      window.dispatchEvent(new KeyboardEvent('keydown', { code }));
      window.dispatchEvent(new KeyboardEvent('keyup', { code }));
    };
    new TouchControls(input, () => {
      // tap = start on the attract screen (the DMV screen has its own buttons)
      if (game.state === 'attract' || game.state === 'results') key('Enter');
    });
  }

  hud.setDataStamp(
    `REAL MIDTOWN MANHATTAN 1:1 — MAP DATA © ${META.source.toUpperCase()} — BAKED ${META.baked} (npm run bake to refresh)`
  );

  // hero car: draco-compressed '88 Supra (370KB); wireframe-restyled on load,
  // procedural car remains the fallback if the file is missing
  {
    const draco = new DRACOLoader().setDecoderPath('draco/');
    new GLTFLoader().setDRACOLoader(draco).load(
      'models/supra.glb',
      (gltf) => {
        setCarTemplate(gltf.scene);
        crash.repair(); // rebuilds the visual from the new template
        draco.dispose();
      },
      undefined,
      () => draco.dispose() // keep the procedural car on any load error
    );
  }

  // ---- audio ----
  // Web Audio must be created inside a user gesture; every route into a run
  // goes through a keypress or a tap, so we start it on the first one.
  const audio = new AudioSystem();
  const wakeAudio = () => audio.start();
  for (const code of ['Enter', 'KeyD', 'KeyE', 'Space', 'KeyW', 'ArrowUp']) input.onPress(code, wakeAudio);
  addEventListener('pointerdown', wakeAudio, { once: false });
  crash.onImpact = (dv) => audio.impact(dv);
  hud.onPopup = (text) => {
    if (/CHECKPOINT/.test(text)) audio.blip(760, 0.11);
    else if (/ CR$|CREDIT|COMPLETE/.test(text)) audio.blip(1040, 0.2, 0.11);
  };

  const panel = new Panel(() => {
    vehicle.applyTuning();
    traffic.setDensity(TUNING.trafficCars);
    parked.setDensity(TUNING.parkedCars);
  });
  // the tuning panel changes the car: dev builds, or GM in production
  input.onPress('KeyP', () => { if (import.meta.env.DEV || gmMode) panel.toggle(); });

  // ---- GM mode: collision overlay + map-discrepancy flagging ----
  // G toggles red collider outlines; F drops a flag (with an optional typed
  // note) at the car; hold V to GHOST buildings by driving through them;
  // X copies flags + ghosted buildings as JSON for a bug report.
  let gmMode = false;
  const gmPos = new THREE.Vector3();
  const gmNose = new THREE.Vector3();
  const gmFlags: { x: number; z: number; near: string; t: string; note?: string }[] = (() => {
    try { return JSON.parse(localStorage.getItem('nightrun-gm-flags') ?? '[]'); }
    catch { return []; }
  })();
  const gmGhosts: { i: number; name?: string; x: number; z: number }[] = (() => {
    try { return JSON.parse(localStorage.getItem('nightrun-gm-ghosts') ?? '[]'); }
    catch { return []; }
  })();
  // re-apply previous sessions' deletions so the edited map stays edited
  // (skipped automatically if a re-bake shifted that index to a different building)
  for (const g of gmGhosts) city.ghostIfMatches(g.i, g.name, g.x, g.z);

  // note box for the most recent flag: Enter saves, Esc skips; keystrokes
  // stop-propagate so typing never drives the car
  let noteBox: HTMLInputElement | null = null;
  const openNoteBox = (flag: (typeof gmFlags)[number]) => {
    if (noteBox) return;
    const inp = document.createElement('input');
    inp.placeholder = 'flag note — Enter saves · Esc skips';
    inp.style.cssText = `position:fixed;left:50%;bottom:18%;transform:translateX(-50%);
      width:min(480px,80vw);padding:10px 14px;background:rgba(8,6,14,0.92);
      border:1px solid #58e6ff;border-radius:8px;color:#e8f6ff;z-index:60;outline:none;
      font:14px "Avenir Next","Segoe UI",sans-serif;letter-spacing:1px;
      box-shadow:0 0 24px rgba(88,230,255,0.25);`;
    document.body.appendChild(inp);
    noteBox = inp;
    const close = (save: boolean) => {
      if (save && inp.value.trim()) {
        flag.note = inp.value.trim();
        localStorage.setItem('nightrun-gm-flags', JSON.stringify(gmFlags));
      }
      inp.remove();
      noteBox = null;
    };
    inp.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Enter') close(true);
      else if (e.key === 'Escape') close(false);
    });
    inp.addEventListener('keyup', (e) => e.stopPropagation());
    setTimeout(() => inp.focus(), 30);
  };
  const flagMarkers = new THREE.Group();
  scene.add(flagMarkers);
  const addFlagBeacon = (x: number, z: number) => {
    const m = new THREE.Mesh(
      new THREE.CylinderGeometry(0.45, 0.45, 40, 6, 1, true),
      new THREE.MeshBasicMaterial({
        color: 0xff3344, transparent: true, opacity: 0.45,
        blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      })
    );
    // starts well above roof-of-car height: a beacon you sight, not a column
    // you drive inside and lose the car behind
    m.position.set(x, elevationAt(x, z) + 28, z);
    flagMarkers.add(m);
  };
  for (const f of gmFlags) addFlagBeacon(f.x, f.z);
  const setGm = (on: boolean) => {
    gmMode = on;
    game.setGm(on); // taints the run: no Credits, parts or board times
    city.setDebug(gmMode);
    crash.godMode = gmMode; // invulnerable while surveying
    flagMarkers.visible = true;
    if (gmMode) { crash.repair(); game.fuel = 100; vehicle.fuelEmpty = false; }
    else if (!import.meta.env.DEV && panel.visible) panel.toggle();
    hud.popup(gmMode
      ? 'GM MODE — INVULNERABLE · F FLAG · HOLD V GHOST · X EXPORT · P TUNING'
      : 'GM MODE OFF');
  };
  // GM is owner-only (PRD G1). `npm run dev` keeps the old free toggle; every
  // other build needs the server to open GM after a passkey check. G when
  // signed in as the owner; SHIFT+G signs the owner in by passkey on a new device.
  let gmBusy = false;
  input.onPress('KeyG', () => {
    if (gmMode) {
      setGm(false);
      if (!import.meta.env.DEV) void owner.exit();
      return;
    }
    if (import.meta.env.DEV) { setGm(true); return; }
    if (owner.gmOpen) { setGm(true); return; }
    const shift = input.has('ShiftLeft') || input.has('ShiftRight');
    if (gmBusy || !(owner.isOwner || shift)) return; // players: G does nothing
    gmBusy = true;
    void owner.unlock().then((r) => {
      gmBusy = false;
      if (r === 'open') setGm(true);
      else if (r === 'again') hud.popup('PRESS G AGAIN FOR THE PASSKEY CHECK');
      else if (r === 'denied') hud.popup('GM — OWNER ONLY');
      else if (r === 'unsupported') hud.popup('GM — THIS BROWSER HAS NO PASSKEYS');
    });
  });
  input.onPress('KeyF', () => {
    if (!gmMode || noteBox) return;
    vehicle.worldPosition(gmPos);
    const road = nearestEdgePoint(gmPos);
    const near = EDGES[road.edge].name ?? EDGES[road.edge].cls;
    const flag = {
      x: Math.round(gmPos.x), z: Math.round(gmPos.z),
      near, t: new Date().toISOString().slice(0, 16),
    };
    gmFlags.push(flag);
    localStorage.setItem('nightrun-gm-flags', JSON.stringify(gmFlags));
    addFlagBeacon(flag.x, flag.z);
    hud.popup(`FLAG #${gmFlags.length} — ${near}`.toUpperCase());
    console.log('[GM FLAG]', flag);
    openNoteBox(flag);
  });
  input.onPress('KeyX', () => {
    if (!gmMode) return;
    const report = JSON.stringify({ flags: gmFlags, ghosted: gmGhosts }, null, 2);
    navigator.clipboard?.writeText(report).catch(() => {});
    console.log('[GM REPORT]', report);
    hud.popup(`${gmFlags.length} FLAGS + ${gmGhosts.length} GHOSTS COPIED — PASTE TO CLAUDE`);
  });

  let paused = false;
  const setPaused = (v: boolean) => {
    paused = v;
    hud.showPause(paused);
  };
  // fullscreen map (M / MAP button); sim freezes while it's open
  let mapOpen = false;
  const setMap = (v: boolean) => {
    mapOpen = v;
    minimap.toggleFull(v);
  };
  minimap.requestToggle = () => setMap(!mapOpen);
  input.onPress('KeyM', () => {
    if (game.state === 'running' || mapOpen) setMap(!mapOpen);
  });
  input.onPress('Escape', () => {
    if (mapOpen) setMap(false);
    else setPaused(!paused);
  });
  // any intent-to-play key wakes the game (stray Escape shouldn't strand it)
  for (const code of ['Enter', 'KeyW', 'ArrowUp', 'Space']) {
    input.onPress(code, () => {
      if (paused) setPaused(false);
      if (mapOpen) setMap(false);
    });
  }

  // one-shot cubemap of the storm sky + city for wet-road + car-paint reflections
  // (env-map cube render removed with the wireframe restyle — nothing reflective left)
  sky.update(0.016, SPAWN);

  // post: bloom sells the neon-in-rain look
  const composer = new EffectComposer(renderer);
  composer.addPass(new RenderPass(scene, chase.cam));
  const bloom = new UnrealBloomPass(
    new THREE.Vector2(innerWidth, innerHeight),
    0.38, // strength
    0.45, // radius
    0.78 // threshold
  );
  composer.addPass(bloom);
  composer.addPass(new OutputPass());

  addEventListener('resize', () => {
    renderer.setSize(innerWidth, innerHeight);
    composer.setSize(innerWidth, innerHeight);
    chase.resize();
  });

  // ---- main loop ----
  let last = performance.now();
  let acc = 0;
  let fpsAcc = 0;
  let fpsN = 0;
  let fpsT = 0;
  const camPos = new THREE.Vector3();
  const mapFwd = new THREE.Vector3();

  let lastRender = 0;
  function frame(now: number) {
    requestAnimationFrame(frame);
    // optional render cap (panel: fpsCap); physics still steps at a fixed 60 Hz
    if (TUNING.fpsCap > 0 && now - lastRender < 1000 / TUNING.fpsCap - 0.1) return;
    lastRender = now;
    // floored at 0: rAF's timestamp is when the frame began, so the first frame after
    // a long boot can land *before* `last` (seen at -0.38 s), and a negative step ran
    // the library's DMV hold timer backwards past full, opening the desk on load
    const realDt = Math.max(0, Math.min((now - last) / 1000, 0.1));
    last = now;

    if (mapOpen) {
      vehicle.worldPosition(camPos);
      minimap.renderFull(camPos, vehicle.forwardDir(mapFwd), game.checkpointTarget, game.gasPositions, game.raceLine ?? game.navLine);
      composer.render(); // sim frozen behind the map
      return;
    }
    if (paused || dmv.isOpen) {
      composer.render(); // frozen frame (pause menu or DMV desk)
      return;
    }

    // slow-mo scales the simulation, not the render
    acc += realDt * crash.timeScale;
    let steps = 0;
    while (acc >= FIXED_DT && steps < 5) {
      game.fixedUpdate(FIXED_DT);
      vehicle.update(game.state === 'running' ? input : (IDLE_INPUT as Input), FIXED_DT);
      traffic.fixedUpdate(FIXED_DT, game.simTime, vehicle);
      world.step();
      vehicle.postStep();
      crash.postStep(FIXED_DT);
      crash.postStepDetached();
      acc -= FIXED_DT;
      steps++;
    }
    if (steps === 5) acc = 0; // dropped frames: don't spiral

    crash.update(realDt);
    const alpha = THREE.MathUtils.clamp(acc / FIXED_DT, 0, 1);
    vehicle.syncVisuals(alpha);
    vehicle.emitEffects(particles);
    crash.syncDetached(alpha);
    library.update(realDt, vehicle, crash, hud, game.state === 'running', input.brake);
    traffic.sync(alpha);
    particles.update(realDt * crash.timeScale);

    if (game.state === 'attract') {
      vehicle.worldPosition(camPos);
      chase.showcase(now / 1000, camPos);
    } else {
      chase.resetShowcase();
      chase.update(realDt, vehicle, crash);
    }
    audio.update(realDt, {
      running: game.state === 'running',
      speed: vehicle.speed,
      rpm: vehicle.rpm,
      gear: vehicle.gear,
      throttle: vehicle.throttle01,
      drifting: vehicle.drifting,
      onGround: vehicle.onGround,
      dead: crash.totaled || vehicle.fuelEmpty,
      inTunnel: city.inTunnel(vehicle.currPos),
      timeScale: crash.timeScale,
    });
    sky.update(realDt, chase.cam.position);
    city.update(game.simTime, sky.lightning01, vehicle.currPos);
    game.update(realDt, vehicle);

    vehicle.worldPosition(camPos);

    // GM: hold V and drive through a wall to ghost that building (logged for export)
    if (gmMode && input.has('KeyV') && game.state === 'running') {
      vehicle.forwardDir(mapFwd);
      gmNose.copy(camPos).addScaledVector(mapFwd, 3.2);
      const g = city.ghostBuildingAt(gmNose, 1.6) ?? city.ghostBuildingAt(camPos, 1.2);
      if (g) {
        const rec = { i: g.index, name: g.name, x: Math.round(camPos.x), z: Math.round(camPos.z) };
        gmGhosts.push(rec);
        localStorage.setItem('nightrun-gm-ghosts', JSON.stringify(gmGhosts));
        hud.popup(`GHOSTED ${g.name ?? '#' + g.index}`.toUpperCase());
        console.log('[GM GHOST]', rec);
      }
    }

    minimap.update(
      game.state === 'running',
      camPos,
      vehicle.forwardDir(mapFwd),
      game.checkpointTarget,
      game.gasPositions,
      game.raceLine ?? game.navLine
    );

    fpsAcc += realDt;
    fpsN++;
    fpsT += realDt;
    if (fpsT > 0.5) {
      hud.setFps(fpsN / fpsAcc);
      fpsAcc = 0;
      fpsN = 0;
      fpsT = 0;
    }

    composer.render();
  }
  requestAnimationFrame(frame);

  // debug/inspection handle, dev server only: a production build drops it, so the
  // console can't reach the game, car or race state on the live site
  // NR.setSky('supercell') previews a weather state; NR.setSky() restores today's
  if (import.meta.env.DEV) {
    (window as unknown as Record<string, unknown>).NR = {
      game, vehicle, crash, chase, world, scene, traffic, parked, minimap, city, library, elevationAt, audio, RAPIER,
      sky, daily: game.daily, skyStates: SKY_STATES.map((st) => st.id),
      setSky: (id?: string) => {
        const st = id ? SKY_STATES.find((x) => x.id === id) : dailySkyState(localDateKey());
        if (!st) return `unknown sky: ${SKY_STATES.map((x) => x.id).join(' | ')}`;
        applySky(st);
        return st.id;
      },
    };
  }
}

if (domainAllowed()) boot();
