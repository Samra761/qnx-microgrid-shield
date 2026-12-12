// Power-flow visualisation along conductors, conduits and the busbar:
//   * AC travelling-wave energy tubes (custom shader): crest speed follows
//     |kW| x f/50, crest direction follows the sign of the power flow
//     (reverse flow from PV + BESS runs backwards), the tube breathes with
//     the bus voltage and its brightness follows the load.
//   * Small energy packets riding inside the tubes.

import * as THREE from 'three';
import { createPacketMaterial, createEnergyTubeMaterial } from './shaders.js';

const LUT = 160;
const WAVELENGTH = 3.2;            // world units between crests

export class FlowNetwork {
  constructor(scene) {
    this.paths = [];
    this.scene = scene;
    this.points = null;
    this.time = 0;
  }

  // curve: THREE.Curve, opts: { density, size, conduitMat, radius, sheath }
  add(id, curve, { density = 0.8, size = 1.6, conduitMat = null, radius = 0.07, sheath = null } = {}) {
    const len = curve.getLength();
    const n = Math.max(4, Math.round(len * density));
    const lut = curve.getSpacedPoints(LUT);
    let conduit = null;
    const segs = Math.max(24, Math.round(len * 4));
    if (conduitMat) {
      conduit = new THREE.Mesh(new THREE.TubeGeometry(curve, segs, radius, 8, false), conduitMat);
      this.scene.add(conduit);
    }
    const sheathR = sheath ?? radius * 2.4;
    const tube = createEnergyTubeMaterial();
    const tubeMesh = new THREE.Mesh(new THREE.TubeGeometry(curve, segs, sheathR, 12, false), tube.material);
    tubeMesh.renderOrder = 3;
    tubeMesh.frustumCulled = false;
    this.scene.add(tubeMesh);
    tube.uniforms.uWaves.value = Math.max(1, len / WAVELENGTH);
    this.paths.push({ id, curve, lut, len, n, size, phase: Math.random(), wavePhase: Math.random(), kw: 0, vr: 1,
      color: new THREE.Color('#00F0FF'), target: new THREE.Color('#00F0FF'), alive: 1, conduit,
      tube, tubeMesh, sheathR, glow: 0 });
  }

  build() {
    const total = this.paths.reduce((a, p) => a + p.n, 0);
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(total * 3), 3));
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(total * 3), 3));
    geo.setAttribute('aSize', new THREE.BufferAttribute(new Float32Array(total), 1));
    this.points = new THREE.Points(geo, createPacketMaterial());
    this.points.frustumCulled = false;
    this.scene.add(this.points);
  }

  // kw: signed flow along the curve direction; color: THREE.Color; vr: V / 230
  set(id, kw, color, alive = 1, vr = 1) {
    const p = this.paths.find((x) => x.id === id);
    if (!p) return;
    p.kw = kw;
    p.target.copy(color);
    p.alive = alive;
    p.vr = vr;
  }

  update(dt, freqFactor = 1) {
    if (!this.points) return;
    this.time += dt;
    const pos = this.points.geometry.attributes.position.array;
    const col = this.points.geometry.attributes.color.array;
    const siz = this.points.geometry.attributes.aSize.array;
    let k = 0;
    const tmp = new THREE.Vector3();
    for (const p of this.paths) {
      p.color.lerp(p.target, Math.min(1, dt * 4));
      const mag = Math.abs(p.kw);
      const flowing = mag >= 0.5 && p.alive > 0.01;
      // an energized line with ~0 kW still carries voltage: keep a slow, dim pulse
      // instead of freezing (dark only when the line is dead)
      const idle = !flowing && p.alive > 0.01;
      if (flowing) p.lastDir = Math.sign(p.kw);
      const dir = flowing ? Math.sign(p.kw) : (p.lastDir || 1);

      // travelling wave: crests per second ~ load, scaled by grid frequency
      const crestRate = flowing ? (0.45 + Math.min(mag, 400) / 140) * freqFactor : idle ? 0.3 * freqFactor : 0;
      p.wavePhase = (p.wavePhase + dir * crestRate * dt + 1000) % 1;
      const targetGlow = p.alive > 0.01 ? (flowing ? 0.35 + Math.min(1, mag / 160) * 0.9 : 0.12) * p.alive : 0;
      p.glow += (targetGlow - p.glow) * Math.min(1, dt * 6);
      const u = p.tube.uniforms;
      u.uPhase.value = p.wavePhase;
      u.uColor.value.copy(p.color);
      u.uIntensity.value = p.glow;
      u.uAmp.value = p.sheathR * 0.55 * Math.max(0, Math.min(1.3, p.vr));
      u.uTime.value = this.time;
      p.tubeMesh.visible = p.glow > 0.005;

      // packets
      const speed = flowing ? (2.5 + Math.min(mag, 400) * 0.05) * freqFactor : idle ? 1.6 * freqFactor : 0;   // world units / s
      p.phase = (p.phase + (dir * speed * dt) / p.len + 1) % 1;
      for (let i = 0; i < p.n; i++) {
        const uu = (p.phase + i / p.n) % 1;
        const f = uu * LUT;
        const i0 = Math.floor(f);
        const i1 = Math.min(LUT, i0 + 1);
        tmp.copy(p.lut[i0]).lerp(p.lut[i1], f - i0);
        pos[k * 3] = tmp.x; pos[k * 3 + 1] = tmp.y; pos[k * 3 + 2] = tmp.z;
        const edge = Math.min(1, uu * 8, (1 - uu) * 8);
        const b = flowing ? p.alive * edge : idle ? p.alive * edge * 0.45 : 0;
        col[k * 3] = p.color.r * b; col[k * 3 + 1] = p.color.g * b; col[k * 3 + 2] = p.color.b * b;
        siz[k] = flowing ? p.size * (0.7 + 0.3 * Math.min(1, mag / 150)) : idle ? p.size * 0.6 : 0;
        k++;
      }
    }
    this.points.geometry.attributes.position.needsUpdate = true;
    this.points.geometry.attributes.color.needsUpdate = true;
    this.points.geometry.attributes.aSize.needsUpdate = true;
  }
}
