// Client for the local live bridge (dashboard/server.py) or a tunnel to it.

import { store } from './util.js';

const KEY = 'mgs.bridge';

export class Bridge {
  constructor() {
    const saved = store.get(KEY, {});
    this.base = (saved.base || '').replace(/\/+$/, '');   // '' = same origin
    this.token = saved.token || '';
    this.pref = saved.pref || 'auto';                      // auto | live | sim
  }

  save() {
    store.set(KEY, { base: this.base, token: this.token, pref: this.pref });
  }

  url(path) {
    return `${this.base}${path}`;
  }

  headers(json = false) {
    const h = {};
    if (json) h['Content-Type'] = 'application/json';
    if (this.token) h['X-Bridge-Token'] = this.token;
    return h;
  }

  async telemetry(timeoutMs = 1500) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(this.url('/api/telemetry'), {
        cache: 'no-store', signal: ctl.signal, headers: this.headers(false),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const ctype = res.headers.get('content-type') || '';
      if (!ctype.includes('application/json')) throw new Error('not a bridge (non-JSON response)');
      const body = await res.json();
      if (body.bridge !== 'qnx-microgrid-shield') throw new Error('unexpected response');
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  async proof(timeoutMs = 15000) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const res = await fetch(this.url('/api/proof'), { cache: 'no-store', signal: ctl.signal, headers: this.headers(false) });
      const body = await res.json().catch(() => ({}));
      if (!res.ok || !body.ok) throw new Error(body.error ? `${body.error} (HTTP ${res.status})` : `HTTP ${res.status}`);
      return body;
    } finally {
      clearTimeout(timer);
    }
  }

  async control(action, params = {}) {
    const res = await fetch(this.url('/api/control'), {
      method: 'POST', cache: 'no-store', headers: this.headers(true),
      body: JSON.stringify({ action, ...params }),
    });
    let body = {};
    try { body = await res.json(); } catch { /* non-JSON */ }
    if (!res.ok || !body.ok) {
      const err = body.error || (body.reply && body.reply.error) || `HTTP ${res.status}`;
      throw new Error(err);
    }
    return body.reply || body;
  }
}
