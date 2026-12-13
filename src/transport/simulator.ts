import type { Command, DeviceStatus, PanelId, Scenario } from '../types';
import type { Transport, TransportHandlers } from './types';

interface SimPanel {
  soiling: number; // 0..1 fraction of light blocked
  tilt: number;
  targetTilt: number;
  state: DeviceStatus['state'];
  progress: number;
  seed: number;
}

const OPTIMAL_TILT = 28;
const rnd = (a: number, b: number) => a + Math.random() * (b - a);

/**
 * Two-panel lab rig simulator (Panel A = fixed baseline, Panel B = brush + tilt),
 * matching the Phase Two prototype in the brief. Every value it emits is labelled 'simulated'.
 */
export class SimulatorTransport implements Transport {
  readonly kind = 'simulator' as const;
  private h?: TransportHandlers;
  private timer?: ReturnType<typeof setInterval>;
  private tick = 0;
  private scenario: Scenario = 'normal';
  private estop = false;
  private panels: Record<PanelId, SimPanel> = {
    A: { soiling: 0.03, tilt: OPTIMAL_TILT, targetTilt: OPTIMAL_TILT, state: 'idle', progress: 0, seed: 11 },
    B: { soiling: 0.035, tilt: 18, targetTilt: 18, state: 'idle', progress: 0, seed: 29 },
  };

  start(h: TransportHandlers) {
    this.h = h;
    h.onLink('connecting');
    setTimeout(() => h.onLink('online', 'Simulated ESP32 rig'), 400);
    this.timer = setInterval(() => this.step(), 1000);
    this.step();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Air temperature from the weather tool, so the simulated rig and the forecast agree. */
  private airC = 31;
  setAirTemp(t: number) {
    if (Number.isFinite(t)) this.airC = t;
  }

  setScenario(s: Scenario) {
    this.scenario = s;
    if (s === 'dusty') {
      this.panels.A.soiling = Math.max(this.panels.A.soiling, 0.19);
      this.panels.B.soiling = Math.max(this.panels.B.soiling, 0.21);
    }
    if (s === 'normal') {
      this.estop = false;
      this.h?.onLink('online', 'Simulated ESP32 rig');
    }
    if (s === 'link_loss') this.h?.onLink('offline', 'No telemetry from ESP32');
    else if (this.timer) this.h?.onLink('online', 'Simulated ESP32 rig');
  }

  send(cmd: Command) {
    const p = this.panels[cmd.panel];
    if (cmd.action === 'stop') {
      this.estop = true;
      this.panels.A.state = 'stopped';
      this.panels.B.state = 'stopped';
      this.emitStatus();
      return;
    }
    // Controller-side safety checks, independent of the app.
    if (this.estop || this.scenario === 'sensor_fault' || this.scenario === 'link_loss') {
      p.state = 'fault';
      this.emitStatus();
      return;
    }
    if (cmd.panel === 'A') return; // baseline has no actuators
    if (Date.now() > cmd.expiresAt) return; // expired approval
    if (cmd.action === 'clean') {
      p.state = 'cleaning';
      p.progress = 0;
    } else if (cmd.action === 'tilt' && cmd.targetTilt !== undefined) {
      p.targetTilt = Math.max(5, Math.min(45, cmd.targetTilt)); // end stops
      p.state = 'tilting';
      p.progress = 0;
    }
    this.emitStatus();
  }

  resetEstop() {
    this.estop = false;
    for (const id of ['A', 'B'] as PanelId[]) if (this.panels[id].state !== 'idle') this.panels[id].state = 'idle';
    this.emitStatus();
  }

  private step() {
    if (!this.h) return;
    this.tick++;
    const now = Date.now();
    if (this.scenario === 'link_loss') return; // nothing arrives

    // Sun: high-noon lab lamp / clear day with gentle drift, clouds make it drop and flicker.
    const base = this.scenario === 'cloudy' ? rnd(180, 320) : 860 + 40 * Math.sin(this.tick / 40) + rnd(-12, 12);
    const ambient = this.airC + 0.5 * Math.sin(this.tick / 90);

    for (const id of ['A', 'B'] as PanelId[]) {
      const p = this.panels[id];
      // Dust accumulates slowly (accelerated for the demo), faster in the dusty scenario.
      p.soiling = Math.min(0.45, p.soiling + (this.scenario === 'dusty' ? 0.0004 : 0.00006));

      if (p.state === 'cleaning') {
        p.progress = Math.min(1, p.progress + 0.12);
        p.soiling = Math.max(0.01, p.soiling * 0.75);
        if (p.progress >= 1) {
          p.state = 'idle';
          p.soiling = 0.01;
        }
      } else if (p.state === 'tilting') {
        const d = p.targetTilt - p.tilt;
        p.tilt += Math.sign(d) * Math.min(Math.abs(d), 2.5);
        p.progress = 1 - Math.abs(p.targetTilt - p.tilt) / 30;
        if (Math.abs(p.targetTilt - p.tilt) < 0.1) {
          p.tilt = p.targetTilt;
          p.state = 'idle';
          p.progress = 1;
        }
      }

      // Plane-of-array irradiance depends on tilt (≈13 % lower at 7° vs 28°, Irbid study).
      const dTilt = p.tilt - OPTIMAL_TILT;
      const poa = Math.max(0, base * (1 - 0.0003 * dTilt * dTilt));
      const moduleTemp = ambient + poa * 0.028 + rnd(-0.3, 0.3) + (this.scenario === 'hotspot' && id === 'B' ? 3 : 0);
      const cellT = moduleTemp + (poa / 1000) * 3;
      const hotspotLoss = this.scenario === 'hotspot' && id === 'B' ? 0.11 : 0;
      // Lab irradiance sensor sits beside the panel, so it sees clean light; soiling only hits the panel.
      let power = 5 * (poa / 1000) * (1 - 0.004 * (cellT - 25)) * (1 - p.soiling) * (1 - hotspotLoss) * rnd(0.985, 1.015);
      if (p.state === 'cleaning') power *= 0.6; // brush shades the cells
      let voltage = 17.2 + rnd(-0.15, 0.15) - 0.05 * (cellT - 25);
      let current = power / voltage;
      let mt = moduleTemp;
      if (this.scenario === 'sensor_fault' && id === 'B') {
        voltage = -1; // open ADC line
        current = 0;
        mt = 150 + rnd(0, 20);
      }
      const dust = (this.scenario === 'dusty' ? 175 : 38) + rnd(-8, 8);

      this.h.onTelemetry({
        panel: id,
        ts: now,
        voltage: +voltage.toFixed(2),
        current: +current.toFixed(3),
        irradiance: +poa.toFixed(0),
        moduleTemp: +mt.toFixed(1),
        ambientTemp: +ambient.toFixed(1),
        dust: +dust.toFixed(0),
        tilt: +p.tilt.toFixed(1),
        dustSource: 'simulated',
        source: 'simulated',
      });

      if (this.tick % 3 === 1) this.emitThermal(id, moduleTemp, p.soiling);
      if (this.tick % 5 === 1) this.h.onPhoto({ panel: id, ts: now, soiling: p.soiling, seed: p.seed });
    }
    this.emitStatus();
  }

  private masks: Partial<Record<PanelId, number[]>> = {};
  /** Fixed, irregular dust-clump pattern per panel (0..1 per thermal pixel). */
  private dustMask(id: PanelId) {
    if (this.masks[id]) return this.masks[id]!;
    let seed = id === 'A' ? 7 : 19;
    const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
    const blobs = Array.from({ length: 7 }, () => ({ x: r() * 32, y: 8 + r() * 16, s: 2 + r() * 6, w: 0.4 + r() * 0.6 }));
    const m: number[] = [];
    for (let y = 0; y < 24; y++)
      for (let x = 0; x < 32; x++)
        m.push(Math.min(1, blobs.reduce((a, b) => a + b.w * Math.exp(-((x - b.x) ** 2 + (y - b.y) ** 2) / (2 * b.s)), 0)));
    return (this.masks[id] = m);
  }

  private emitThermal(id: PanelId, moduleTemp: number, soiling: number) {
    const W = 32, H = 24;
    const px: number[] = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        // Frame edges warmer, slight vertical gradient, dust patches run warmer.
        let t = moduleTemp + (y / H) * 2 - 1 + rnd(-0.4, 0.4);
        t += soiling * 9 * this.dustMask(id)[y * W + x]; // dust clumps absorb light and run warmer
        if (this.scenario === 'hotspot' && id === 'B') {
          const dx = x - 21, dy = y - 9;
          const d2 = dx * dx + dy * dy;
          t += 19 * Math.exp(-d2 / 5);
        }
        px.push(+t.toFixed(1));
      }
    }
    this.h!.onThermal({ panel: id, ts: Date.now(), width: W, height: H, pixels: px });
  }

  private emitStatus() {
    for (const id of ['A', 'B'] as PanelId[]) {
      const p = this.panels[id];
      this.h?.onStatus({
        panel: id,
        state: this.estop ? 'stopped' : p.state,
        progress: p.progress,
        endStopOk: true,
        windOk: true,
        estop: this.estop,
      });
    }
  }
}
