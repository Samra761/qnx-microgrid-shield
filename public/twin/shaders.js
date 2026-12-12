// GLSL environment for the digital twin: aurora sky dome, cyber-grid floor,
// floating energy dust. All take a `uMood` colour that the scene eases
// towards the current grid state (cyan / amber / crimson-violet).

import * as THREE from 'three';

const NOISE = /* glsl */`
  float hash(vec3 p) { p = fract(p * 0.3183099 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
  float noise(vec3 x) {
    vec3 i = floor(x); vec3 f = fract(x); f = f * f * (3.0 - 2.0 * f);
    return mix(mix(mix(hash(i + vec3(0,0,0)), hash(i + vec3(1,0,0)), f.x),
                   mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
               mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x),
                   mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z);
  }
  float fbm(vec3 p) { float v = 0.0; float a = 0.5; for (int i = 0; i < 5; i++) { v += a * noise(p); p *= 2.03; a *= 0.5; } return v; }
`;

export function createSky() {
  const uniforms = {
    uTime: { value: 0 },
    uMood: { value: new THREE.Color('#00F0FF') },
    uAccent: { value: new THREE.Color('#8B5CF6') },
    uAlarm: { value: 0 },
  };
  const mat = new THREE.ShaderMaterial({
    uniforms,
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    vertexShader: /* glsl */`
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        vec4 p = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        gl_Position = p.xyww;
      }`,
    fragmentShader: /* glsl */`
      uniform float uTime; uniform vec3 uMood; uniform vec3 uAccent; uniform float uAlarm;
      varying vec3 vDir;
      ${NOISE}
      void main() {
        vec3 d = normalize(vDir);
        float h = d.y;
        vec3 base = mix(vec3(0.010, 0.016, 0.045), vec3(0.030, 0.034, 0.105), smoothstep(-0.15, 0.75, h));
        vec3 col = base;
        // volumetric horizon glow
        col += uMood * 0.045 * exp(-abs(h - 0.02) * 10.0);
        col += uAccent * 0.022 * exp(-abs(h - 0.18) * 4.0);
        // aurora curtains
        vec2 p = d.xz / max(h + 0.28, 0.05);
        float n = fbm(vec3(p * 0.9 + vec2(uTime * 0.012, 0.0), uTime * 0.035));
        float curtain = smoothstep(0.42, 0.78, n) * smoothstep(0.04, 0.30, h) * (1.0 - smoothstep(0.50, 0.92, h));
        float streak = 0.55 + 0.45 * sin(p.x * 3.0 + n * 6.0 + uTime * 0.25);
        col += mix(uMood, uAccent, 0.45 + 0.25 * sin(uTime * 0.07)) * curtain * streak * (0.16 + 0.10 * uAlarm);
        // stars
        vec3 sp = floor(d * 420.0);
        float s = hash(sp);
        col += vec3(0.75, 0.85, 1.0) * step(0.9982, s) * smoothstep(0.08, 0.45, h) * (0.5 + 0.5 * sin(uTime * 2.0 + s * 100.0));
        gl_FragColor = vec4(col, 1.0);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(400, 48, 24), mat);
  mesh.frustumCulled = false;
  mesh.renderOrder = -10;
  return { mesh, uniforms };
}

export function createGridFloor() {
  const uniforms = {
    uTime: { value: 0 },
    uMood: { value: new THREE.Color('#00F0FF') },
    uPulse: { value: 0 },
    uShockCenter: { value: new THREE.Vector2(0, 0) },
    uShockColor: { value: new THREE.Color('#EF4444') },
  };
  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    fog: false,
    vertexShader: /* glsl */`
      varying vec3 vWorld;
      void main() {
        vec4 w = modelMatrix * vec4(position, 1.0);
        vWorld = w.xyz;
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */`
      uniform float uTime; uniform vec3 uMood; uniform float uPulse; uniform vec2 uShockCenter; uniform vec3 uShockColor;
      varying vec3 vWorld;
      float gridLine(vec2 p, float s, float w) {
        vec2 q = p / s;
        vec2 g = abs(fract(q - 0.5) - 0.5) / (fwidth(q) * w);
        return 1.0 - min(min(g.x, g.y), 1.0);
      }
      void main() {
        float d = length(vWorld.xz);
        float fade = exp(-d * 0.016);
        float g = gridLine(vWorld.xz, 2.5, 1.0) * 0.30 + gridLine(vWorld.xz, 12.5, 1.4) * 0.70;
        float rings = pow(max(0.0, 1.0 - abs(fract(d * 0.025 - uTime * 0.06) - 0.5) * 10.0), 3.0) * 0.6;
        float ds = length(vWorld.xz - uShockCenter);
        float shock = uPulse * uPulse * exp(-abs(ds - (1.0 - uPulse) * 120.0) * 0.12) * (0.4 + g * 1.6);
        vec3 col = uMood * (g * 0.34 * fade + rings * fade * 0.14) + uShockColor * shock * 2.2 + uMood * 0.045 * exp(-d * 0.035);
        float alpha = clamp(0.85 * fade + 0.2, 0.0, 1.0);
        gl_FragColor = vec4(col + vec3(0.006, 0.010, 0.028), alpha);
      }`,
  });
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(700, 700, 1, 1), mat);
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.y = -2.2;
  mesh.renderOrder = -5;
  return { mesh, uniforms };
}

export function createDust(count = 1400) {
  const pos = new Float32Array(count * 3);
  const seed = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const r = 8 + Math.random() * 90;
    const a = Math.random() * Math.PI * 2;
    pos[i * 3] = Math.cos(a) * r;
    pos[i * 3 + 1] = Math.random() * 40 - 1;
    pos[i * 3 + 2] = Math.sin(a) * r;
    seed[i] = Math.random();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
  const uniforms = {
    uTime: { value: 0 },
    uMood: { value: new THREE.Color('#00F0FF') },
    uPixel: { value: Math.min(window.devicePixelRatio || 1, 2) },
  };
  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */`
      uniform float uTime; uniform float uPixel; attribute float aSeed; varying float vA;
      void main() {
        vec3 p = position;
        float t = uTime * (0.15 + aSeed * 0.25);
        p.x += sin(t + aSeed * 40.0) * 1.5;
        p.z += cos(t * 0.8 + aSeed * 20.0) * 1.5;
        p.y = mod(p.y + uTime * (0.25 + aSeed * 0.5), 40.0) - 1.0;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (1.2 + aSeed * 2.2) * uPixel * (60.0 / -mv.z);
        vA = (0.35 + 0.65 * fract(aSeed * 7.0)) * smoothstep(-1.0, 4.0, p.y) * (1.0 - smoothstep(30.0, 39.0, p.y));
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uMood; varying float vA;
      void main() {
        float d = length(gl_PointCoord - 0.5);
        float a = smoothstep(0.5, 0.0, d) * vA;
        gl_FragColor = vec4(uMood * 1.4, a * 0.55);
      }`,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  return { mesh: points, uniforms };
}

// Soft additive point sprites used by power-flow packets and sparks.
export function createPacketMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: { uPixel: { value: Math.min(window.devicePixelRatio || 1, 2) } },
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexColors: true,
    vertexShader: /* glsl */`
      uniform float uPixel; attribute float aSize; varying vec3 vColor; varying float vAlpha;
      void main() {
        vColor = color;
        vAlpha = aSize > 0.0 ? 1.0 : 0.0;
        vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = aSize * uPixel * (90.0 / -mv.z);
      }`,
    fragmentShader: /* glsl */`
      varying vec3 vColor; varying float vAlpha;
      void main() {
        float d = length(gl_PointCoord - 0.5);
        float core = smoothstep(0.5, 0.0, d);
        float hot = smoothstep(0.22, 0.0, d);
        gl_FragColor = vec4(vColor * (core * 1.6 + hot * 2.4), core * vAlpha);
      }`,
  });
}

// ---------------------------------------------------------------------------
// AC travelling-wave energy tube. Wraps a conductor / conduit path; crests
// travel at a speed set by |kW| x f/50 (sign = power direction), the tube
// breathes with the bus voltage and brightness follows the load.
// ---------------------------------------------------------------------------
export function createEnergyTubeMaterial(color = '#00F0FF') {
  const uniforms = {
    uColor: { value: new THREE.Color(color) },
    uPhase: { value: 0 },          // integrated on the CPU (direction aware)
    uWaves: { value: 6 },          // crests along the whole tube
    uAmp: { value: 0.04 },         // radial breathing (world units)
    uIntensity: { value: 1 },
    uTime: { value: 0 },
  };
  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */`
      uniform float uPhase; uniform float uWaves; uniform float uAmp;
      varying vec2 vUv; varying vec3 vN; varying vec3 vV;
      void main() {
        vUv = uv;
        float s = sin(6.2831853 * (uv.x * uWaves - uPhase));
        vec3 p = position + normal * uAmp * (0.5 + 0.5 * s);
        vec4 w = modelMatrix * vec4(p, 1.0);
        vN = normalize(mat3(modelMatrix) * normal);
        vV = normalize(cameraPosition - w.xyz);
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uColor; uniform float uPhase; uniform float uWaves; uniform float uIntensity; uniform float uTime;
      varying vec2 vUv; varying vec3 vN; varying vec3 vV;
      void main() {
        float s = sin(6.2831853 * (vUv.x * uWaves - uPhase));
        float crest = pow(max(0.0, s), 8.0);
        float fres = pow(1.0 - abs(dot(normalize(vN), normalize(vV))), 1.6);
        float ends = smoothstep(0.0, 0.035, vUv.x) * smoothstep(1.0, 0.965, vUv.x);
        float shimmer = 0.85 + 0.15 * sin(vUv.y * 6.2831853 * 3.0 + uTime * 9.0 + vUv.x * 40.0);
        float a = (0.07 + 0.22 * (0.5 + 0.5 * s) + crest * 0.95) * (0.3 + 0.7 * fres) * ends * uIntensity * shimmer;
        vec3 col = uColor * (0.7 + crest * 2.6 + fres * 0.6);
        gl_FragColor = vec4(col, clamp(a, 0.0, 1.0));
      }`,
  });
  return { material: mat, uniforms };
}

// ---------------------------------------------------------------------------
// Soft volumetric light cone (additive, fresnel + vertical gradient), with a
// matching light pool on the ground.
// ---------------------------------------------------------------------------
export function createLightCone({ top, height, rTop = 0.25, rBottom = 3, color = '#00F0FF', intensity = 1 }) {
  const group = new THREE.Group();
  const uniforms = { uColor: { value: new THREE.Color(color) }, uIntensity: { value: intensity }, uTime: { value: 0 } };
  const geo = new THREE.CylinderGeometry(rTop, rBottom, height, 48, 1, true);
  geo.translate(0, -height / 2, 0);
  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    side: THREE.DoubleSide,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */`
      varying vec2 vUv; varying vec3 vN; varying vec3 vV;
      void main() {
        vUv = uv;
        vec4 w = modelMatrix * vec4(position, 1.0);
        vN = normalize(mat3(modelMatrix) * normal);
        vV = normalize(cameraPosition - w.xyz);
        gl_Position = projectionMatrix * viewMatrix * w;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uColor; uniform float uIntensity; uniform float uTime;
      varying vec2 vUv; varying vec3 vN; varying vec3 vV;
      void main() {
        float facing = abs(dot(normalize(vN), normalize(vV)));
        float soft = pow(facing, 1.8);
        float vert = pow(vUv.y, 1.4) * 0.85 + 0.15 * smoothstep(0.0, 0.12, vUv.y);
        float dust = 0.88 + 0.12 * sin(vUv.y * 24.0 - uTime * 1.7 + vUv.x * 18.0);
        float a = soft * vert * dust * uIntensity * 0.16;
        gl_FragColor = vec4(uColor, a);
      }`,
  });
  const cone = new THREE.Mesh(geo, mat);
  cone.renderOrder = 5;
  group.add(cone);
  const poolMat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */`varying vec2 vUv; void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`,
    fragmentShader: /* glsl */`
      uniform vec3 uColor; uniform float uIntensity; varying vec2 vUv;
      void main() { float d = length(vUv - 0.5) * 2.0; float a = smoothstep(1.0, 0.0, d); gl_FragColor = vec4(uColor, a * a * 0.22 * uIntensity); }`,
  });
  const pool = new THREE.Mesh(new THREE.PlaneGeometry(rBottom * 2.3, rBottom * 2.3), poolMat);
  pool.rotation.x = -Math.PI / 2;
  pool.position.y = -height + 0.03;
  pool.renderOrder = 4;
  group.add(pool);
  group.position.copy(top);
  return { group, uniforms };
}

// ---------------------------------------------------------------------------
// Rising atmospheric energy motes above live equipment (GPU-animated).
// emitters: [{ x, z, r, h, n }]
// ---------------------------------------------------------------------------
export function createRisingMotes(emitters) {
  const total = emitters.reduce((a, e) => a + e.n, 0);
  const pos = new Float32Array(total * 3);
  const seed = new Float32Array(total);
  const height = new Float32Array(total);
  let k = 0;
  for (const e of emitters) {
    for (let i = 0; i < e.n; i++, k++) {
      const a = Math.random() * Math.PI * 2;
      const r = Math.sqrt(Math.random()) * e.r;
      pos[k * 3] = e.x + Math.cos(a) * r;
      pos[k * 3 + 1] = e.y ?? 0.5;
      pos[k * 3 + 2] = e.z + Math.sin(a) * r;
      seed[k] = Math.random();
      height[k] = e.h;
    }
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
  geo.setAttribute('aH', new THREE.BufferAttribute(height, 1));
  const uniforms = {
    uTime: { value: 0 },
    uColor: { value: new THREE.Color('#00F0FF') },
    uEnergy: { value: 1 },
    uPixel: { value: Math.min(window.devicePixelRatio || 1, 1.5) },
  };
  const mat = new THREE.ShaderMaterial({
    uniforms,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    vertexShader: /* glsl */`
      uniform float uTime; uniform float uPixel; uniform float uEnergy; attribute float aSeed; attribute float aH; varying float vA;
      void main() {
        vec3 p = position;
        float speed = 0.6 + aSeed * 1.2;
        float life = fract(uTime * speed / aH + aSeed);
        p.y += life * aH;
        p.x += sin(uTime * 0.9 + aSeed * 30.0) * 0.35 * life;
        p.z += cos(uTime * 0.7 + aSeed * 17.0) * 0.35 * life;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_Position = projectionMatrix * mv;
        gl_PointSize = (1.4 + aSeed * 1.8) * uPixel * (70.0 / -mv.z);
        vA = smoothstep(0.0, 0.15, life) * (1.0 - smoothstep(0.6, 1.0, life)) * uEnergy;
      }`,
    fragmentShader: /* glsl */`
      uniform vec3 uColor; varying float vA;
      void main() {
        float d = length(gl_PointCoord - 0.5);
        float a = smoothstep(0.5, 0.0, d) * vA;
        gl_FragColor = vec4(uColor * 1.8, a * 0.7);
      }`,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  return { mesh: points, uniforms };
}
