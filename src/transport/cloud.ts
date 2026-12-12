import type { Command, DeviceStatus, PanelId } from '../types';
import type { Transport, TransportHandlers } from './types';

export type CloudSource = 'mokxi' | 'wokwi' | 'real';

export interface CloudConfig {
  server: string; // the SolarMind server, e.g. https://solarmind-planner.<you>.workers.dev
  token: string; // APP_TOKEN, needed to send commands when the server sets one
  source: CloudSource;
}

/**
 * Talks to the ESP32 through our own server (server/src/hub.ts) instead of an MQTT broker.
 * The ESP32 (on wokwi.com or the real rig) posts readings to /api/readings/<source>;
 * the app polls /api/live/<source> and posts approved commands to /api/command/<source>.
 * Wokwi data is labelled simulated, the real rig's data measured.
 */
export class CloudTransport implements Transport {
  readonly kind = 'cloud' as const;
  private timer?: ReturnType<typeof setInterval>;
  private lastSeq = -1;
  private h?: TransportHandlers;
  private failures = 0;
  constructor(private cfg: CloudConfig) {}

  private url(kind: string) {
    return `${this.cfg.server.replace(/\/+$/, '')}/api/${kind}/${this.cfg.source}`;
  }

  start(h: TransportHandlers) {
    this.h = h;
    h.onLink('connecting', this.cfg.server);
    const poll = () => this.poll().catch((e) => {
      this.failures++;
      if (this.failures >= 2) h.onLink('offline', `Server unreachable: ${e?.message ?? e}`);
    });
    this.timer = setInterval(poll, 1500);
    poll();
  }

  private async poll() {
    const h = this.h!;
    const res = await fetch(this.url('live'));
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const j = await res.json();
    this.failures = 0;
    const label = this.cfg.source === 'real' ? 'Real ESP32' : `${this.cfg.source === 'mokxi' ? 'Mokxi' : 'Wokwi'} ESP32 (simulated)`;
    if (!j.online) {
      h.onLink('offline', j.lastSeen ? `${label} silent for ${Math.round((Date.now() - j.lastSeen) / 1000)} s` : `${label} has not sent anything yet`);
      return;
    }
    h.onLink('online', label);
    if (j.seq === this.lastSeq || !j.latest) return;
    this.lastSeq = j.seq;
    // Server time of arrival, shifted onto this device's clock.
    const ts = Date.now() - Math.max(0, j.now - j.latest.ts);
    const simulated = this.cfg.source !== 'real';
    const num = (v: unknown, d = NaN) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
    for (const id of ['A', 'B'] as PanelId[]) {
      const p = j.latest.panels?.[id];
      if (!p) continue;
      h.onRaw?.(`${this.cfg.source}/${id}/telemetry`, JSON.stringify(p));
      h.onTelemetry({
        panel: id, ts, source: simulated ? 'simulated' : 'measured',
        voltage: num(p.voltage), current: num(p.current), irradiance: num(p.irradiance),
        moduleTemp: num(p.moduleTemp), ambientTemp: num(p.ambientTemp, num(p.moduleTemp)),
        dust: num(p.dust, 0), dustSource: num(p.dust, 0) > 0 ? (simulated ? 'simulated' : 'sensor') : undefined, tilt: num(p.tilt, 0),
      });
    }
    const s = j.latest.status;
    if (s) {
      h.onRaw?.(`${this.cfg.source}/B/status`, JSON.stringify(s));
      h.onStatus({ panel: 'B', state: s.state, progress: num(s.progress, 0), endStopOk: s.endStopOk !== false, windOk: s.windOk !== false, estop: !!s.estop || !!j.estop, reason: s.reason } as DeviceStatus);
    }
    h.onRaw?.(`${this.cfg.source}/estop`, j.estop ? '1' : '0');
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  private async post(kind: string, body: unknown) {
    try {
      const res = await fetch(this.url(kind), {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(this.cfg.token ? { 'X-SolarMind-Token': this.cfg.token } : {}) },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const j = await res.json().catch(() => ({}));
        this.h?.onStatus({ panel: 'B', state: 'fault', progress: 0, endStopOk: true, windOk: true, estop: false, reason: `server refused: ${j.error ?? res.status}` });
      }
    } catch (e: any) {
      this.h?.onLink('offline', `Could not send command: ${e?.message ?? e}`);
    }
  }

  send(cmd: Command) {
    this.post('command', cmd);
  }

  resetEstop() {
    this.post('estop', { on: false });
  }
}
