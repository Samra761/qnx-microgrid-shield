// Procedural 3D models of the hospital microgrid substation.
// Every builder returns { group, parts } where `parts` exposes the pieces the
// scene animates (breaker arms, status rings, LEDs, windows, ...).

import * as THREE from 'three';

const Y = new THREE.Vector3(0, 1, 0);

// ---------------------------------------------------------------------------
// Shared materials
// ---------------------------------------------------------------------------
export function createMaterials() {
  const std = (o) => new THREE.MeshStandardMaterial(o);
  // userData.reflect = per-material PMREM reflection strength (the scene
  // assigns the RoomEnvironment map explicitly so each surface can differ).
  const phys = (o, reflect = 1) => { const m = new THREE.MeshPhysicalMaterial(o); m.userData.reflect = reflect; return m; };
  return {
    platform: std({ color: 0x0b1120, metalness: 0.35, roughness: 0.62 }),
    platformTop: phys({ color: 0x101829, metalness: 0.6, roughness: 0.34, clearcoat: 0.35, clearcoatRoughness: 0.3 }, 0.55),
    // brushed stainless: anisotropic highlight along the cabinet panels
    steel: phys({ color: 0x3a4459, metalness: 1.0, roughness: 0.3, anisotropy: 0.65, anisotropyRotation: Math.PI / 2 }, 1.15),
    steelDark: phys({ color: 0x1b2232, metalness: 0.9, roughness: 0.32, clearcoat: 0.7, clearcoatRoughness: 0.18 }, 1.0),
    steelLight: phys({ color: 0x7b879f, metalness: 1.0, roughness: 0.22, anisotropy: 0.5 }, 1.25),
    galvanized: phys({ color: 0x7c8799, metalness: 1.0, roughness: 0.38 }, 1.0),
    porcelain: phys({ color: 0xa9b6ca, metalness: 0.0, roughness: 0.16, clearcoat: 1.0, clearcoatRoughness: 0.06 }, 0.9),
    porcelainBrown: phys({ color: 0x5a3c2c, metalness: 0.0, roughness: 0.2, clearcoat: 1.0, clearcoatRoughness: 0.08 }, 0.9),
    concrete: std({ color: 0x1a2130, metalness: 0.05, roughness: 0.9 }),
    glass: phys({ color: 0x0a1626, metalness: 0.9, roughness: 0.1, clearcoat: 1.0, clearcoatRoughness: 0.06 }, 1.05),
    rubber: std({ color: 0x0a0c10, metalness: 0.1, roughness: 0.85 }),
    carPaint: [0x1d2b44, 0x2a2f3a, 0x3b1f2e, 0x15322f].map((c) => phys({ color: c, metalness: 0.85, roughness: 0.28, clearcoat: 1.0, clearcoatRoughness: 0.04 }, 1.3)),
    conductor: std({ color: 0x8a93a6, metalness: 0.95, roughness: 0.3, emissive: new THREE.Color(0x00f0ff), emissiveIntensity: 0.4 }),
    bus: std({ color: 0x0f1a24, metalness: 0.6, roughness: 0.3, emissive: new THREE.Color(0x00f0ff), emissiveIntensity: 2.6 }),
    conduit: std({ color: 0x0f1a24, metalness: 0.6, roughness: 0.35, emissive: new THREE.Color(0x00f0ff), emissiveIntensity: 0.9 }),
  };
}

export const glow = (hex, intensity = 2.5) => {
  const m = new THREE.MeshBasicMaterial({ color: new THREE.Color(hex).multiplyScalar(intensity), toneMapped: true });
  m.userData.base = new THREE.Color(hex);
  m.userData.intensity = intensity;
  return m;
};

export function setGlow(mat, hex, intensity) {
  if (hex !== undefined && hex !== null) mat.userData.base = new THREE.Color(hex);
  if (intensity !== undefined) mat.userData.intensity = intensity;
  mat.color.copy(mat.userData.base).multiplyScalar(mat.userData.intensity);
}

// ---------------------------------------------------------------------------
// Geometry helpers
// ---------------------------------------------------------------------------
function beamMatrix(a, b, radius) {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  const m = new THREE.Matrix4();
  const q = new THREE.Quaternion().setFromUnitVectors(Y, dir.clone().normalize());
  m.compose(a.clone().add(b).multiplyScalar(0.5), q, new THREE.Vector3(radius, len, radius));
  return m;
}

function beams(list, material, radialSegments = 6) {
  const geo = new THREE.CylinderGeometry(1, 1, 1, radialSegments, 1);
  const mesh = new THREE.InstancedMesh(geo, material, list.length);
  list.forEach(([a, b, r], i) => mesh.setMatrixAt(i, beamMatrix(a, b, r)));
  mesh.instanceMatrix.needsUpdate = true;
  mesh.castShadow = true;
  return mesh;
}

function box(w, h, d, material, x = 0, y = 0, z = 0) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), material);
  m.position.set(x, y, z);
  m.castShadow = true;
  m.receiveShadow = true;
  return m;
}

function cyl(rt, rb, h, material, seg = 20) {
  const m = new THREE.Mesh(new THREE.CylinderGeometry(rt, rb, h, seg), material);
  m.castShadow = true;
  return m;
}

// Ribbed porcelain bushing / insulator via a lathe profile.
function insulatorGeometry(height, radius, ribs) {
  const pts = [new THREE.Vector2(0, 0), new THREE.Vector2(radius * 0.55, 0)];
  for (let i = 0; i < ribs; i++) {
    const y0 = (i / ribs) * height;
    const y1 = ((i + 0.5) / ribs) * height;
    pts.push(new THREE.Vector2(radius * 0.55, y0 + 0.02));
    pts.push(new THREE.Vector2(radius, y1 - 0.03));
    pts.push(new THREE.Vector2(radius, y1 + 0.01));
    pts.push(new THREE.Vector2(radius * 0.55, ((i + 1) / ribs) * height - 0.02));
  }
  pts.push(new THREE.Vector2(radius * 0.4, height));
  pts.push(new THREE.Vector2(0, height + 0.06));
  return new THREE.LatheGeometry(pts, 18);
}

function canvasTexture(w, h, draw) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  draw(g, w, h);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return { texture: t, canvas: c, ctx: g };
}

// ---------------------------------------------------------------------------
// Platform
// ---------------------------------------------------------------------------
export function buildPlatform(M) {
  const group = new THREE.Group();
  const shape = new THREE.Shape();
  const W = 70; const D = 48; const r = 6;
  shape.moveTo(-W / 2 + r, -D / 2);
  shape.lineTo(W / 2 - r, -D / 2); shape.quadraticCurveTo(W / 2, -D / 2, W / 2, -D / 2 + r);
  shape.lineTo(W / 2, D / 2 - r); shape.quadraticCurveTo(W / 2, D / 2, W / 2 - r, D / 2);
  shape.lineTo(-W / 2 + r, D / 2); shape.quadraticCurveTo(-W / 2, D / 2, -W / 2, D / 2 - r);
  shape.lineTo(-W / 2, -D / 2 + r); shape.quadraticCurveTo(-W / 2, -D / 2, -W / 2 + r, -D / 2);
  const slab = new THREE.Mesh(new THREE.ExtrudeGeometry(shape, { depth: 1.6, bevelEnabled: true, bevelSize: 0.35, bevelThickness: 0.35, bevelSegments: 3 }), M.platform);
  slab.rotation.x = Math.PI / 2;
  slab.position.y = 0;
  slab.receiveShadow = true;
  group.add(slab);

  // brushed top surface with tile lines
  const { texture } = canvasTexture(1024, 704, (g, w, h) => {
    g.fillStyle = '#101829'; g.fillRect(0, 0, w, h);
    g.strokeStyle = 'rgba(120,150,200,0.10)'; g.lineWidth = 2;
    for (let x = 0; x <= w; x += 64) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); }
    for (let y = 0; y <= h; y += 64) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
    for (let i = 0; i < 2600; i++) { g.fillStyle = `rgba(255,255,255,${Math.random() * 0.025})`; g.fillRect(Math.random() * w, Math.random() * h, 40, 1); }
  });
  const topMat = M.platformTop.clone();
  topMat.map = texture;
  const top = new THREE.Mesh(new THREE.ShapeGeometry(shape), topMat);
  top.rotation.x = -Math.PI / 2;
  top.position.y = 0.36;
  top.receiveShadow = true;
  group.add(top);

  // emissive rim that follows the platform outline (mood-tinted)
  const rimPts = shape.getSpacedPoints(220).map((p) => new THREE.Vector3(p.x, 0.42, p.y));
  const rimCurve = new THREE.CatmullRomCurve3(rimPts, true);
  const rimMat = glow('#00F0FF', 2.2);
  const rim = new THREE.Mesh(new THREE.TubeGeometry(rimCurve, 400, 0.07, 6, true), rimMat);
  group.add(rim);
  const underMat = glow('#00F0FF', 0.9);
  const under = new THREE.Mesh(new THREE.TubeGeometry(rimCurve, 400, 0.05, 6, true), underMat);
  under.position.y = -2.2;
  group.add(under);
  return { group, parts: { rimMat, underMat } };
}

// ---------------------------------------------------------------------------
// 1. Utility lattice pylon + incoming line + 132 kV / 400 V transformer
// ---------------------------------------------------------------------------
export function buildUtility(M) {
  const group = new THREE.Group();
  const pylon = new THREE.Group();
  const H = 17; const base = 4.2; const topW = 1.2;
  const corner = (y, sx, sz) => {
    const w = base + (topW - base) * (y / H);
    return new THREE.Vector3((sx * w) / 2, y, (sz * w) / 2);
  };
  const list = [];
  const S = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
  S.forEach(([sx, sz]) => list.push([corner(0, sx, sz), corner(H, sx, sz), 0.13]));
  const levels = 9;
  for (let i = 0; i < levels; i++) {
    const y0 = (i / levels) * H; const y1 = ((i + 1) / levels) * H;
    for (let f = 0; f < 4; f++) {
      const [ax, az] = S[f]; const [bx, bz] = S[(f + 1) % 4];
      list.push([corner(y0, ax, az), corner(y1, bx, bz), 0.045]);
      list.push([corner(y0, bx, bz), corner(y1, ax, az), 0.045]);
      list.push([corner(y1, ax, az), corner(y1, bx, bz), 0.05]);
    }
  }
  // cross-arms
  const arms = [12.6, 15.2];
  arms.forEach((y) => {
    [-1, 1].forEach((sz) => {
      list.push([new THREE.Vector3(-0.6, y, sz * 0.5), new THREE.Vector3(-0.6, y, sz * 4.6), 0.08]);
      list.push([new THREE.Vector3(0.6, y, sz * 0.5), new THREE.Vector3(0.6, y, sz * 4.6), 0.08]);
      list.push([new THREE.Vector3(-0.6, y + 1.1, sz * 0.5), new THREE.Vector3(0, y, sz * 4.6), 0.05]);
      list.push([new THREE.Vector3(0.6, y + 1.1, sz * 0.5), new THREE.Vector3(0, y, sz * 4.6), 0.05]);
    });
  });
  list.push([new THREE.Vector3(0, H, 0), new THREE.Vector3(0, H + 1.6, 0), 0.07]);
  pylon.add(beams(list, M.galvanized));
  // insulator strings on the lower arm, 3 phases
  const insGeo = insulatorGeometry(1.5, 0.22, 7);
  const attach = [];
  [-4.2, 0, 4.2].forEach((z, i) => {
    const ins = new THREE.Mesh(insGeo, M.porcelain);
    ins.rotation.x = Math.PI;
    const y = i === 1 ? 15.2 : 12.6;
    ins.position.set(0, y - 0.05, i === 1 ? 4.2 : z);
    ins.castShadow = true;
    pylon.add(ins);
    attach.push(new THREE.Vector3(0, y - 1.6, i === 1 ? 4.2 : z));
  });
  pylon.position.set(-29, 0.36, -12);
  group.add(pylon);

  // transformer
  const xf = new THREE.Group();
  xf.add(box(4.6, 0.6, 3.4, M.concrete, 0, 0.3, 0));
  const tank = box(4.2, 3.2, 2.8, M.steel, 0, 2.2, 0);
  xf.add(tank);
  const finGeo = new THREE.BoxGeometry(0.08, 2.5, 0.9);
  const finMat = M.steelLight.clone(); finMat.roughness = 0.18; finMat.userData.reflect = 1.4;
  const fins = new THREE.InstancedMesh(finGeo, finMat, 36);
  let k = 0;
  for (const side of [-1, 1]) {
    for (let i = 0; i < 18; i++) {
      const m = new THREE.Matrix4().makeTranslation(-1.9 + i * 0.225, 2.15, side * 1.85);
      fins.setMatrixAt(k++, m);
    }
  }
  fins.castShadow = true;
  xf.add(fins);
  const cons = cyl(0.5, 0.5, 3.2, M.steel);
  cons.rotation.z = Math.PI / 2;
  cons.position.set(0.2, 4.6, -0.9);
  xf.add(cons);
  xf.add(box(0.15, 0.9, 0.15, M.steelDark, -1.1, 4.05, -0.9));
  xf.add(box(0.15, 0.9, 0.15, M.steelDark, 1.4, 4.05, -0.9));
  const hvGeo = insulatorGeometry(1.9, 0.26, 8);
  const lvGeo = insulatorGeometry(0.9, 0.18, 4);
  const hvTops = [];
  const lvTops = [];
  [-1.4, 0, 1.4].forEach((x) => {
    const hv = new THREE.Mesh(hvGeo, M.porcelainBrown);
    hv.position.set(x, 3.8, 0.55); hv.castShadow = true; xf.add(hv);
    hvTops.push(new THREE.Vector3(x, 5.8, 0.55));
    const lv = new THREE.Mesh(lvGeo, M.porcelain);
    lv.position.set(x * 0.6 + 2.6, 2.0, 0.2); lv.rotation.z = -Math.PI / 2; lv.castShadow = true; xf.add(lv);
    lvTops.push(new THREE.Vector3(x * 0.6 + 3.6, 2.0, 0.2));
  });
  const xfPos = new THREE.Vector3(-20, 0.36, -6);
  xf.position.copy(xfPos);
  group.add(xf);

  // conductors: from the horizon to the pylon, then down to the HV bushings
  const conductorMat = M.conductor;
  const conductorCurves = [];
  attach.forEach((a, i) => {
    const aw = a.clone().add(pylon.position);
    const top = hvTops[i].clone().add(xfPos);
    const incoming = new THREE.CatmullRomCurve3([
      new THREE.Vector3(-95, aw.y + 2.4, aw.z),
      new THREE.Vector3(-62, aw.y - 1.2, aw.z),
      aw.clone().add(new THREE.Vector3(-0.01, 0, 0)),
    ]);
    const drop = new THREE.CatmullRomCurve3([
      aw,
      aw.clone().lerp(top, 0.5).add(new THREE.Vector3(0, -1.6, 0)),
      top,
    ]);
    group.add(new THREE.Mesh(new THREE.TubeGeometry(incoming, 60, 0.05, 6), conductorMat));
    group.add(new THREE.Mesh(new THREE.TubeGeometry(drop, 30, 0.05, 6), conductorMat));
    conductorCurves.push({ incoming, drop });
  });

  return {
    group,
    parts: {
      conductorMat, conductorCurves, pylonTop: new THREE.Vector3(-29, 17.4, -12),
      arcPoint: attach[1].clone().add(pylon.position).lerp(hvTops[1].clone().add(xfPos), 0.35),
      lvOut: lvTops[1].clone().add(xfPos),
    },
  };
}

// ---------------------------------------------------------------------------
// 2. PCC vacuum circuit breaker + protection relay cabinet
// ---------------------------------------------------------------------------
export function buildPcc(M) {
  const group = new THREE.Group();
  group.add(box(5.2, 0.4, 7.4, M.concrete, 0, 0.2, 0.9));
  const cab = box(3.2, 3.0, 2.6, M.steelDark, 0, 1.9, 0);
  group.add(cab);
  // panel seams + status strips on the front (+z)
  const stripMat = glow('#10B981', 2.2);
  for (let i = 0; i < 3; i++) group.add(box(0.7, 0.05, 0.02, stripMat, -1 + i * 1.0, 2.9, 1.31));
  group.add(box(3.0, 0.02, 0.02, M.steelLight, 0, 1.5, 1.31));

  const poles = [];
  const jaws = [];
  const arms = [];
  const contactMats = [];
  const tips = [];
  const interrupterMat = new THREE.MeshStandardMaterial({ color: 0x3a4b66, metalness: 0.4, roughness: 0.1, emissive: new THREE.Color(0x00f0ff), emissiveIntensity: 0.25 });
  const postGeo = insulatorGeometry(1.1, 0.2, 5);
  [-0.85, 0, 0.85].forEach((z) => {
    const pole = new THREE.Group();
    const post = new THREE.Mesh(postGeo, M.porcelain);
    post.position.set(-0.9, 3.4, 0); post.castShadow = true; pole.add(post);
    const vi = cyl(0.22, 0.22, 0.85, interrupterMat, 20);
    vi.position.set(-0.9, 4.95, 0); pole.add(vi);
    const post2 = new THREE.Mesh(postGeo, M.porcelain);
    post2.position.set(0.9, 3.4, 0); post2.castShadow = true; pole.add(post2);
    const jaw = box(0.3, 0.35, 0.3, M.galvanized, 0.9, 4.75, 0);       // fixed contact jaw
    pole.add(jaw);
    jaws.push(jaw);
    // moving arm hinged at the top of the interrupter
    const pivot = new THREE.Group();
    pivot.position.set(-0.9, 5.42, 0);
    const arm = box(1.86, 0.11, 0.13, M.galvanized, 0.93, 0, 0);
    pivot.add(arm);
    const tipMat = glow('#10B981', 3.2);
    const tip = new THREE.Mesh(new THREE.SphereGeometry(0.1, 12, 10), tipMat);
    tip.position.set(1.8, 0, 0);
    pivot.add(tip);
    tips.push(tip);
    pole.add(pivot);
    pole.position.z = z;
    group.add(pole);
    poles.push(pole); arms.push(pivot); contactMats.push(tipMat);
  });
  // status rings
  const ringMat = glow('#10B981', 3.0);
  const ring = new THREE.Mesh(new THREE.TorusGeometry(2.3, 0.045, 10, 96), ringMat);
  ring.rotation.x = Math.PI / 2; ring.position.set(0, 6.4, 0);
  group.add(ring);
  const ring2 = new THREE.Mesh(new THREE.TorusGeometry(1.7, 0.03, 8, 80), ringMat);
  ring2.rotation.x = Math.PI / 2; ring2.position.set(0, 6.75, 0);
  group.add(ring2);
  const baseRingMat = glow('#10B981', 1.6);
  const baseRing = new THREE.Mesh(new THREE.RingGeometry(2.9, 3.05, 96), baseRingMat);
  baseRing.rotation.x = -Math.PI / 2; baseRing.position.set(0, 0.42, 0);
  group.add(baseRing);

  // protection relay cabinet with a live screen
  const relay = new THREE.Group();
  relay.add(box(1.4, 2.6, 1.1, M.steel, 0, 1.7, 0));
  const scr = canvasTexture(512, 320, () => {});
  const screenMat = new THREE.MeshBasicMaterial({ map: scr.texture, toneMapped: false });
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(1.15, 0.72), screenMat);
  screen.position.set(0, 2.25, 0.56);
  relay.add(screen);
  const ledMat = glow('#10B981', 3);
  for (let i = 0; i < 4; i++) relay.add(box(0.08, 0.08, 0.02, ledMat, -0.4 + i * 0.27, 1.65, 0.56));
  relay.position.set(0, 0, 3.6);
  group.add(relay);

  group.position.set(-8, 0.36, 0);
  return { group, parts: { arms, jaws, tips, contactMats, ringMat, ring, ring2, baseRingMat, stripMat, ledMat, screen: scr, interrupterMat, relay } };
}

// ---------------------------------------------------------------------------
// 3. Main 400 V overhead busbar with gantries
// ---------------------------------------------------------------------------
export function buildBus(M) {
  const group = new THREE.Group();
  const x0 = -3; const x1 = 24; const y = 6.2;
  const busMat = M.bus;
  [-0.45, 0, 0.45].forEach((z) => {
    const rail = cyl(0.09, 0.09, x1 - x0, busMat, 10);
    rail.rotation.z = Math.PI / 2;
    rail.position.set((x0 + x1) / 2, y, z);
    group.add(rail);
  });
  const insGeo = insulatorGeometry(0.55, 0.12, 3);
  [-3, 6, 15, 24].forEach((x) => {
    group.add(box(0.28, 7.0, 0.28, M.steel, x, 3.5 + 0.36, -1.4));
    group.add(box(0.28, 7.0, 0.28, M.steel, x, 3.5 + 0.36, 1.4));
    group.add(box(0.3, 0.3, 3.2, M.steel, x, 7.2, 0));
    [-0.45, 0, 0.45].forEach((z) => {
      const ins = new THREE.Mesh(insGeo, M.porcelain);
      ins.rotation.x = Math.PI; ins.position.set(x, 7.05, z);
      group.add(ins);
    });
  });
  return { group, parts: { busMat, y, x0, x1 } };
}

// ---------------------------------------------------------------------------
// 4. Hospital critical-load tower
// ---------------------------------------------------------------------------
export function buildHospital(M) {
  const group = new THREE.Group();
  const win = canvasTexture(512, 1024, (g, w, h) => {
    g.fillStyle = '#000'; g.fillRect(0, 0, w, h);
    const cols = 8; const rows = 18;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const lit = Math.random() > 0.18;
        const warm = Math.random() > 0.75;
        g.fillStyle = lit ? (warm ? 'rgba(255,214,170,0.75)' : 'rgba(150,215,255,0.62)') : 'rgba(20,35,60,0.45)';
        g.fillRect(c * (w / cols) + 6, r * (h / rows) + 8, w / cols - 12, h / rows - 18);
      }
    }
  });
  const glassMat = M.glass.clone();
  glassMat.emissive = new THREE.Color(0xffffff);
  glassMat.emissiveMap = win.texture;
  glassMat.emissiveIntensity = 0.62;
  // podium
  const podiumMat = M.steel.clone(); podiumMat.color.set(0x222b3c);
  group.add(box(13, 3.2, 10.5, podiumMat, 0, 1.6 + 0.36, 0));
  group.add(box(13.2, 0.3, 10.7, M.steelLight, 0, 3.3 + 0.36, 0));
  // tower
  const tower = new THREE.Mesh(new THREE.BoxGeometry(8, 19, 8), glassMat);
  tower.position.set(0, 3.5 + 9.5 + 0.36, -0.5);
  tower.castShadow = true;
  group.add(tower);
  // vertical mullions
  const mulGeo = new THREE.BoxGeometry(0.12, 19.2, 0.12);
  const mul = new THREE.InstancedMesh(mulGeo, M.steelLight, 36);
  let k = 0;
  for (let i = 0; i <= 8; i++) {
    const t = -4 + i;
    [[t, 3.55], [t, -4.55], [4.05, t - 0.5], [-4.05, t - 0.5]].forEach(([x, z]) => {
      if (k < 36) mul.setMatrixAt(k++, new THREE.Matrix4().makeTranslation(x, 13.36, z));
    });
  }
  group.add(mul);
  // floor slabs
  for (let f = 0; f <= 6; f++) group.add(box(8.3, 0.12, 8.3, M.steelLight, 0, 3.6 + f * 3.15 + 0.36, -0.5));
  // roof + helipad
  group.add(box(8.4, 0.5, 8.4, M.steelDark, 0, 22.7 + 0.36, -0.5));
  const pad = cyl(3.3, 3.3, 0.18, M.concrete, 48);
  pad.position.set(0, 23.05 + 0.36, -0.5);
  group.add(pad);
  const padRingMat = glow('#10B981', 2.6);
  const padRing = new THREE.Mesh(new THREE.TorusGeometry(2.95, 0.06, 8, 80), padRingMat);
  padRing.rotation.x = Math.PI / 2; padRing.position.set(0, 23.2 + 0.36, -0.5);
  group.add(padRing);
  const crossMat = glow('#EAFBFF', 2.8);
  group.add(box(2.6, 0.06, 0.7, crossMat, 0, 23.2 + 0.36, -0.5));
  group.add(box(0.7, 0.06, 2.6, crossMat, 0, 23.2 + 0.36, -0.5));
  // life-support beacon (heartbeat)
  const mast = cyl(0.06, 0.08, 3.2, M.steelLight, 8);
  mast.position.set(3.4, 24.6 + 0.36, 2.7);
  group.add(mast);
  const beaconMat = glow('#10B981', 4);
  const beacon = new THREE.Mesh(new THREE.SphereGeometry(0.32, 20, 16), beaconMat);
  beacon.position.set(3.4, 26.3 + 0.36, 2.7);
  group.add(beacon);
  const haloMat = new THREE.MeshBasicMaterial({ color: 0x10b981, transparent: true, opacity: 0.4, side: THREE.DoubleSide, depthWrite: false, blending: THREE.AdditiveBlending });
  const halo = new THREE.Mesh(new THREE.RingGeometry(0.4, 0.55, 48), haloMat);
  halo.position.copy(beacon.position);
  group.add(halo);
  // facade medical cross sign
  const signMat = glow('#10B981', 3.2);
  group.add(box(1.6, 0.45, 0.08, signMat, 0, 2.2 + 0.36, 5.3));
  group.add(box(0.45, 1.6, 0.08, signMat, 0, 2.2 + 0.36, 5.3));
  // entrance canopy light
  const entranceMat = glow('#00F0FF', 1.8);
  group.add(box(6, 0.06, 0.06, entranceMat, 0, 3.0 + 0.36, 5.33));

  group.position.set(8, 0, -14);
  return { group, parts: { glassMat, padRingMat, crossMat, beaconMat, beacon, halo, haloMat, signMat, entranceMat } };
}

// ---------------------------------------------------------------------------
// 5. EV fast-charging bay
// ---------------------------------------------------------------------------
export function buildEv(M) {
  const group = new THREE.Group();
  group.add(box(15, 0.16, 9, M.concrete, 0, 0.44, 0));
  // parking lines
  const lineMat = glow('#9fb3d1', 0.5);
  for (let i = 0; i < 5; i++) group.add(box(0.08, 0.02, 4.4, lineMat, -6 + i * 3, 0.53, 1.6));
  // canopy
  group.add(box(14, 0.35, 7, M.steelDark, 0, 5.1, 0.6));
  [[-6.6, -2.4], [6.6, -2.4], [-6.6, 3.6], [6.6, 3.6]].forEach(([x, z]) => group.add(box(0.28, 4.8, 0.28, M.steel, x, 2.8, z)));
  const stripMat = glow('#00F0FF', 2.6);
  group.add(box(13.2, 0.05, 0.12, stripMat, 0, 4.9, -2.6));
  group.add(box(13.2, 0.05, 0.12, stripMat, 0, 4.9, 3.8));
  const screenMats = [];
  const ringMats = [];
  const underMats = [];
  for (let i = 0; i < 4; i++) {
    const x = -4.5 + i * 3;
    group.add(box(0.7, 1.9, 0.45, M.steel, x, 1.45, -1.4));
    const sm = glow('#00F0FF', 2.2);
    const scr = new THREE.Mesh(new THREE.PlaneGeometry(0.46, 0.5), sm);
    scr.position.set(x, 1.85, -1.17);
    group.add(scr);
    const rm = glow('#10B981', 2.8);
    const ring = new THREE.Mesh(new THREE.TorusGeometry(0.28, 0.035, 8, 32), rm);
    ring.position.set(x, 2.55, -1.17);
    group.add(ring);
    screenMats.push(sm); ringMats.push(rm);
    // parked EV
    const car = new THREE.Group();
    const paint = M.carPaint[i % M.carPaint.length];
    const body = box(1.9, 0.55, 4.2, paint, 0, 0.75, 0);
    car.add(body);
    const cabin = box(1.6, 0.5, 2.1, M.glass, 0, 1.25, -0.2);
    car.add(cabin);
    [[-0.95, -1.35], [0.95, -1.35], [-0.95, 1.4], [0.95, 1.4]].forEach(([wx, wz]) => {
      const wheel = cyl(0.36, 0.36, 0.26, M.rubber, 16);
      wheel.rotation.z = Math.PI / 2; wheel.position.set(wx, 0.45, wz);
      car.add(wheel);
    });
    const um = new THREE.MeshBasicMaterial({ color: 0x00f0ff, transparent: true, opacity: 0.55, depthWrite: false, blending: THREE.AdditiveBlending });
    const under = new THREE.Mesh(new THREE.PlaneGeometry(2.2, 4.4), um);
    under.rotation.x = -Math.PI / 2; under.position.y = 0.02;
    car.add(under);
    underMats.push(um);
    car.position.set(x, 0.43, 1.6);
    group.add(car);
  }
  group.position.set(8, 0, 13);
  return { group, parts: { stripMat, screenMats, ringMats, underMats } };
}

// ---------------------------------------------------------------------------
// 6. Solar PV array + BESS containers + grid-forming inverter
// ---------------------------------------------------------------------------
export function buildDer(M) {
  const group = new THREE.Group();
  const cells = canvasTexture(256, 160, (g, w, h) => {
    g.fillStyle = '#0a1d4a'; g.fillRect(0, 0, w, h);
    g.strokeStyle = 'rgba(140,180,255,0.35)'; g.lineWidth = 1.5;
    for (let x = 0; x <= w; x += w / 10) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); }
    for (let y = 0; y <= h; y += h / 6) { g.beginPath(); g.moveTo(0, y); g.lineTo(w, y); g.stroke(); }
    g.strokeStyle = 'rgba(200,220,255,0.5)'; g.lineWidth = 4; g.strokeRect(0, 0, w, h);
  });
  const pvMat = new THREE.MeshPhysicalMaterial({ map: cells.texture, metalness: 0.55, roughness: 0.22, clearcoat: 1.0, clearcoatRoughness: 0.03,
    emissive: new THREE.Color(0x2f6bff), emissiveMap: cells.texture, emissiveIntensity: 0.6 });
  pvMat.userData.reflect = 1.5;
  const rows = 5; const cols = 6;
  const panelGeo = new THREE.BoxGeometry(2.1, 0.06, 1.3);
  const panels = new THREE.InstancedMesh(panelGeo, pvMat, rows * cols);
  const legGeo = new THREE.BoxGeometry(0.08, 1, 0.08);
  const legs = new THREE.InstancedMesh(legGeo, M.galvanized, rows * cols * 2);
  let k = 0; let l = 0;
  const tilt = 0.42;                      // face south (+z), towards the default cameras
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = c * 2.25; const z = r * 2.6; const y = 1.25;
      const m = new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(tilt, 0, 0)), new THREE.Vector3(1, 1, 1));
      panels.setMatrixAt(k++, m);
      legs.setMatrixAt(l++, new THREE.Matrix4().compose(new THREE.Vector3(x, 0.85, z - 0.35), new THREE.Quaternion(), new THREE.Vector3(1, 1.0, 1)));
      legs.setMatrixAt(l++, new THREE.Matrix4().compose(new THREE.Vector3(x, 0.7, z + 0.35), new THREE.Quaternion(), new THREE.Vector3(1, 0.7, 1)));
    }
  }
  panels.castShadow = true; panels.receiveShadow = true;
  const pv = new THREE.Group();
  pv.add(panels); pv.add(legs);
  pv.position.set(18.5, 0.36, -18.5);
  group.add(pv);

  // BESS containers
  const ribs = canvasTexture(256, 128, (g, w, h) => {
    g.fillStyle = '#d6dbe4'; g.fillRect(0, 0, w, h);
    for (let x = 0; x < w; x += 8) { g.fillStyle = x % 16 ? 'rgba(0,0,0,0.10)' : 'rgba(255,255,255,0.10)'; g.fillRect(x, 0, 4, h); }
  });
  const contMat = new THREE.MeshPhysicalMaterial({ color: 0x9aa4b6, map: ribs.texture, metalness: 0.65, roughness: 0.36, clearcoat: 0.4, clearcoatRoughness: 0.25 });
  contMat.userData.reflect = 1.0;
  const leds = [];
  for (let i = 0; i < 3; i++) {
    const c = new THREE.Group();
    c.add(box(2.4, 2.6, 6, contMat, 0, 1.3 + 0.36, 0));
    const bar = [];
    for (let s = 0; s < 5; s++) {
      const mat = glow('#10B981', 3);
      const seg = box(0.06, 0.32, 0.9, mat, 1.23, 0.75 + s * 0.4 + 0.36, 1.8);
      c.add(seg);
      bar.push(mat);
    }
    // HVAC unit
    c.add(box(1.2, 0.5, 1.2, M.steelLight, 0, 2.85 + 0.36, -2));
    c.position.set(20 + i * 3.2, 0, 10.5);
    group.add(c);
    leds.push(bar);
  }
  // grid-forming inverter skid
  const inv = new THREE.Group();
  inv.add(box(3.0, 0.3, 2.2, M.concrete, 0, 0.5, 0));
  inv.add(box(2.2, 2.0, 1.4, M.steel, 0, 1.65, 0));
  const ventMat = glow('#8B5CF6', 2.0);
  for (let i = 0; i < 4; i++) inv.add(box(1.6, 0.06, 0.02, ventMat, 0, 1.2 + i * 0.28, 0.72));
  const coreMat = glow('#8B5CF6', 3.0);
  const core = new THREE.Mesh(new THREE.OctahedronGeometry(0.35, 0), coreMat);
  core.position.set(0, 3.15, 0);
  inv.add(core);
  inv.position.set(23, 0.36, 3.4);
  group.add(inv);

  // ground cables
  const cableMat = M.conduit;
  return {
    group,
    parts: { pvMat, leds, ventMat, coreMat, core, invPos: new THREE.Vector3(23, 0.9, 3.4), cableMat },
  };
}
