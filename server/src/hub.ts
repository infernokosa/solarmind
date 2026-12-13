/**
 * SolarMind device hub: one Durable Object that remembers the latest readings from each data source
 * and hands approved commands to the ESP32.
 *
 *   source "mokxi" = the ESP32 simulated on app.mokxi.com (simulated data, labelled so)
 *   source "wokwi" = the ESP32 simulated on wokwi.com (simulated data, labelled so)
 *   source "real"  = the physical ESP32 rig (measured data)
 *
 * Both send the SAME JSON to the same endpoint, so moving from Wokwi to real hardware changes one line
 * in the sketch (SOURCE). The device makes one request every ~2 s: it posts its readings and the reply
 * carries any command waiting for it, so it needs no open port, no MQTT broker and no NTP clock.
 *
 * Storage: kept in memory while the object is awake; a snapshot is written at most every 30 s
 * (Workers Free allows 100k SQLite row writes a day), commands are written at once.
 */
export type Source = 'mokxi' | 'wokwi' | 'real';
export const SOURCES: Source[] = ['mokxi', 'wokwi', 'real'];
/** Mokxi Free allows ~50 requests a day, so that sketch posts every 15 s; the others every ~2 s. */
export const onlineWindow = (src: Source) => (src === 'mokxi' ? 45_000 : 8000);

export interface PanelReading {
  voltage: number; current: number; irradiance: number; moduleTemp: number; ambientTemp: number; dust: number; tilt: number;
}
export interface DeviceStatusIn { state: string; progress: number; estop: boolean; endStopOk?: boolean; windOk?: boolean; reason?: string }
export interface Sample { ts: number; panels: Partial<Record<'A' | 'B', PanelReading>>; status?: DeviceStatusIn }
export interface PendingCommand { id: string; panel: 'B'; action: 'clean' | 'tilt'; targetTilt?: number; approvedAt: number; expiresAt: number }

interface SourceState {
  lastSeen: number;
  seq: number;
  latest?: Sample;
  history: Sample[];
  cmd?: PendingCommand;
  estop: boolean;
  device?: string;
}

const HISTORY = 600; // ~20 min at one post every 2 s
const SNAPSHOT_MS = 30_000;
const num = (v: unknown, lo: number, hi: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(lo, Math.min(hi, v)) : NaN);

export function cleanPanel(p: any): PanelReading | undefined {
  if (!p || typeof p !== 'object') return undefined;
  return {
    voltage: num(p.voltage, -1, 100), current: num(p.current, -1, 50), irradiance: num(p.irradiance, 0, 2000),
    moduleTemp: num(p.moduleTemp, -50, 150), ambientTemp: num(p.ambientTemp ?? p.moduleTemp, -50, 150),
    dust: num(p.dust ?? 0, 0, 10000), tilt: num(p.tilt ?? 0, 0, 90),
  };
}

export class Hub {
  private s: Record<Source, SourceState> = {
    mokxi: { lastSeen: 0, seq: 0, history: [], estop: false },
    wokwi: { lastSeen: 0, seq: 0, history: [], estop: false },
    real: { lastSeen: 0, seq: 0, history: [], estop: false },
  };
  private loaded = false;
  private lastSnap = 0;

  constructor(private storage?: { get(k: string): Promise<any>; put(k: string, v: any): Promise<void> }) {}

  private async load() {
    if (this.loaded) return;
    this.loaded = true;
    const saved = await this.storage?.get('state');
    if (saved) for (const src of SOURCES) if (saved[src]) this.s[src] = { ...this.s[src], ...saved[src] };
  }
  private async save(force = false) {
    const now = Date.now();
    if (!this.storage || (!force && now - this.lastSnap < SNAPSHOT_MS)) return;
    this.lastSnap = now;
    await this.storage.put('state', this.s);
  }

  /** Device → server. Returns what the device must do next. */
  async ingest(src: Source, body: any, now = Date.now()) {
    await this.load();
    const st = this.s[src];
    const panels: Sample['panels'] = {};
    const a = cleanPanel(body?.panels?.A), b = cleanPanel(body?.panels?.B);
    if (a) panels.A = a;
    if (b) panels.B = b;
    const stIn = body?.status;
    const status: DeviceStatusIn | undefined = stIn && typeof stIn === 'object'
      ? { state: String(stIn.state ?? 'idle').slice(0, 20), progress: num(stIn.progress ?? 0, 0, 1), estop: !!stIn.estop, endStopOk: stIn.endStopOk !== false, windOk: stIn.windOk !== false, reason: stIn.reason ? String(stIn.reason).slice(0, 120) : undefined }
      : undefined;
    const sample: Sample = { ts: now, panels, status };
    st.latest = sample;
    st.lastSeen = now;
    st.seq++;
    if (typeof body?.device === 'string') st.device = body.device.slice(0, 40);
    st.history.push(sample);
    if (st.history.length > HISTORY) st.history.splice(0, st.history.length - HISTORY);
    // Hand over the waiting command once, if it is still valid.
    let cmd: PendingCommand | null = null;
    let changed = false;
    if (st.cmd) {
      if (st.cmd.expiresAt >= now && !st.estop) cmd = st.cmd;
      st.cmd = undefined;
      changed = true;
    }
    await this.save(changed);
    return { ok: true, now, estop: st.estop, cmd };
  }

  /** App → server: queue an approved command, or the emergency stop. */
  async command(src: Source, c: any, now = Date.now()) {
    await this.load();
    const st = this.s[src];
    if (c?.action === 'stop') {
      st.estop = true;
      st.cmd = undefined;
      await this.save(true);
      return { ok: true, estop: true };
    }
    if (c?.action !== 'clean' && c?.action !== 'tilt') return { error: 'action must be clean, tilt or stop' };
    const expiresAt = Number(c.expiresAt), approvedAt = Number(c.approvedAt);
    if (!approvedAt || !(expiresAt > now)) return { error: 'approval missing or expired' };
    if (st.estop) return { error: 'emergency stop is active' };
    st.cmd = {
      id: String(c.id ?? '').slice(0, 40) || Math.random().toString(36).slice(2, 10), panel: 'B', action: c.action,
      targetTilt: c.action === 'tilt' ? Math.max(10, Math.min(45, Number(c.targetTilt) || 28)) : undefined,
      approvedAt, expiresAt: Math.min(expiresAt, now + 120_000),
    };
    await this.save(true);
    return { ok: true, queued: st.cmd };
  }

  async setEstop(src: Source, on: boolean) {
    await this.load();
    this.s[src].estop = on;
    if (on) this.s[src].cmd = undefined;
    await this.save(true);
    return { ok: true, estop: on };
  }

  async live(src: Source, now = Date.now()) {
    await this.load();
    const st = this.s[src];
    return { source: src, now, lastSeen: st.lastSeen || null, online: now - st.lastSeen < onlineWindow(src), seq: st.seq, device: st.device ?? null, latest: st.latest ?? null, estop: st.estop, pendingCommand: st.cmd ?? null };
  }

  async history(src: Source, limit: number) {
    await this.load();
    return { source: src, samples: this.s[src].history.slice(-Math.max(1, Math.min(HISTORY, limit || 100))) };
  }

  async devices(now = Date.now()) {
    await this.load();
    return Object.fromEntries(SOURCES.map((k) => [k, { lastSeen: this.s[k].lastSeen || null, online: now - this.s[k].lastSeen < onlineWindow(k), device: this.s[k].device ?? null, estop: this.s[k].estop }]));
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** Routes the Worker forwards here (already authenticated). */
export async function hubFetch(hub: Hub, req: Request): Promise<Response> {
  const url = new URL(req.url);
  const [, , kind, srcRaw] = url.pathname.split('/'); // /api/<kind>/<source>
  if (kind === 'devices') return json(await hub.devices());
  const src = srcRaw as Source;
  if (!SOURCES.includes(src)) return json({ error: 'source must be mokxi, wokwi or real' }, 400);
  let body: any = undefined;
  if (req.method === 'POST') {
    const raw = await req.text();
    if (raw.length > 8000) return json({ error: 'request too large' }, 413);
    try { body = raw ? JSON.parse(raw) : {}; } catch { return json({ error: 'invalid JSON' }, 400); }
  }
  if (kind === 'readings' && req.method === 'POST') return json(await hub.ingest(src, body));
  if (kind === 'live' && req.method === 'GET') return json(await hub.live(src));
  if (kind === 'history' && req.method === 'GET') return json(await hub.history(src, Number(url.searchParams.get('limit'))));
  if (kind === 'command' && req.method === 'POST') {
    const r = await hub.command(src, body);
    return json(r, 'error' in r ? 409 : 200);
  }
  if (kind === 'estop' && req.method === 'POST') return json(await hub.setEstop(src, body?.on !== false));
  return json({ error: 'not found' }, 404);
}

/** Cloudflare Durable Object wrapper (one instance named "hub"). */
export class HubObject {
  private hub: Hub;
  constructor(state: { storage: { get(k: string): Promise<any>; put(k: string, v: any): Promise<void> } }) {
    this.hub = new Hub(state.storage);
  }
  private quota = { day: '', total: 0, perIp: {} as Record<string, number> };
  fetch(req: Request) {
    if (new URL(req.url).pathname === '/internal/quota') return this.takeQuota(req);
    return hubFetch(this.hub, req);
  }
  /** Public (no app token) planner steps: a small daily allowance shared by everyone, and per visitor. */
  private async takeQuota(req: Request) {
    const { ip = '?', total = 300, perIp = 60 } = (await req.json().catch(() => ({}))) as { ip?: string; total?: number; perIp?: number };
    const day = new Date().toISOString().slice(0, 10);
    if (this.quota.day !== day) this.quota = { day, total: 0, perIp: {} };
    const mine = this.quota.perIp[ip] ?? 0;
    if (this.quota.total >= total || mine >= perIp) return json({ ok: false, used: this.quota.total });
    this.quota.total++;
    this.quota.perIp[ip] = mine + 1;
    return json({ ok: true, used: this.quota.total });
  }
}
