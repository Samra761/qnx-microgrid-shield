// Gridsentinel: 3D digital twin (Three.js r170).
// Renders the substation, applies the live / simulated relay state and
// handles picking, camera presets and post-processing.

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutlinePass } from 'three/addons/postprocessing/OutlinePass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { CSS2DRenderer, CSS2DObject } from 'three/addons/renderers/CSS2DRenderer.js';
import { createSky, createGridFloor, createDust, createPacketMaterial, createLightCone, createRisingMotes } from './shaders.js';
import { createMaterials, buildPlatform, buildUtility, buildPcc, buildBus, buildHospital, buildEv, buildDer, setGlow } from './models.js';
import { FlowNetwork } from './flow.js';

export const COLORS = {
  cyan: new THREE.Color('#00F0FF'), emerald: new THREE.Color('#10B981'), amber: new THREE.Color('#F59E0B'),
  crimson: new THREE.Color('#EF4444'), violet: new THREE.Color('#8B5CF6'), white: new THREE.Color('#EAFBFF'),
  off: new THREE.Color('#0b1018'),
};

export const PRESETS = {
  overview:  { pos: [-57, 38, 62], target: [-3, 2, -2], label: 'Overview' },
  pcc:       { pos: [-25, 13.5, 21], target: [-8.5, 4, 0.5], label: 'PCC Breaker' },
  hospital:  { pos: [40, 35, 22], target: [9, 14, -13], label: 'Hospital Load' },
  der:       { pos: [54, 26, 32], target: [23, 1.5, -3], label: 'PV + BESS' },
  cinematic: { pos: [-56, 30, 58], target: [4, 4, -2], label: 'Cinematic Orbit', orbit: true },
  lowOrbit:  { pos: [-44, 10, 42], target: [2, 5, -3], label: 'Low orbit', orbit: true },
  // per-asset framings used by click-to-inspect
  utility:   { pos: [-50, 17, 14], target: [-24, 7, -9], label: 'Utility' },
  bus:       { pos: [4, 15, 27], target: [11, 6, 0], label: 'Main bus' },
  ev:        { pos: [24, 13, 36], target: [8, 2.5, 12.5], label: 'EV bay' },
};
// Page camera rail: the hero shot, then one keyframe per "How it works" step
// (normal operation, utility fails, relay trips, hospital on solar + battery, safe reconnection)
export const STORY_KEYS = [
  { pos: [-62, 29, 68], target: [4, 6, -4] },
  { pos: [-46, 20, 40], target: [0, 4, -2] },
  { pos: [-46, 13, 19], target: [-24, 9, -9] },
  { pos: [-21, 10, 15], target: [-8, 4.6, 0] },
  { pos: [42, 29, 24], target: [14, 9, -8] },
  { pos: [-25, 13.5, 21], target: [-8.5, 4, 0.5] },
];
export const ASSET_VIEW = { utility: 'utility', pcc: 'pcc', bus: 'bus', hospital: 'hospital', ev: 'ev', der: 'der' };
// camera preset → the asset whose 3D tag is shown while that view is active
const PRESET_FOCUS = { pcc: 'pcc', hospital: 'hospital', der: 'der', utility: 'utility', bus: 'bus', ev: 'ev' };
export const EXPOSURE = { min: 1.0, max: 1.6, default: 1.25 };
const PCC_POS = new THREE.Vector3(-8, 0.36, 0);

const sgn = (x, dp) => { const a = Math.abs(x).toFixed(dp); return Number(a) === 0 ? a : (x > 0 ? '+' : '−') + a; };
const ease = (t) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
const tmpC = new THREE.Color();

export class Twin {
  constructor(container, { onHover = () => {}, onSelect = () => {}, onFps = () => {} } = {}) {
    this.container = container;
    this.onHover = onHover;
    this.onSelect = onSelect;
    this.onFps = onFps;
    this.reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    this.clock = new THREE.Clock();
    this.t = 0;
    this.state = null;
    this.mood = { sky: COLORS.cyan.clone(), accent: COLORS.violet.clone(), target: COLORS.cyan.clone(), accentTarget: COLORS.violet.clone(), alarm: 0 };
    this.breakerOpen = 0;
    this.events = { trip: -10, lockout: -10, reclose: -10, pccArc: -10 };
    this.shake = 0;
    this.shakeOffset = new THREE.Vector3();
    this.lastOpenState = false;
    this.shockAge = 99;
    this.timeScale = 1;
    this.slowUntil = 0;
    this.holo = null;
    this.holoAmt = 0;
    this.storyPos = new THREE.CatmullRomCurve3(STORY_KEYS.map((k) => new THREE.Vector3(...k.pos)), false, 'centripetal');
    this.storyTgt = new THREE.CatmullRomCurve3(STORY_KEYS.map((k) => new THREE.Vector3(...k.target)), false, 'centripetal');
    this.waves = [];
    this.waveTimer = 0;
    this.tween = null;
    this.hovered = null;
    this.fps = { frames: 0, acc: 0, low: 0 };
    this.lastScreen = 0;
    this.lastLabels = 0;
    this.viewOff = { x: 0, y: 0, tx: 0, ty: 0 };   // projection-centre shift into the free HUD area
    this.focusLabel = null;      // asset tag shown for the current camera focus / demo stage
    this.labelsAll = false;      // "show all 3D tags" (Controls drawer)
    this.labelKey = '';

    this.initRenderer();
    this.initScene();
    this.initPost();
    this.buildWorld();
    this.initPicking();
    this.resize();
    this.flyTo('overview', 0);
    window.addEventListener('resize', () => this.resize());
    document.addEventListener('visibilitychange', () => { this.clock.getDelta(); });
    this.renderer.setAnimationLoop(() => this.frame());
  }

  // -------------------------------------------------------------------------
  initRenderer() {
    const r = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    // sharp on high-DPI screens; trackFps() lowers it only while frames are actually dropping
    this.maxPixelRatio = Math.min(window.devicePixelRatio || 1, 2);
    this.pixelRatio = this.maxPixelRatio;
    r.setPixelRatio(this.pixelRatio);
    r.toneMapping = THREE.ACESFilmicToneMapping;
    r.toneMappingExposure = EXPOSURE.default;          // adjustable from the Controls drawer
    r.shadowMap.enabled = true;
    r.shadowMap.type = THREE.PCFSoftShadowMap;
    r.shadowMap.autoUpdate = false;          // static yard: re-render shadows only when the breaker moves
    r.shadowMap.needsUpdate = true;
    r.domElement.className = 'twin-canvas';
    this.container.appendChild(r.domElement);
    this.renderer = r;
    this.labels = new CSS2DRenderer();
    this.labels.domElement.className = 'twin-labels';
    this.container.appendChild(this.labels.domElement);
  }

  initScene() {
    const scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x0a1426, 0.0052);      // lighter, thinner haze so distant assets keep their contrast
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.envTex = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
    scene.environment = this.envTex;
    scene.environmentIntensity = 1.35;     // studio-style image-based fill for every PBR surface
    this.scene = scene;

    this.camera = new THREE.PerspectiveCamera(38, 1, 0.5, 1500);
    this.controls = new OrbitControls(this.camera, this.renderer.domElement);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.06;
    this.controls.minDistance = 8;
    this.controls.maxDistance = 150;
    this.controls.maxPolarAngle = 1.46;
    this.controls.autoRotateSpeed = 0.55;
    this.controls.addEventListener('start', () => { this.tween = null; });

    // ---- studio lighting -------------------------------------------------
    // sky / ground fill: cool sky-blue from above, slate bounce from the deck
    this.hemi = new THREE.HemisphereLight(0x38bdf8, 0x1e293b, 1.1);
    scene.add(this.hemi);
    // crisp cool-white key light with soft shadows
    const key = new THREE.DirectionalLight(0xeef6ff, 2.2);
    key.position.set(-35, 60, 30);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    const sc = key.shadow.camera;
    sc.left = -48; sc.right = 48; sc.top = 40; sc.bottom = -40; sc.near = 10; sc.far = 140;
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.02;
    scene.add(key);
    this.keyLight = key;
    // soft front fill from the default camera side, so faces turned away from the key do not go black
    const fill = new THREE.DirectionalLight(0xcfe3ff, 0.45);
    fill.position.set(-60, 22, 70);
    scene.add(fill);
    // violet rim separates silhouettes from the sky
    const rim = new THREE.DirectionalLight(0x8b7cff, 0.55);
    rim.position.set(40, 25, -40);
    scene.add(rim);

    this.pccLight = new THREE.PointLight(0x10b981, 60, 24, 2);
    this.pccLight.position.set(-8, 7.5, 1.5);
    scene.add(this.pccLight);
    this.hospLight = new THREE.PointLight(0x00f0ff, 45, 30, 2);
    this.hospLight.position.set(8, 6, -6);
    scene.add(this.hospLight);
    this.invLight = new THREE.PointLight(0x8b5cf6, 0, 26, 2);
    this.invLight.position.set(23, 5, 3.4);
    scene.add(this.invLight);
    this.arcLight = new THREE.PointLight(0xef4444, 0, 40, 2);
    scene.add(this.arcLight);

    const sky = createSky(); scene.add(sky.mesh); this.sky = sky;
    const floor = createGridFloor(); scene.add(floor.mesh); this.floor = floor;
    const dust = createDust(this.reduceMotion ? 400 : 1400); scene.add(dust.mesh); this.dust = dust;
  }

  initPost() {
    const size = new THREE.Vector2(1, 1);
    // multisampled HDR target: the renderer's own antialias does not apply inside the composer
    const msaa = 0;                                   // multisampled HDR targets render black on some GPUs (SwiftShader); sharpness comes from the adaptive pixel ratio
    this.composer = new EffectComposer(this.renderer, new THREE.WebGLRenderTarget(1, 1, { type: THREE.HalfFloatType, samples: msaa }));
    this.composer.addPass(new RenderPass(this.scene, this.camera));
    this.outline = new OutlinePass(size, this.scene, this.camera);
    this.outline.edgeStrength = 4.0;
    this.outline.edgeGlow = 0.7;
    this.outline.edgeThickness = 1.6;
    this.outline.pulsePeriod = 2.4;
    this.outline.visibleEdgeColor.set('#00F0FF');
    this.outline.hiddenEdgeColor.set('#0a3a52');
    this.outline.enabled = false;            // only pay for the outline pass while something is selected
    this.composer.addPass(this.outline);
    // Bloom thresholds the linear HDR frame (before tone mapping / exposure), so
    // with studio lighting the threshold sits above lit metal: only emissive
    // conductors, rings and beacons glow, and close-ups no longer white out.
    this.bloom = new UnrealBloomPass(size, 0.6, 0.42, 0.98);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
  }

  // -------------------------------------------------------------------------
  buildWorld() {
    const M = createMaterials();
    this.M = M;
    this.brightenMaterials(M);
    const platform = buildPlatform(M);
    this.scene.add(platform.group);
    this.platform = platform;
    this.brightenDeck(platform.group);

    const assets = {
      utility: buildUtility(M), pcc: buildPcc(M), bus: buildBus(M),
      hospital: buildHospital(M), ev: buildEv(M), der: buildDer(M),
    };
    this.assets = assets;
    this.pickables = [];
    for (const [id, a] of Object.entries(assets)) {
      a.group.userData.asset = id;
      a.group.traverse((o) => {
        if (o.isMesh || o.isInstancedMesh) {
          o.userData.asset = id;
          this.pickables.push(o);
        }
      });
      this.scene.add(a.group);
    }

    // PBR reflections: explicit PMREM map so each surface sets its own strength
    this.reflectScale = 0.62;
    this.reflective = new Set();
    this.scene.traverse((o) => {
      const mats = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
      for (const m of mats) if (m && m.userData && m.userData.reflect) this.reflective.add(m);
    });
    for (const m of this.reflective) { m.envMap = this.envTex; m.envMapIntensity = m.userData.reflect * this.reflectScale; m.needsUpdate = true; }
    // the tower's curtain wall is a near-mirror: at close range it reflected the
    // studio environment's light panels and bloomed to white. Keep it tinted glass.
    const hg = assets.hospital.parts.glassMat;
    hg.envMapIntensity = 0.16; hg.roughness = 0.2; hg.color.set(0x0c1a2e);

    // flow network
    const flow = new FlowNetwork(this.scene);
    const U = assets.utility.parts;
    U.conductorCurves.forEach((c, i) => {
      const path = new THREE.CurvePath();
      path.add(c.incoming); path.add(c.drop);
      flow.add(`grid${i}`, path, { density: 0.3, size: 1.6, sheath: 0.17 });
    });
    const conduitMats = {};
    const poly = (pts) => {
      const p = new THREE.CurvePath();
      for (let i = 0; i < pts.length - 1; i++) p.add(new THREE.LineCurve3(new THREE.Vector3(...pts[i]), new THREE.Vector3(...pts[i + 1])));
      return p;
    };
    const lv = U.lvOut;
    const addConduit = (id, pts, opts = {}) => {
      conduitMats[id] = M.conduit.clone();
      flow.add(id, poly(pts), { density: 1.0, size: 1.5, conduitMat: conduitMats[id], radius: opts.radius ?? 0.1 });
    };
    addConduit('xfmr-pcc', [[lv.x, lv.y, lv.z], [-13, lv.y, lv.z], [-13, 5.78, lv.z], [-13, 5.78, 0], [-9.75, 5.78, 0]]);
    addConduit('pcc-bus', [[-6.95, 5.45, 0], [-4.6, 5.45, 0], [-3, 6.2, 0]]);
    flow.add('bus-west', poly([[-3, 6.2, 0], [12, 6.2, 0]]), { density: 0.8, size: 1.8, sheath: 0.62 });
    flow.add('bus-east', poly([[23, 6.2, 0], [8, 6.2, 0]]), { density: 0.8, size: 1.8, sheath: 0.5 });
    addConduit('bus-hosp', [[8, 6.2, 0], [8, 6.2, -4.6], [8, 4.0, -7.4], [8, 3.4, -8.75]]);
    addConduit('bus-ev', [[12, 6.2, 0], [12, 6.2, 6.2], [12, 5.35, 9.9]]);
    addConduit('pv-inv', [[24.2, 0.55, -8.2], [24.2, 0.55, 1.6], [23.2, 0.95, 2.6]], { radius: 0.09 });
    addConduit('bess-inv', [[23.4, 0.55, 7.4], [23.4, 0.55, 4.7], [23.1, 0.95, 4.3]], { radius: 0.09 });
    addConduit('inv-bus', [[23, 3.7, 3.4], [23, 6.2, 3.4], [23, 6.2, 0.45]]);
    flow.build();
    this.flow = flow;
    this.conduitMats = conduitMats;

    // volumetric light cones over the life-safety helipad, PCC switchgear and BESS
    this.cones = {
      hospital: createLightCone({ top: new THREE.Vector3(8, 33.5, -14.5), height: 10.1, rTop: 0.35, rBottom: 3.5, color: '#10B981', intensity: 1 }),
      pcc: createLightCone({ top: new THREE.Vector3(-8, 14.5, 0.4), height: 14.1, rTop: 0.4, rBottom: 3.7, color: '#10B981', intensity: 0.9 }),
      bess: createLightCone({ top: new THREE.Vector3(23.2, 12.5, 10.5), height: 12.1, rTop: 0.5, rBottom: 5.4, color: '#8B5CF6', intensity: 0.8 }),
    };
    Object.values(this.cones).forEach((c) => this.scene.add(c.group));

    // rising atmospheric energy motes over live equipment
    this.motes = createRisingMotes([
      { x: 8, z: -14.5, y: 23.6, r: 3.0, h: 8, n: 70 },
      { x: 10, z: 0, y: 6.5, r: 7.0, h: 6, n: 90 },
      { x: -8, z: 0, y: 6.6, r: 2.6, h: 6, n: 45 },
      { x: 23, z: 3.4, y: 3.6, r: 1.6, h: 7, n: 55 },
      { x: 23.2, z: 10.5, y: 3.1, r: 4.2, h: 6, n: 60 },
      { x: 8, z: 13, y: 5.4, r: 6.0, h: 4, n: 40 },
    ]);
    this.scene.add(this.motes.mesh);

    // crimson shockwave ring across the substation deck (fault trip)
    const shockMat = new THREE.MeshBasicMaterial({ color: COLORS.crimson.clone().multiplyScalar(2.4), transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide });
    this.shockRing = new THREE.Mesh(new THREE.RingGeometry(0.86, 1.0, 160), shockMat);
    this.shockRing.rotation.x = -Math.PI / 2;
    this.shockRing.position.set(PCC_POS.x, 0.47, PCC_POS.z);
    this.shockRing.visible = false;
    this.scene.add(this.shockRing);

    // vacuum-interrupter plasma arcs (one per pole) + arc light
    this.contactArcs = [];
    const plasma = new THREE.LineBasicMaterial({ color: new THREE.Color('#E9D5FF').multiplyScalar(7), transparent: true });
    const plasmaHalo = new THREE.LineBasicMaterial({ color: new THREE.Color('#EF4444').multiplyScalar(4), transparent: true, opacity: 0.8 });
    for (let i = 0; i < 6; i++) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(16 * 3), 3));
      const line = new THREE.Line(g, i < 3 ? plasma : plasmaHalo);
      line.visible = false;
      line.frustumCulled = false;
      this.scene.add(line);
      this.contactArcs.push(line);
    }
    const blobMat = new THREE.MeshBasicMaterial({ color: new THREE.Color('#C4B5FD').multiplyScalar(5), transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending });
    this.contactBlobs = [0, 1, 2].map(() => { const m = new THREE.Mesh(new THREE.SphereGeometry(0.28, 14, 10), blobMat); m.visible = false; this.scene.add(m); return m; });
    this.pccArcLight = new THREE.PointLight(0xc4b5fd, 0, 30, 2);
    this.pccArcLight.position.set(PCC_POS.x, 5.6, PCC_POS.z);
    this.scene.add(this.pccArcLight);

    this.buildClouds();
    this.buildAccentLights();

    // labels (clickable: fly to the asset and open the inspector)
    this.labelObjs = [];
    const mk = (id, pos) => {
      const div = document.createElement('div');
      div.className = 'twin-label';        // hidden until hovered, selected or focused (see updateLabelVisibility)
      div.dataset.asset = id;
      div.setAttribute('role', 'button');
      div.tabIndex = 0;
      div.addEventListener('pointerdown', (e) => e.stopPropagation());
      const activate = (e) => { e.stopPropagation(); this.select(id); const r = div.getBoundingClientRect(); this.onSelect(id, r.right, r.top); };
      div.addEventListener('click', activate);
      div.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(e); } });
      div.addEventListener('pointerenter', () => this.setHover(id));
      div.addEventListener('pointerleave', (e) => {
        if (e.relatedTarget !== this.renderer.domElement) this.pointer = null;
        this.setHover(null);
      });
      const obj = new CSS2DObject(div);
      obj.position.set(...pos);
      this.scene.add(obj);
      this.labelObjs.push(obj);
      return div;
    };
    this.labelEls = {
      utility: mk('utility', [-23.5, 18.5, -9]),
      pcc: mk('pcc', [-8, 8.6, 0]),
      bus: mk('bus', [15, 8.6, 0]),
      hospital: mk('hospital', [13.5, 19, -9.5]),
      ev: mk('ev', [8, 7.0, 13]),
      der: mk('der', [23.2, 5.6, 10.5]),
    };

    // fault arc + sparks
    this.arcLines = [];
    const arcMat = new THREE.LineBasicMaterial({ color: new THREE.Color('#EF4444').multiplyScalar(6), transparent: true });
    for (let i = 0; i < 4; i++) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(24 * 3), 3));
      const line = new THREE.Line(g, i === 0 ? arcMat : arcMat.clone());
      line.visible = false;
      line.frustumCulled = false;
      this.scene.add(line);
      this.arcLines.push(line);
    }
    const flashMat = new THREE.MeshBasicMaterial({ color: new THREE.Color('#EF4444').multiplyScalar(2.6), transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending });
    this.arcFlash = new THREE.Mesh(new THREE.SphereGeometry(1, 20, 16), flashMat);
    this.arcFlash.position.copy(U.arcPoint);
    this.scene.add(this.arcFlash);

    const n = 160;
    const sg = new THREE.BufferGeometry();
    sg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    sg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    sg.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(n), 1));
    this.sparks = new THREE.Points(sg, createPacketMaterial());
    this.sparks.frustumCulled = false;
    this.sparkState = Array.from({ length: n }, () => ({ p: new THREE.Vector3(), v: new THREE.Vector3(), life: 0, max: 1, c: new THREE.Color() }));
    this.scene.add(this.sparks);

    // grid-forming wave rings
    for (let i = 0; i < 6; i++) {
      const m = new THREE.MeshBasicMaterial({ color: COLORS.violet.clone(), transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending });
      const ring = new THREE.Mesh(new THREE.RingGeometry(0.92, 1.0, 96), m);
      ring.rotation.x = -Math.PI / 2;
      ring.position.set(23, 0.5, 3.4);
      ring.visible = false;
      this.scene.add(ring);
      this.waves.push({ mesh: ring, age: 99 });
    }
  }

  // -------------------------------------------------------------------------
  initPicking() {
    this.ray = new THREE.Raycaster();
    this.ndc = new THREE.Vector2();
    this.pointer = null;
    const el = this.renderer.domElement;
    let down = null;
    el.addEventListener('pointermove', (e) => { this.pointer = { x: e.clientX, y: e.clientY }; });
    el.addEventListener('pointerleave', (e) => {
      if (e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('.twin-label')) return;   // moved onto the asset's own tag
      this.pointer = null; this.setHover(null);
    });
    el.addEventListener('pointerdown', (e) => { down = { x: e.clientX, y: e.clientY }; });
    el.addEventListener('pointerup', (e) => {
      if (!down || Math.hypot(e.clientX - down.x, e.clientY - down.y) > 6) return;
      const id = this.pick(e.clientX, e.clientY);
      this.select(id || null, !!id);
      this.onSelect(id, e.clientX, e.clientY);
    });
  }

  pick(x, y) {
    const rect = this.renderer.domElement.getBoundingClientRect();
    this.ndc.set(((x - rect.left) / rect.width) * 2 - 1, -((y - rect.top) / rect.height) * 2 + 1);
    this.ray.setFromCamera(this.ndc, this.camera);
    const hit = this.ray.intersectObjects(this.pickables, false)[0];
    return hit ? hit.object.userData.asset : null;
  }

  // Select an asset: outline it and fly the camera to its framing.
  select(id, fly = true) {
    this.selected = id;
    this.updateLabelVisibility();
    this.outline.selectedObjects = id ? [this.assets[id].group] : [];
    this.outline.enabled = !!id;
    if (id && fly && ASSET_VIEW[id]) this.flyTo(ASSET_VIEW[id], 1.4);
  }

  setHover(id) {
    if (id === this.hovered) return;
    this.hovered = id;
    this.renderer.domElement.style.cursor = id ? 'pointer' : 'grab';
    const show = id || this.selected;
    this.outline.selectedObjects = show ? [this.assets[show].group] : [];
    this.outline.enabled = !!show;
    Object.entries(this.labelEls).forEach(([k, el]) => el.classList.toggle('hot', k === id));
    this.updateLabelVisibility();
    this.onHover(id);
  }

  // -------------------------------------------------------------------------
  flyTo(name, duration = 1.6) {
    const p = PRESETS[name];
    if (!p) return;
    this.setFocusLabel(PRESET_FOCUS[name] || null);
    this.controls.autoRotate = !!p.orbit && !this.reduceMotion;
    const target = new THREE.Vector3(...p.target);
    // portrait / narrow screens: back the camera off so the whole asset fits
    const fit = this.camera.aspect < 1.25 ? Math.min(2.3, Math.pow(1.25 / this.camera.aspect, 0.85)) : 1;
    const pos = new THREE.Vector3(...p.pos).sub(target).multiplyScalar(fit).add(target);
    const to = { pos, target };
    if (!duration) {
      this.camera.position.copy(to.pos);
      this.controls.target.copy(to.target);
      this.controls.update();
      return;
    }
    this.tween = { from: { pos: this.camera.position.clone(), target: this.controls.target.clone() }, to, start: performance.now(), dur: duration * 1000 };
  }

  // ---- scroll story / sandbox API ------------------------------------------
  // u in [0, 1] along the chapter rail (keyframe i sits at u = i / 4)
  // mix < 1 blends from the pose captured by beginStoryBlend() onto the rail, so the
  // camera can join the scroll story from anywhere without a jump
  setStoryPose(u, mix = 1) {
    this.tween = null;
    this.controls.autoRotate = false;
    const k = Math.max(0, Math.min(1, u));
    const drift = this.reduceMotion ? 0 : 0.6;
    const pos = this.storyPos.getPoint(k);
    pos.x += Math.sin(this.t * 0.21) * drift;
    pos.y += Math.sin(this.t * 0.17) * drift * 0.5;
    const tgt = this.storyTgt.getPoint(k);
    if (mix < 1 && this.blendFrom) {
      pos.lerpVectors(this.blendFrom.pos, pos, mix);
      tgt.lerpVectors(this.blendFrom.target, tgt, mix);
    }
    this.camera.position.copy(pos);
    this.controls.target.copy(tgt);
  }
  beginStoryBlend() { this.blendFrom = { pos: this.camera.position.clone(), target: this.controls.target.clone() }; }

  setControlsEnabled(on) { this.controls.enabled = on; }
  // On a scrolling page the mouse wheel must scroll the page, so zoom is off by default
  setZoomEnabled(on) { this.controls.enableZoom = on; }
  zoomBy(factor) {
    const c = this.controls; const off = this.camera.position.clone().sub(c.target);
    const len = Math.max(c.minDistance || 6, Math.min(c.maxDistance || 220, off.length() * factor));
    this.tween = null; this.controls.autoRotate = false;
    this.camera.position.copy(c.target).add(off.setLength(len));
  }
  // Skip rendering while the twin is fully covered by solid page sections
  setPaused(on) { this.paused = !!on; if (!on) this.clock.getDelta(); }

  flyToPose(pos, target, duration = 1.2) {
    this.controls.autoRotate = false;
    this.tween = { from: { pos: this.camera.position.clone(), target: this.controls.target.clone() },
      to: { pos: pos.clone(), target: target.clone() }, start: performance.now(), dur: duration * 1000 };
  }

  // time dilation for the trip VFX (does not slow the relay model)
  slowMo(scale = 0.3, seconds = 0.8) {
    if (this.reduceMotion) return;
    this.timeScale = scale;
    this.slowUntil = performance.now() + seconds * 1000;
  }

  // x-ray hologram of the PCC switchgear (story chapter 2)
  setHologram(amount) { this.holoTarget = Math.max(0, Math.min(1, amount)); }

  updateHologram(dt) {
    const target = this.holoTarget || 0;
    this.holoAmt += (target - this.holoAmt) * Math.min(1, dt * 3);
    if (this.holoAmt < 0.01 && !this.holo) return;
    if (!this.holo) {
      const mat = new THREE.LineBasicMaterial({ color: new THREE.Color('#00F0FF').multiplyScalar(2.2), transparent: true, opacity: 0, depthWrite: false, blending: THREE.AdditiveBlending });
      const lines = [];
      this.assets.pcc.group.traverse((o) => {
        if (!o.isMesh || !o.geometry) return;
        const l = new THREE.LineSegments(new THREE.EdgesGeometry(o.geometry, 25), mat);
        l.raycast = () => {};
        l.renderOrder = 6;
        lines.push([o, l]);
      });
      lines.forEach(([o, l]) => o.add(l));
      const scanMat = new THREE.MeshBasicMaterial({ color: new THREE.Color('#00F0FF').multiplyScalar(1.6), transparent: true, opacity: 0, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending });
      const scan = new THREE.Mesh(new THREE.RingGeometry(3.2, 3.35, 96), scanMat);
      scan.rotation.x = -Math.PI / 2;
      scan.position.set(PCC_POS.x, 1, PCC_POS.z);
      scan.raycast = () => {};
      this.scene.add(scan);
      this.holo = { mat, scan, scanMat };
    }
    const a = this.holoAmt;
    this.holo.mat.opacity = a * 0.9;
    this.holo.scanMat.opacity = a * 0.7;
    this.holo.scan.position.y = 0.6 + ((this.t * 0.45) % 1) * 7.5;
    this.holo.scan.visible = a > 0.01;
  }

  // drifting cloud shadows over the PV yard (opacity follows lost irradiance)
  buildClouds() {
    const c = document.createElement('canvas'); c.width = c.height = 128;
    const g = c.getContext('2d');
    const grd = g.createRadialGradient(64, 64, 4, 64, 64, 62);
    grd.addColorStop(0, 'rgba(10,12,20,0.95)'); grd.addColorStop(0.55, 'rgba(10,12,20,0.55)'); grd.addColorStop(1, 'rgba(10,12,20,0)');
    g.fillStyle = grd; g.fillRect(0, 0, 128, 128);
    const tex = new THREE.CanvasTexture(c);
    this.clouds = [0, 1, 2, 3].map((i) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(9 + i * 2, 6 + i), new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0, depthWrite: false }));
      m.rotation.x = -Math.PI / 2;
      m.position.set(14 + i * 3.2, 7.5 + i * 0.6, -21 + (i % 2) * 5);
      m.raycast = () => {};
      m.userData.phase = i * 1.7;
      this.scene.add(m);
      return m;
    });
    this.cloudAmt = 0;
  }

  scaleLabels() {
    if (!this.labelObjs) return;
    const cam = this.camera.position;
    for (const o of this.labelObjs) {
      const s = Math.max(0.62, Math.min(1.25, 46 / cam.distanceTo(o.position)));
      o.element.style.scale = s.toFixed(3);
    }
  }

  setAutoOrbit(on) { this.controls.autoRotate = on && !this.reduceMotion; }

  // ---- brightness / labels API ----------------------------------------------
  setExposure(v) {
    const x = Math.max(EXPOSURE.min, Math.min(EXPOSURE.max, Number(v) || EXPOSURE.default));
    this.renderer.toneMappingExposure = x;
    return x;
  }

  // Show one asset's 3D tag (camera focus / active demo stage); null hides it.
  setFocusLabel(id) {
    this.focusLabel = id && this.labelEls && this.labelEls[id] ? id : null;
    this.updateLabelVisibility();
  }

  setLabelsAll(on) {
    this.labelsAll = !!on;
    this.updateLabelVisibility();
  }

  updateLabelVisibility() {
    if (!this.labelEls) return;
    const show = new Set([this.hovered, this.selected, this.focusLabel].filter(Boolean));
    const key = this.labelsAll ? 'all' : [...show].sort().join(',');
    if (key === this.labelKey) return;
    this.labelKey = key;
    for (const [k, el] of Object.entries(this.labelEls)) {
      el.classList.toggle('show', this.labelsAll || show.has(k));
      el.classList.toggle('focus', k === this.focusLabel || k === this.selected);
    }
  }

  // ---- materials + local lights ---------------------------------------------
  // Lift the dark slate albedos so transformer fins, pylon lattice, PV glass
  // and the parked EVs read as crisp silhouettes against the deck.
  brightenMaterials(M) {
    M.platform.color.set(0x1e293b);
    M.platform.roughness = 0.7;
    M.concrete.color.set(0x334155);
    M.steelDark.color.set(0x2a3448);
    M.steel.color.set(0x56627a);
    M.rubber.color.set(0x151a22);
    // satin, not polished: anisotropic GGX on thin mullions / fins made tiny
    // specular hot spots (>> 1.0 HDR) that bloom smeared into a white veil
    M.steelLight.roughness = 0.42; M.steelLight.anisotropy = 0;
    M.steel.roughness = 0.38; M.steel.anisotropy = 0.3;
    for (const m of [M.steelLight, M.steel]) m.needsUpdate = true;
  }

  // Substation deck: #1e293b → #2a3950 with a subtle tile grid, less mirror-like
  brightenDeck(group) {
    let top = null;
    group.traverse((o) => { if (o.isMesh && o.material && o.material.map && !top) top = o; });
    if (!top) return;
    const c = document.createElement('canvas'); c.width = 1024; c.height = 704;
    const g = c.getContext('2d');
    g.fillStyle = '#2a3950'; g.fillRect(0, 0, c.width, c.height);
    for (let i = 0; i < 2400; i++) {                                   // brushed concrete speckle
      g.fillStyle = `rgba(255,255,255,${(Math.random() * 0.035).toFixed(3)})`;
      g.fillRect(Math.random() * c.width, Math.random() * c.height, 30 + Math.random() * 30, 1);
    }
    g.strokeStyle = 'rgba(186,214,255,0.26)'; g.lineWidth = 4;        // 64 px tiles (thick enough to survive mipmapping)
    for (let x = 0; x <= c.width; x += 64) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, c.height); g.stroke(); }
    for (let y = 0; y <= c.height; y += 64) { g.beginPath(); g.moveTo(0, y); g.lineTo(c.width, y); g.stroke(); }
    g.strokeStyle = 'rgba(125,211,252,0.38)'; g.lineWidth = 6;        // every 4th line a little brighter
    for (let x = 0; x <= c.width; x += 256) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, c.height); g.stroke(); }
    for (let y = 0; y <= c.height; y += 256) { g.beginPath(); g.moveTo(0, y); g.lineTo(c.width, y); g.stroke(); }
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    const old = top.material.map;
    if (old) { tex.wrapS = old.wrapS; tex.wrapT = old.wrapT; tex.repeat.copy(old.repeat); tex.offset.copy(old.offset); old.dispose(); }
    const m = top.material;
    m.map = tex;
    m.color.set(0xffffff);                 // albedo now comes from the texture alone
    m.metalness = 0.12;
    m.roughness = 0.72;                    // matte concrete: no sheen washing out the grid
    if ('clearcoat' in m) { m.clearcoat = 0.08; m.clearcoatRoughness = 0.5; }
    m.envMapIntensity = 0.18;
    m.needsUpdate = true;
  }

  // Soft spot lights over each area of the yard, placed from the asset bounds
  // so they follow the models. Intensity scales with distance² (physical units).
  buildAccentLights() {
    const box = new THREE.Box3(); const c = new THREE.Vector3(); const s = new THREE.Vector3();
    const spot = (name, color, center, height, angle, strength) => {
      const l = new THREE.SpotLight(color, 1, 0, angle, 0.85, 2);
      l.position.set(center.x, center.y + height, center.z + height * 0.25);
      l.target.position.copy(center);
      l.intensity = strength * l.position.distanceTo(center) ** 2;
      l.userData.base = l.intensity;
      l.name = name;
      this.scene.add(l, l.target);
      return l;
    };
    const boundsOf = (obj) => { box.setFromObject(obj); box.getCenter(c); box.getSize(s); return { center: c.clone(), size: s.clone(), top: box.max.y }; };
    const A = this.assets;
    const U = boundsOf(A.utility.group);
    const H = boundsOf(A.hospital.group);
    const D = boundsOf(A.der.group);
    const E = boundsOf(A.ev.group);
    const lv = A.utility.parts.lvOut;                                  // transformer low-voltage bushing
    const xfmr = new THREE.Vector3(lv.x, 1.5, lv.z);
    this.accents = {
      deck: spot('deck', 0xeef6ff, new THREE.Vector3(0, 0.4, 0), 34, 0.8, 0.3),
      transformer: spot('transformer', 0xfff1dc, xfmr, 14, 0.5, 0.5),
      hospital: spot('hospital', 0xe0f2fe, new THREE.Vector3(H.center.x, H.size.y * 0.35, H.center.z), H.top + 6, 0.45, 0.7),
      pv: spot('pv', 0xfff7e0, new THREE.Vector3(D.center.x, 0.6, D.center.z), 16, 0.7, 0.55),
      ev: spot('ev', 0xd6faff, new THREE.Vector3(E.center.x, 0.6, E.center.z), 14, 0.65, 0.6),
    };
    // a cool kicker on the lattice pylon so its silhouette reads against the sky
    const pylon = new THREE.PointLight(0x9cc9ff, 1, 0, 2);
    pylon.position.set(U.center.x + 6, U.top * 0.7, U.center.z + 8);
    pylon.intensity = 0.8 * 14 * 14;
    this.scene.add(pylon);
  }

  // Put the projection centre in the middle of the screen area that the HUD
  // leaves free ({x0, y0, x1, y1} in CSS px), so the focused asset is never
  // hidden behind a dock, the synchroscope or the walkthrough banner.
  // Frame the scene inside a screen rectangle: shift it there and, if the rectangle is
  // smaller than the screen, scale the whole picture down so nothing is cut off.
  // fit: 'height' (background shots: may overflow sideways) | 'both' (a window: fits fully)
  setFocusRect(r, fit = 'height') {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    const o = this.viewOff;
    if (!r) { o.tx = 0; o.ty = 0; o.ts = 1; return; }
    const rw = Math.max(1, r.x1 - r.x0); const rh = Math.max(1, r.y1 - r.y0);
    const ts = Math.max(0.45, Math.min(1, fit === 'both' ? Math.min(rw / w, rh / h) * 1.04 : (rh / h) * 1.06));
    o.ts = ts;
    o.tx = w / 2 - (r.x0 + r.x1) / 2;
    o.ty = h / 2 - (r.y0 + r.y1) / 2;
  }

  applyViewOffset(dt) {
    const o = this.viewOff;
    if (o.s === undefined) { o.s = 1; o.ts = o.ts ?? 1; }
    const k = dt === null ? 1 : Math.min(1, dt * 4);
    const nx = o.x + (o.tx - o.x) * k; const ny = o.y + (o.ty - o.y) * k; const ns = o.s + (o.ts - o.s) * k;
    if (dt !== null && Math.abs(nx - o.x) < 0.05 && Math.abs(ny - o.y) < 0.05 && Math.abs(ns - o.s) < 0.0002 && this.camera.view) return;
    o.x = nx; o.y = ny; o.s = ns;
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera.zoom = ns;                       // < 1 pulls the whole picture back to fit the rectangle
    this.camera.setViewOffset(w, h, o.x, o.y, w, h);   // (also updates the projection matrix)
  }

  resize() {
    const w = this.container.clientWidth || window.innerWidth;
    const h = this.container.clientHeight || window.innerHeight;
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    this.applyViewOffset(null);
    this.renderer.setSize(w, h, false);
    this.composer.setPixelRatio(this.renderer.getPixelRatio());
    this.composer.setSize(w, h);
    this.labels.setSize(w, h);
  }

  // -------------------------------------------------------------------------
  // External API
  setState(d, flow, settings) { this.state = { d, flow, s: settings }; }

  trigger(kind) {
    this.events[kind] = this.t;
    if (kind === 'trip') {
      this.floor.uniforms.uPulse.value = 1;
      this.floor.uniforms.uShockCenter.value.set(PCC_POS.x, PCC_POS.z);
      this.shake = this.reduceMotion ? 0 : 1;
      this.shockAge = 0;
      this.events.pccArc = this.t;
      this.spawnSparks(this.assets.utility.parts.arcPoint, COLORS.crimson, 90, 9);
      this.spawnSparks(new THREE.Vector3(-7.1, 5.8, 0), COLORS.amber, 40, 5);
    } else if (kind === 'lockout') {
      this.spawnSparks(new THREE.Vector3(-7.1, 5.8, 0), COLORS.crimson, 60, 6);
    } else if (kind === 'reclose') {
      this.spawnSparks(new THREE.Vector3(-7.1, 5.8, 0), COLORS.emerald, 30, 3);
    }
  }

  spawnSparks(origin, color, count, speed) {
    let made = 0;
    for (const s of this.sparkState) {
      if (made >= count) break;
      if (s.life > 0) continue;
      s.p.copy(origin);
      s.v.set((Math.random() - 0.5) * speed, Math.random() * speed * 0.8, (Math.random() - 0.5) * speed);
      s.max = s.life = 0.5 + Math.random() * 0.8;
      s.c.copy(color).lerp(COLORS.white, Math.random() * 0.5);
      made++;
    }
  }

  // -------------------------------------------------------------------------
  frame() {
    if (this.paused) return;
    const now = performance.now();
    if (this.slowUntil && now > this.slowUntil) { this.timeScale = 1; this.slowUntil = 0; }
    const dt = Math.min(0.05, this.clock.getDelta()) * this.timeScale;
    this.t += dt;
    this.trackFps(dt);
    if (this.pointer && !this.tween) this.setHover(this.pick(this.pointer.x, this.pointer.y));
    this.updateCamera();
    this.applyViewOffset(dt);
    this.updateHologram(dt);
    this.scaleLabels();
    this.updateEnvironment(dt);
    if (this.state) this.applyState(dt);
    this.updateEffects(dt);
    this.controls.update();
    // damped camera micro-shake (applied around the render only, so orbit state is untouched)
    if (this.shake > 0.002) {
      const a = 0.32 * this.shake;
      this.shakeOffset.set(Math.sin(this.t * 61) * a, Math.sin(this.t * 47 + 1.3) * a * 0.7, Math.cos(this.t * 53) * a);
      this.camera.position.add(this.shakeOffset);
      this.shake *= Math.exp(-dt * 7);
    } else { this.shake = 0; this.shakeOffset.set(0, 0, 0); }
    this.composer.render();
    this.camera.position.sub(this.shakeOffset);
    this.labels.render(this.scene, this.camera);
  }

  trackFps(dt) {
    const f = this.fps;
    f.frames++; f.acc += dt;
    if (f.acc >= 1) {
      const fps = f.frames / f.acc;
      this.onFps(fps);
      f.low = fps < 40 ? f.low + 1 : 0;
      f.high = fps > 55 ? (f.high || 0) + 1 : 0;
      const pr = this.renderer.getPixelRatio();
      if (f.high >= 4 && pr < this.maxPixelRatio - 0.01 && !f.capped) {   // smooth again: sharpen back up
        this.renderer.setPixelRatio(Math.min(this.maxPixelRatio, pr + 0.25));
        this.resize();
        f.high = 0;
      } else if (f.low >= 2 && pr > 1.01) {                                 // adaptive quality, one notch at a time
        this.renderer.setPixelRatio(Math.max(1, pr - 0.25));
        this.resize();
        f.low = 0; f.drops = (f.drops || 0) + 1;
        if (f.drops >= 6) f.capped = true;                                  // stop see-sawing on weak GPUs
      } else if (f.low >= 3 && this.composer.renderTarget1.samples > 0) {
        this.composer.renderTarget1.samples = 0; this.composer.renderTarget2.samples = 0;
        this.composer.renderTarget1.dispose(); this.composer.renderTarget2.dispose();
        f.low = 0;
      } else if (f.low >= 3 && this.renderer.shadowMap.enabled) {
        this.renderer.shadowMap.enabled = false;
        this.bloom.resolution.set(256, 256);
        f.low = 0;
      } else if (f.low >= 3 && this.motes.mesh.visible) {
        this.motes.mesh.visible = false;
        this.dust.mesh.visible = false;
        f.low = 0;
      }
      f.frames = 0; f.acc = 0;
    }
  }

  updateCamera() {
    if (!this.tween) return;
    const tw = this.tween;
    tw.t = Math.min(1, (performance.now() - tw.start) / tw.dur);   // wall clock: smooth even at low fps
    const k = ease(tw.t);
    this.camera.position.lerpVectors(tw.from.pos, tw.to.pos, k);
    this.controls.target.lerpVectors(tw.from.target, tw.to.target, k);
    if (tw.t >= 1) this.tween = null;
  }

  updateEnvironment(dt) {
    const m = this.mood;
    const k = Math.min(1, dt * 1.6);
    m.sky.lerp(m.target, k);
    m.accent.lerp(m.accentTarget, k);
    const time = this.reduceMotion ? 0 : this.t;
    this.sky.uniforms.uTime.value = time;
    this.sky.uniforms.uMood.value.copy(m.sky);
    this.sky.uniforms.uAccent.value.copy(m.accent);
    this.sky.uniforms.uAlarm.value += ((m.alarmTarget || 0) - this.sky.uniforms.uAlarm.value) * k;
    this.floor.uniforms.uTime.value = time;
    this.floor.uniforms.uMood.value.copy(m.sky);
    this.floor.uniforms.uPulse.value = Math.max(0, this.floor.uniforms.uPulse.value - dt / 2.6);
    this.dust.uniforms.uTime.value = time;
    this.dust.uniforms.uMood.value.copy(m.sky);
    this.motes.uniforms.uTime.value = time;
    this.motes.uniforms.uColor.value.copy(m.sky);
    Object.values(this.cones).forEach((c) => { c.uniforms.uTime.value = time; });
    setGlow(this.platform.parts.rimMat, m.sky, 1.25);
    setGlow(this.platform.parts.underMat, m.sky, 0.8);
  }

  // -------------------------------------------------------------------------
  applyState(dt) {
    const { d, flow } = this.state;
    const t = this.t;
    const A = this.assets;
    const open = d.pcc_breaker !== 'CLOSED';
    const tripped = d.protection === 'TRIPPED';
    const alarm = d.protection === 'WARNING';
    const syncing = d.sync_state === 'SYNCING';
    const gridAlive = d.voltage_v > 100;
    const gridFaulted = d.voltage_v < 205 || d.frequency_hz < 49.2 || Math.abs(d.rocof_hz_s) > 1.5;
    const evOn = d.ev_load !== 'SHED';
    const hosOn = d.critical_load !== 'SHED';
    const fFactor = Math.max(0.6, Math.min(1.4, (open ? flow.busF : d.frequency_hz) / 50));

    // mood
    const m = this.mood;
    if (open) { m.target.copy(tripped ? COLORS.crimson : COLORS.violet); m.accentTarget.copy(COLORS.violet); m.alarmTarget = 1; }
    else if (alarm) { m.target.copy(COLORS.amber); m.accentTarget.copy(COLORS.crimson); m.alarmTarget = 0.6; }
    else { m.target.copy(COLORS.cyan); m.accentTarget.copy(COLORS.emerald); m.alarmTarget = 0; }
    const energy = open ? COLORS.violet.clone().lerp(COLORS.cyan, 0.5 + 0.5 * Math.sin(t * 1.6)) : alarm ? COLORS.amber : COLORS.cyan;

    // PCC breaker mechanics (open fast, close slowly)
    const target = open ? 1 : 0;
    if (open && !this.lastOpenState) this.events.pccArc = t;          // contacts part under load
    this.lastOpenState = open;
    const before = this.breakerOpen;
    this.breakerOpen += (target - this.breakerOpen) * Math.min(1, dt * (open ? 16 : 11));
    if (Math.abs(this.breakerOpen - before) > 1e-4) this.renderer.shadowMap.needsUpdate = true;
    const P = A.pcc.parts;
    P.arms.forEach((arm, i) => { arm.rotation.z = this.breakerOpen * (1.05 + i * 0.02); });
    const ringColor = syncing ? COLORS.amber : open ? COLORS.crimson : COLORS.emerald;
    const ringPulse = syncing ? 2.2 + 1.4 * Math.sin(t * 9) : open ? 2.4 + 1.2 * Math.sin(t * 4) : 2.8;
    setGlow(P.ringMat, ringColor, ringPulse);
    setGlow(P.baseRingMat, ringColor, ringPulse * 0.55);
    setGlow(P.stripMat, ringColor, 2.2);
    setGlow(P.ledMat, ringColor, 2.6);
    P.contactMats.forEach((cm) => setGlow(cm, open ? COLORS.crimson : COLORS.emerald, open ? 0.8 : 3.4));
    P.ring.rotation.z += dt * (open ? 0.2 : 0.5);
    P.ring2.rotation.z -= dt * 0.8;
    this.pccLight.color.copy(ringColor);
    this.pccLight.intensity = 55 + (open ? 30 * (0.5 + 0.5 * Math.sin(t * 6)) : 0);
    P.interrupterMat.emissive.copy(open ? COLORS.crimson : COLORS.cyan);
    P.interrupterMat.emissiveIntensity = open ? 0.12 : 0.3;

    // relay cabinet screen (4 Hz)
    if (t - this.lastScreen > 0.25) { this.lastScreen = t; this.drawScreen(d); }

    // utility conductors
    const U = A.utility.parts;
    const condCol = !gridAlive ? COLORS.off : gridFaulted ? COLORS.crimson : alarm ? COLORS.amber : COLORS.cyan;
    const flicker = gridFaulted ? 0.35 + 0.35 * Math.random() : 0.5;
    U.conductorMat.emissive.copy(condCol);
    U.conductorMat.emissiveIntensity = gridAlive ? flicker : 0;

    // bus + conduits
    A.bus.parts.busMat.emissive.copy(energy);
    A.bus.parts.busMat.emissiveIntensity = 1.35 + (open ? 0.35 * Math.sin(t * 3) : 0);
    const cm = this.conduitMats;
    const conduit = (id, col, on) => { cm[id].emissive.copy(col); cm[id].emissiveIntensity = on ? 1.1 : 0.04; };
    conduit('xfmr-pcc', open ? COLORS.crimson : energy, gridAlive && !open);
    conduit('pcc-bus', energy, !open);
    conduit('bus-hosp', open ? COLORS.cyan : COLORS.emerald, hosOn);
    conduit('bus-ev', COLORS.cyan, evOn);
    conduit('pv-inv', alarm ? COLORS.amber : COLORS.emerald, flow.der.pvP > 1);
    conduit('bess-inv', flow.der.bessP > 0 ? COLORS.violet : COLORS.emerald, Math.abs(flow.der.bessP) > 1);
    conduit('inv-bus', open ? COLORS.violet : COLORS.emerald, Math.abs(flow.der.p) > 1);

    // power-flow packets
    const F = this.flow;
    const importKw = open ? 0 : flow.pcc.p;
    const gridVr = Math.max(0, d.voltage_v) / 230;
    const busVr = Math.max(0, flow.busV) / 230;
    const gridCol = gridFaulted ? COLORS.crimson : alarm ? COLORS.amber : COLORS.cyan;
    // utility side stays live (and faulted) after the PCC opens: no import, dim crimson wave
    for (let i = 0; i < 3; i++) F.set(`grid${i}`, open ? (gridAlive ? 4 : 0) : importKw, gridCol, gridAlive ? (open ? 0.45 : 1) : 0, gridVr);
    F.set('xfmr-pcc', open ? (gridAlive ? 4 : 0) : importKw, open ? COLORS.crimson : gridCol, gridAlive ? (open ? 0.35 : 1) : 0, gridVr);
    F.set('pcc-bus', importKw, alarm ? COLORS.amber : COLORS.cyan, open ? 0 : 1, busVr);
    F.set('bus-west', open ? -flow.hospital.p * 0.5 : importKw, open ? energy : alarm ? COLORS.amber : COLORS.cyan, 1, busVr);
    F.set('bus-east', flow.der.p, open ? energy : COLORS.emerald, 1, busVr);
    F.set('bus-hosp', flow.hospital.p, open ? energy : COLORS.emerald, hosOn ? 1 : 0, busVr);
    F.set('bus-ev', flow.ev.p, COLORS.cyan, evOn ? 1 : 0, busVr);
    F.set('pv-inv', flow.der.pvP, alarm ? COLORS.amber : COLORS.emerald, 1, busVr);
    F.set('bess-inv', flow.der.bessP, flow.der.bessP >= 0 ? COLORS.violet : COLORS.emerald, 1, busVr);
    F.set('inv-bus', flow.der.p, open ? COLORS.violet : COLORS.emerald, 1, busVr);
    F.update(dt, fFactor);

    // hospital: always energized, heartbeat beacon
    const H = A.hospital.parts;
    const bpm = 72; const T = 60 / bpm; const ph = t % T;
    const beat = Math.exp(-((ph / 0.07) ** 2)) + 0.6 * Math.exp(-(((ph - 0.22) / 0.07) ** 2));
    const lifeCol = open ? COLORS.cyan : COLORS.emerald;
    setGlow(H.beaconMat, lifeCol, 1.5 + beat * 6);
    H.halo.scale.setScalar(1 + beat * 2.2);
    H.haloMat.color.copy(lifeCol);
    H.haloMat.opacity = 0.15 + beat * 0.5;
    H.halo.lookAt(this.camera.position);
    setGlow(H.padRingMat, open ? COLORS.violet : COLORS.emerald, 2.4 + beat);
    setGlow(H.signMat, lifeCol, 3.0);
    setGlow(H.entranceMat, lifeCol, 1.8);
    const winTarget = hosOn ? (this.t - this.events.trip < 0.35 ? 0.08 + Math.random() * 0.3 : 0.45) : 0.03;   // lit windows stay under the bloom threshold up close
    H.glassMat.emissiveIntensity += (winTarget - H.glassMat.emissiveIntensity) * Math.min(1, dt * 8);
    this.hospLight.color.copy(lifeCol);

    // EV bay: shed on trip
    const E = A.ev.parts;
    setGlow(E.stripMat, COLORS.cyan, evOn ? 2.6 : 0.03);
    E.screenMats.forEach((sm, i) => setGlow(sm, evOn ? COLORS.cyan : COLORS.crimson, evOn ? 1.6 + 0.4 * Math.sin(t * 2 + i) : 0.35));
    E.ringMats.forEach((rm, i) => setGlow(rm, COLORS.emerald, evOn ? 1.8 + 1.4 * (0.5 + 0.5 * Math.sin(t * 3 + i * 0.8)) : 0.02));
    E.underMats.forEach((um, i) => { um.opacity = evOn ? 0.25 + 0.2 * (0.5 + 0.5 * Math.sin(t * 2.4 + i)) : 0; });

    // PV + BESS
    const D = A.der.parts;
    const irr = Math.max(0, Math.min(1, (d.pv_pct ?? 80) / 100));
    D.pvMat.emissiveIntensity += ((0.08 + irr * 0.85) - D.pvMat.emissiveIntensity) * Math.min(1, dt * 3);
    this.cloudAmt += (Math.max(0, 0.8 - irr) / 0.8 - this.cloudAmt) * Math.min(1, dt * 1.5);
    this.clouds.forEach((m) => {
      m.material.opacity = this.cloudAmt * 0.7;
      m.visible = this.cloudAmt > 0.01;
      m.position.x = 12 + ((t * 0.9 + m.userData.phase * 4) % 16);
    });
    const soc = flow.der.soc ?? 80;
    const lit = Math.max(1, Math.ceil(soc / 20));
    const ledCol = flow.der.bessP > 1 ? COLORS.violet : flow.der.bessP < -1 ? COLORS.emerald : COLORS.cyan;
    D.leds.forEach((bar) => bar.forEach((mat, s) => {
      const chase = (flow.der.bessP > 1 && s === lit - 1) ? 0.5 + 0.5 * Math.sin(t * 6) : 1;
      setGlow(mat, s < lit ? ledCol : COLORS.off, s < lit ? 2.6 * chase : 0.2);
    }));
    const invCol = open ? COLORS.violet.clone().lerp(COLORS.cyan, 0.5 + 0.5 * Math.sin(t * 2.2)) : COLORS.emerald;
    setGlow(D.coreMat, invCol, 2.4 + Math.min(3, Math.abs(flow.der.p) / 80));
    setGlow(D.ventMat, invCol, 1.6);
    D.core.rotation.y += dt * (open ? 2.4 : 0.8);
    D.core.position.y = 3.15 + Math.sin(t * 2) * 0.12;
    this.invLight.intensity += ((open ? 90 : 20) - this.invLight.intensity) * Math.min(1, dt * 3);
    this.invLight.color.copy(invCol);

    // light cones + motes
    const C = this.cones;
    C.hospital.uniforms.uColor.value.copy(lifeCol);
    C.hospital.uniforms.uIntensity.value = (hosOn ? 1.0 : 0.15) * (0.85 + beat * 0.5);
    C.pcc.uniforms.uColor.value.copy(ringColor);
    C.pcc.uniforms.uIntensity.value = open ? 1.1 + 0.3 * Math.sin(t * 4) : 0.75;
    C.bess.uniforms.uColor.value.copy(open ? invCol : ledCol);
    C.bess.uniforms.uIntensity.value = open ? 1.2 : 0.6 + Math.min(0.6, Math.abs(flow.der.bessP) / 200);
    this.motes.uniforms.uEnergy.value += ((open ? 1.5 : alarm ? 1.1 : 0.9) - this.motes.uniforms.uEnergy.value) * Math.min(1, dt * 2);

    // grid-forming waves while islanded
    if (open) {
      this.waveTimer -= dt;
      if (this.waveTimer <= 0) {
        const w = this.waves.find((x) => x.age > 1.6);
        if (w) { w.age = 0; w.mesh.visible = true; }
        this.waveTimer = 0.55;
      }
    }

    // labels (4 Hz)
    if (t - this.lastLabels > 0.25) { this.lastLabels = t; this.updateLabels(d, flow); }
  }

  updateEffects(dt) {
    const t = this.t;
    // waves
    for (const w of this.waves) {
      if (w.age > 1.6) { w.mesh.visible = false; continue; }
      w.age += dt;
      const k = w.age / 1.6;
      w.mesh.scale.setScalar(1 + k * 17);
      w.mesh.material.color.copy(COLORS.violet).lerp(COLORS.cyan, k).multiplyScalar(2.2);
      w.mesh.material.opacity = (1 - k) * 0.85;
    }
    // fault arc (first 0.9 s after a trip)
    const since = t - this.events.trip;
    const arcOn = since >= 0 && since < 0.6;
    const U = this.assets.utility.parts;
    this.arcLines.forEach((line, i) => {
      line.visible = arcOn && Math.random() > 0.15;
      if (!line.visible) return;
      const a = U.arcPoint;
      const b = a.clone().add(new THREE.Vector3((Math.random() - 0.5) * 2, -1.4 - Math.random() * 2.4, (i - 1.5) * 1.4));
      const pos = line.geometry.attributes.position.array;
      for (let j = 0; j < 24; j++) {
        const u = j / 23;
        const p = a.clone().lerp(b, u);
        const amp = Math.sin(u * Math.PI) * 0.6;
        pos[j * 3] = p.x + (Math.random() - 0.5) * amp;
        pos[j * 3 + 1] = p.y + (Math.random() - 0.5) * amp;
        pos[j * 3 + 2] = p.z + (Math.random() - 0.5) * amp;
      }
      line.geometry.attributes.position.needsUpdate = true;
    });
    const flash = arcOn ? (1 - since / 0.6) : 0;
    this.arcFlash.material.opacity = flash * (0.55 + 0.45 * Math.random());
    this.arcFlash.scale.setScalar(0.25 + flash * 1.1);
    this.arcLight.position.copy(U.arcPoint);
    this.arcLight.intensity = flash * (1400 + 1200 * Math.random());
    // 150 ms plasma burst between the parting vacuum-interrupter contacts
    const ca = t - this.events.pccArc;
    const caOn = ca >= 0 && ca < 0.15;
    const P0 = this.assets.pcc.parts;
    const wa = new THREE.Vector3(); const wb = new THREE.Vector3();
    this.contactArcs.forEach((line, i) => {
      const pole = i % 3;
      line.visible = caOn && Math.random() > 0.1;
      if (!line.visible) return;
      P0.tips[pole].getWorldPosition(wa);
      P0.jaws[pole].getWorldPosition(wb); wb.y += 0.2;
      const pos = line.geometry.attributes.position.array;
      const jitter = i < 3 ? 0.14 : 0.32;
      for (let j = 0; j < 16; j++) {
        const u = j / 15;
        const amp = Math.sin(u * Math.PI) * jitter;
        pos[j * 3] = wa.x + (wb.x - wa.x) * u + (Math.random() - 0.5) * amp;
        pos[j * 3 + 1] = wa.y + (wb.y - wa.y) * u + (Math.random() - 0.5) * amp + Math.sin(u * Math.PI) * 0.35;
        pos[j * 3 + 2] = wa.z + (wb.z - wa.z) * u + (Math.random() - 0.5) * amp;
      }
      line.geometry.attributes.position.needsUpdate = true;
    });
    const cf = caOn ? 1 - ca / 0.15 : 0;
    this.contactBlobs.forEach((b, i) => {
      b.visible = caOn;
      if (!caOn) return;
      P0.tips[i].getWorldPosition(wa); P0.jaws[i].getWorldPosition(wb);
      b.position.copy(wa).lerp(wb, 0.5); b.position.y += 0.25;
      b.scale.setScalar(0.6 + cf * (0.8 + Math.random() * 0.6));
      b.material.opacity = cf * (0.6 + 0.4 * Math.random());
    });
    this.pccArcLight.intensity = cf * (900 + 700 * Math.random());

    // expanding shockwave across the deck
    if (this.shockAge < 1.6) {
      this.shockAge += dt;
      const k = this.shockAge / 1.6;
      this.shockRing.visible = true;
      this.shockRing.scale.setScalar(1.5 + (1 - Math.pow(1 - k, 2.2)) * 44);
      this.shockRing.material.opacity = Math.pow(1 - k, 1.6) * 0.95;
    } else this.shockRing.visible = false;

    // lockout flash on the PCC
    const lk = t - this.events.lockout;
    if (lk >= 0 && lk < 1.2) {
      const P = this.assets.pcc.parts;
      setGlow(P.ringMat, COLORS.crimson, 3 + 5 * Math.abs(Math.sin(lk * 18)) * (1 - lk / 1.2));
      this.pccLight.color.copy(COLORS.crimson);
      this.pccLight.intensity = 120 * (1 - lk / 1.2) + 40;
    }
    // sparks
    const g = this.sparks.geometry.attributes;
    this.sparkState.forEach((s, i) => {
      if (s.life > 0) {
        s.life -= dt;
        s.v.y -= 9.8 * dt;
        s.p.addScaledVector(s.v, dt);
        if (s.p.y < 0.4) { s.p.y = 0.4; s.v.y *= -0.3; s.v.x *= 0.6; s.v.z *= 0.6; }
      }
      const k = Math.max(0, s.life / s.max);
      g.position.array[i * 3] = s.p.x; g.position.array[i * 3 + 1] = s.p.y; g.position.array[i * 3 + 2] = s.p.z;
      tmpC.copy(s.c).multiplyScalar(2.5 * k);
      g.color.array[i * 3] = tmpC.r; g.color.array[i * 3 + 1] = tmpC.g; g.color.array[i * 3 + 2] = tmpC.b;
      g.aSize.array[i] = k > 0 ? 0.6 + k * 0.8 : 0;
    });
    g.position.needsUpdate = true; g.color.needsUpdate = true; g.aSize.needsUpdate = true;
  }

  drawScreen(d) {
    const { ctx: g, canvas: c, texture } = this.assets.pcc.parts.screen;
    const open = d.pcc_breaker !== 'CLOSED';
    g.fillStyle = '#03121a'; g.fillRect(0, 0, c.width, c.height);
    g.strokeStyle = open ? '#EF4444' : '#10B981'; g.lineWidth = 6; g.strokeRect(3, 3, c.width - 6, c.height - 6);
    g.fillStyle = '#7dd3fc'; g.font = '600 26px "JetBrains Mono", monospace';
    g.fillText('QNX NEUTRINO 8.0', 24, 46);
    g.fillStyle = '#a5b4fc'; g.font = '500 22px "JetBrains Mono", monospace';
    g.fillText('protection_relay  FIFO 30', 24, 84);
    g.fillStyle = open ? '#EF4444' : '#10B981'; g.font = '700 40px "JetBrains Mono", monospace';
    g.fillText(open ? 'PCC OPEN' : 'PCC CLOSED', 24, 142);
    g.fillStyle = '#e2e8f0'; g.font = '500 24px "JetBrains Mono", monospace';
    g.fillText(`f ${d.frequency_hz.toFixed(3)} Hz  V ${d.voltage_v.toFixed(1)}`, 24, 192);
    g.fillText(`trip ${d.trip_count ? d.last_trip_us.toFixed(2) + ' us' : '--'}  n=${d.trip_count}`, 24, 230);
    g.fillStyle = '#64748b'; g.font = '400 20px "JetBrains Mono", monospace';
    g.fillText('/dev/microgrid', 24, 280);
    texture.needsUpdate = true;
  }

  updateLabels(d, flow) {
    const kw = (x) => `${Math.round(x)} kW`;
    const L = this.labelEls;
    const open = d.pcc_breaker !== 'CLOSED';
    const faulted = d.voltage_v < 205 || d.frequency_hz < 49.2 || Math.abs(d.rocof_hz_s) > 1.5;
    L.utility.innerHTML = `<b>UTILITY 132 kV</b><span class="${faulted ? 'bad' : ''}">${d.voltage_v.toFixed(1)} V · ${d.frequency_hz.toFixed(2)} Hz${open ? ' · ISOLATED' : ` · ${kw(Math.max(0, flow.pcc.p))} import`}</span>`;
    L.pcc.innerHTML = `<b>PCC 52 · VCB</b><span class="${open ? 'bad' : 'ok'}">${open ? (d.sync_state === 'SYNCING' ? 'SYNCHRONIZING' : 'OPEN · ISLANDED') : 'CLOSED'}</span>`;
    L.bus.innerHTML = `<b>MAIN 400 V BUS</b><span class="${open ? 'ok' : ''}">${flow.busV.toFixed(1)} V · ${flow.busF.toFixed(2)} Hz · ${sgn(flow.busRocof ?? 0, 2)} Hz/s</span>`;
    L.hospital.innerHTML = `<b>HOSPITAL</b><span class="ok">${kw(flow.hospital.p)} · life-safety</span>`;
    L.ev.innerHTML = `<b>EV FAST-CHARGE</b><span class="${d.ev_load === 'SHED' ? 'bad' : ''}">${d.ev_load === 'SHED' ? 'SHED · 0 kW' : kw(flow.ev.p)}</span>`;
    L.der.innerHTML = `<b>PV + BESS</b><span>${open ? 'GRID-FORMING · ' : ''}PV ${kw(flow.der.pvP)} · SoC ${Math.round(flow.der.soc)}%</span>`;
  }
}
