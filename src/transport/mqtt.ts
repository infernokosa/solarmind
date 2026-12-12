import mqtt, { type MqttClient } from 'mqtt';
import type { Command, DeviceStatus, PanelId, PhotoFrame, Telemetry, ThermalFrame } from '../types';
import type { Transport, TransportHandlers } from './types';

export interface MqttConfig {
  url: string; // WebSocket URL of the broker, e.g. wss://<cluster>.hivemq.cloud:8884/mqtt (cloud) or ws://192.168.1.20:9001 (local Mosquitto)
  username?: string;
  password?: string;
  prefix: string; // topic prefix, default "solarmind"
}

/**
 * Topics (one ESP32 per panel, or one ESP32 publishing both):
 *   <prefix>/<A|B>/telemetry  JSON Telemetry (without panel/source fields is fine)
 *   <prefix>/<A|B>/thermal    JSON { width, height, pixels[] }  (MLX90640 32×24)
 *   <prefix>/<A|B>/photo      JSON { uri } — data:image/jpeg;base64,… or http URL served by ESP32-CAM
 *   <prefix>/<A|B>/status     JSON DeviceStatus
 *   <prefix>/<A|B>/cmd        app → ESP32: JSON Command (approved, expiring)
 *   <prefix>/estop            app → ESP32: "1" (retained) on emergency stop
 */
export class MqttTransport implements Transport {
  readonly kind = 'mqtt' as const;
  private client?: MqttClient;
  constructor(private cfg: MqttConfig) {}

  start(h: TransportHandlers) {
    h.onLink('connecting', this.cfg.url);
    const c = mqtt.connect(this.cfg.url, {
      username: this.cfg.username || undefined,
      password: this.cfg.password || undefined,
      reconnectPeriod: 3000,
      connectTimeout: 8000,
      clientId: 'solarmind-app-' + Math.random().toString(16).slice(2, 8),
    });
    this.client = c;
    const pre = this.cfg.prefix;
    c.on('connect', () => {
      h.onLink('online', this.cfg.url);
      c.subscribe([`${pre}/+/+`, `${pre}/estop`]);
    });
    c.on('reconnect', () => h.onLink('connecting', this.cfg.url));
    c.on('offline', () => h.onLink('offline', 'Broker unreachable'));
    c.on('error', (e) => h.onLink('offline', e.message));
    c.on('message', (topic, buf) => {
      const text = buf.toString();
      h.onRaw?.(topic, text);
      if (topic === `${pre}/estop`) return;
      if (!topic.startsWith(pre + '/')) return;
      const [panel, kind] = topic.slice(pre.length + 1).split('/');
      if (panel !== 'A' && panel !== 'B') return;
      let msg: any;
      try {
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      // Use the ESP32's NTP time when it has one, otherwise arrival time.
      const ts = typeof msg.ts === 'number' && msg.ts > 1e12 && Math.abs(msg.ts - Date.now()) < 120_000 ? msg.ts : Date.now();
      const id = panel as PanelId;
      const num = (v: unknown, d = NaN) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
      if (kind === 'telemetry')
        h.onTelemetry({
          panel: id, ts, source: 'measured',
          voltage: num(msg.voltage), current: num(msg.current), irradiance: num(msg.irradiance),
          moduleTemp: num(msg.moduleTemp), ambientTemp: num(msg.ambientTemp, num(msg.moduleTemp)),
          dust: num(msg.dust, 0), dustSource: num(msg.dust, 0) > 0 ? 'sensor' : undefined, tilt: num(msg.tilt, 0),
        });
      else if (kind === 'thermal') h.onThermal({ width: 32, height: 24, ...msg, panel: id, ts } as ThermalFrame);
      else if (kind === 'photo') h.onPhoto({ soiling: 0, seed: 0, ...msg, panel: id, ts } as PhotoFrame);
      else if (kind === 'status') h.onStatus({ endStopOk: true, windOk: true, estop: false, progress: 0, ...msg, panel: id } as DeviceStatus);
    });
  }

  stop() {
    this.client?.end(true);
    this.client = undefined;
  }

  send(cmd: Command) {
    if (!this.client) return;
    if (cmd.action === 'stop') {
      this.client.publish(`${this.cfg.prefix}/estop`, '1', { qos: 1, retain: true });
      return;
    }
    this.client.publish(`${this.cfg.prefix}/${cmd.panel}/cmd`, JSON.stringify(cmd), { qos: 1 });
  }

  resetEstop() {
    this.client?.publish(`${this.cfg.prefix}/estop`, '0', { qos: 1, retain: true });
  }
}
