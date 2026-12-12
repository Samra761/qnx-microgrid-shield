// Simple steady-state power-flow model of the hospital microgrid.
// Inputs come from live telemetry (voltage, frequency, breaker states, PV %)
// or from the simulator. Output values are MODELLED, not measured.

import { PLANT } from './config.js';

const tanAcos = (pf) => Math.tan(Math.acos(Math.min(1, Math.max(0.01, pf))));

export function computeFlow(d, socPct = 80) {
  const closed = d.pcc_breaker === 'CLOSED';
  // 400 V bus side of the PCC (utility while closed, grid-forming island while open)
  const busV = d.bus_v_v ?? (closed ? d.voltage_v : (d.island_v_v ?? PLANT.v_nom));
  const busF = d.bus_f_hz ?? (closed ? d.frequency_hz : (d.island_f_hz ?? 50));
  const busRocof = d.bus_rocof_hz_s ?? (closed ? d.rocof_hz_s : (d.island_rocof_hz_s ?? 0));
  const vr = Math.max(0, busV) / PLANT.v_nom;

  // Loads: partly constant-power, partly constant-impedance (simple ZIP)
  const hospOn = d.critical_load !== 'SHED';
  const evOn = d.ev_load !== 'SHED';
  const hospP = hospOn ? PLANT.hosp_kw * (0.6 + 0.4 * vr * vr) : 0;
  const evP = evOn ? PLANT.ev_kw * (0.85 + 0.15 * vr) : 0;
  const hospQ = hospP * tanAcos(PLANT.hosp_pf);
  const evQ = evP * tanAcos(PLANT.ev_pf);
  const loadP = hospP + evP;
  const loadQ = hospQ + evQ;

  const pvP = PLANT.pv_kwp * Math.max(0, Math.min(100, d.pv_pct ?? 80)) / 100;

  let bessP; // + discharge, - charge
  let mode;
  if (closed) {
    const surplus = pvP - loadP;
    bessP = surplus > 0 ? -Math.min(surplus, PLANT.bess_charge_kw) : 0;
    // frequency-watt droop: under-frequency -> discharge to support the bus
    const f = d.frequency_hz;
    if (f < 49.9) bessP = Math.min(PLANT.bess_kw * Math.min(1, (49.9 - f) / 0.4), Math.max(0, loadP - pvP));
    else if (f > 50.1) bessP = -Math.min(PLANT.bess_charge_kw, PLANT.bess_charge_kw * (f - 50.1) / 0.4);
    if (socPct >= 99.5 && bessP < 0) bessP = 0;
    if (socPct <= 5 && bessP > 0) bessP = 0;
    mode = bessP > 1 ? 'GRID-FOLLOWING · f-W SUPPORT' : 'GRID-FOLLOWING';
  } else {
    bessP = Math.max(-PLANT.bess_kw, Math.min(PLANT.bess_kw, loadP - pvP));
    if (socPct <= 5 && bessP > 0) bessP = 0;
    mode = 'GRID-FORMING';
  }
  const derP = pvP + bessP;
  const pccP = closed ? loadP - derP : 0;                 // + import from utility
  const derQ = closed ? 0 : loadQ;                         // inverter supplies Q when islanded
  const pccQ = closed ? loadQ : 0;
  const s = (p, q) => Math.hypot(p, q);
  const pf = (p, q) => (s(p, q) > 0.01 ? Math.abs(p) / s(p, q) : 1);
  const amps = (p, q, v) => (v > 1 ? (s(p, q) * 1000) / (3 * v) : 0); // per phase, phase voltage

  const islandedThd = closed ? 0 : 1.2;
  return {
    busV, busF, busRocof, closed,
    utility: { p: pccP, q: pccQ, pf: pf(pccP, pccQ), i: amps(pccP, pccQ, d.voltage_v), thd: closed ? 2.4 : 0,
      v: d.voltage_v, f: d.frequency_hz },
    pcc: { p: pccP, q: pccQ, pf: pf(pccP, pccQ), i: amps(pccP, pccQ, busV) },
    hospital: { p: hospP, q: hospQ, pf: hospOn ? PLANT.hosp_pf : 1, i: amps(hospP, hospQ, busV),
      thd: hospOn ? PLANT.hosp_thd + islandedThd : 0, on: hospOn },
    ev: { p: evP, q: evQ, pf: evOn ? PLANT.ev_pf : 1, i: amps(evP, evQ, busV), thd: evOn ? PLANT.ev_thd + islandedThd : 0, on: evOn },
    der: { p: derP, q: derQ, pf: pf(derP, derQ), i: amps(derP, derQ, busV), thd: PLANT.pv_thd, pvP, bessP, mode, soc: socPct },
    load: { p: loadP, q: loadQ },
  };
}

// Integrate battery state of charge (percent) over dt seconds.
export function stepSoc(socPct, flow, dtS) {
  const kwh = (flow.der.bessP * dtS) / 3600;
  return Math.max(0, Math.min(100, socPct - (kwh / PLANT.bess_kwh) * 100));
}
