// Filterable protection event log with CSV / JSON report export.

import { $, $$, escapeHtml, nowStamp, download } from './util.js';

export const EVENT_TYPES = ['ALARM', 'TRIP', 'LOAD_SHED', 'SYNC_LOCKOUT', 'RECLOSE', 'SYNC', 'ISLAND', 'RTOS', 'COMMS', 'INFO'];
const FILTER_GROUPS = {
  ALARM: ['ALARM'], TRIP: ['TRIP'], LOAD_SHED: ['LOAD_SHED'], SYNC_LOCKOUT: ['SYNC_LOCKOUT'],
  RECLOSE: ['RECLOSE', 'SYNC', 'ISLAND'], SYSTEM: ['RTOS', 'COMMS', 'INFO'],
};
const SEVERITY = {
  ALARM: 'warning', TRIP: 'critical', LOAD_SHED: 'serious', SYNC_LOCKOUT: 'critical', RECLOSE: 'good',
  SYNC: 'info', ISLAND: 'serious', RTOS: 'info', COMMS: 'warning', INFO: 'info',
};

export class EventLog {
  constructor(root, { onCapture }) {
    this.root = root;
    this.list = $('#event-list', root);
    this.events = [];
    this.nextId = 1;
    this.onCapture = onCapture;
    this.active = new Set(Object.keys(FILTER_GROUPS));
    this.query = '';
    $$('.chip[data-filter]', root).forEach((chip) => {
      chip.addEventListener('click', () => {
        const k = chip.dataset.filter;
        if (this.active.has(k)) this.active.delete(k); else this.active.add(k);
        chip.setAttribute('aria-pressed', String(this.active.has(k)));
        this.render();
      });
    });
    $('#event-search', root).addEventListener('input', (e) => { this.query = e.target.value.toLowerCase(); this.render(); });
    this.list.addEventListener('click', (e) => {
      const b = e.target.closest('[data-capture]');
      if (b) this.onCapture(Number(b.dataset.capture));
    });
  }

  add(type, message, data = {}) {
    const ev = { id: this.nextId++, time: new Date(), type, message, source: data.source || '', relay_t_ms: data.t_ms ?? null, data };
    this.events.unshift(ev);
    if (this.events.length > 500) this.events.pop();
    this.render();
    return ev;
  }

  attachCapture(eventId, captureId) {
    const ev = this.events.find((e) => e.id === eventId);
    if (ev) { ev.captureId = captureId; this.render(); }
  }

  visible(ev) {
    const group = Object.entries(FILTER_GROUPS).find(([, types]) => types.includes(ev.type));
    if (!group || !this.active.has(group[0])) return false;
    return !this.query || `${ev.type} ${ev.message}`.toLowerCase().includes(this.query);
  }

  render() {
    const rows = this.events.filter((e) => this.visible(e)).slice(0, 200);
    $('#event-count', this.root).textContent = `${rows.length} / ${this.events.length}`;
    this.list.innerHTML = rows.map((e) => `
      <li class="ev ${SEVERITY[e.type]}">
        <time>${nowStamp(e.time)}</time>
        <span class="sev">${e.type.replace('_', ' ')}</span>
        <span class="msg">${escapeHtml(e.message)}</span>
        ${e.captureId ? `<button class="btn tiny" data-capture="${e.captureId}">Waveform</button>` : '<span></span>'}
      </li>`).join('') || '<li class="empty">No events match the current filters.</li>';
  }

  exportCsv() {
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const lines = ['timestamp_iso,type,message,source,relay_t_ms'];
    for (const e of [...this.events].reverse()) {
      lines.push([e.time.toISOString(), e.type, e.message, e.source, e.relay_t_ms ?? ''].map(esc).join(','));
    }
    download(`microgrid-events-${Date.now()}.csv`, lines.join('\r\n'), 'text/csv');
  }

  exportReport(context) {
    const report = {
      generator: 'qnx-microgrid-shield control center',
      generated_at: new Date().toISOString(),
      ...context,
      events: [...this.events].reverse().map((e) => ({
        timestamp: e.time.toISOString(), type: e.type, message: e.message, source: e.source,
        relay_t_ms: e.relay_t_ms, data: e.data,
      })),
    };
    download(`microgrid-report-${Date.now()}.json`, JSON.stringify(report, null, 2), 'application/json');
  }
}
