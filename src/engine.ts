import { useSyncExternalStore } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { analyse, plan } from './agent';
import { configureRig, expectedPower, cellTemperature, PANEL, SIM_RIG, MOKXI_RIG, type RigConfig } from './pv';
import type { DayPlan } from './dayplan';
import { demoWeather, fetchWeather, weatherSummary, type WeatherMode, type WeatherReport } from './tools/weather';
import { SimulatorTransport } from './transport/simulator';
import { MqttTransport, type MqttConfig } from './transport/mqtt';
import { CloudTransport, type CloudSource } from './transport/cloud';
import type { LinkState, Transport } from './transport/types';
import type { Analysis, DeviceStatus, LogEntry, PanelId, PhotoFrame, Proposal, Scenario, Telemetry, ThermalFrame } from './types';

export interface Sample { ts: number; p: number; pExp: number; pExpRaw: number; r: number | null; dust: number; temp: number; irr: number }

export interface Settings {
  mode: 'simulator' | 'mqtt' | 'cloud'; // cloud = ESP32 (Mokxi or real) through our own server
  cloudSource: CloudSource; // which ESP32 the cloud mode follows: 'mokxi' (simulated) or 'real'
  mqtt: MqttConfig;
  plannerUrl: string; // SolarMind planner proxy (server/), which holds the AI model access
  plannerToken: string; // shared app token the proxy checks (APP_TOKEN)
  site: { name: string; lat: number; lon: number };
  useWeather: boolean; // let the Open-Meteo forecast affect decisions
  weatherMode: WeatherMode; // 'live' = Open-Meteo; others = labelled demo weather for videos
  rig: RigConfig; // physical rig numbers (real-hardware mode)
  calib: Record<PanelId, number>; // measured/expected ratio on clean panels (real-hardware mode)
}

export interface Diag {
  messages: number;
  lastAt: Partial<Record<string, number>>; // per topic suffix, e.g. "B/telemetry"
  raw: { ts: number; topic: string; payload: string }[];
  retainedEstop: boolean | null;
  lastReject?: { ts: number; reason: string };
}

const DEFAULT_SETTINGS: Settings = {
  mode: 'simulator',
  cloudSource: 'mokxi',
  mqtt: { url: 'wss://broker.hivemq.com:8884/mqtt', prefix: 'solarmind', username: '', password: '' },
  plannerUrl: '',
  plannerToken: '',
  site: { name: 'Irbid, Jordan', lat: 32.5556, lon: 35.85 },
  useWeather: true,
  weatherMode: 'live',
  rig: { ratedW: 2, cleanEnergyWh: 0.05, tiltEnergyWh: 0.02, irradianceThreshold: 100 },
  calib: { A: 1, B: 1 },
};
const STORAGE_KEY = 'solarmind.settings.v2';

export interface State {
  link: LinkState;
  linkDetail?: string;
  telemetry: Partial<Record<PanelId, Telemetry>>;
  thermal: Partial<Record<PanelId, ThermalFrame>>;
  photo: Partial<Record<PanelId, PhotoFrame>>;
  status: Partial<Record<PanelId, DeviceStatus>>;
  analysis: Partial<Record<PanelId, Analysis>>;
  history: Record<PanelId, Sample[]>;
  proposals: Proposal[];
  safety: { blocked: boolean; reasons: string[] };
  log: LogEntry[];
  scenario: Scenario;
  settings: Settings;
  settingsLoaded: boolean;
  weather?: WeatherReport;
  weatherError?: string;
  dayPlan?: DayPlan;
  diag: Diag;
}

const HISTORY = 120;
const STALE_MS = 6000;
const MOKXI_STALE_MS = 45_000; // Mokxi Free: ~50 requests/day, so the sketch posts every 15 s

class Engine {
  private transport?: Transport;
  private listeners = new Set<() => void>();
  private cooldown: Partial<Record<string, number>> = {};
  private evaluating?: { proposal: Proposal; rBefore: number | null; pBefore: number; samples: number; started: boolean };
  private watchdog?: ReturnType<typeof setInterval>;
  private weatherTimer?: ReturnType<typeof setInterval>;
  private proposalListeners = new Set<(p: Proposal) => void>();
  state: State = {
    link: 'offline',
    telemetry: {}, thermal: {}, photo: {}, status: {}, analysis: {},
    history: { A: [], B: [] },
    proposals: [],
    safety: { blocked: false, reasons: [] },
    log: [],
    scenario: 'normal',
    settings: DEFAULT_SETTINGS,
    settingsLoaded: false,
    diag: { messages: 0, lastAt: {}, raw: [], retainedEstop: null },
  };

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  getState = () => this.state;
  private set(patch: Partial<State>) {
    this.state = { ...this.state, ...patch };
    this.listeners.forEach((l) => l());
  }
  addLog(kind: LogEntry['kind'], text: string) {
    this.set({ log: [{ ts: Date.now(), kind, text }, ...this.state.log].slice(0, 200) });
  }

  /** Load saved settings (phone storage / browser localStorage), then start. */
  async boot() {
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      if (raw) {
        const saved = JSON.parse(raw);
        this.set({ settings: { ...DEFAULT_SETTINGS, ...saved, mqtt: { ...DEFAULT_SETTINGS.mqtt, ...saved.mqtt }, site: { ...DEFAULT_SETTINGS.site, ...saved.site }, rig: { ...DEFAULT_SETTINGS.rig, ...saved.rig }, calib: { ...DEFAULT_SETTINGS.calib, ...saved.calib } } });
      }
    } catch {
      // first run or storage unavailable: defaults
    }
    this.applyLinkParams();
    this.set({ settingsLoaded: true });
    this.start();
    this.detectPlanner();
  }

  /** Web: when the app is served by our planner Worker, use it automatically (same origin, no setup). */
  private async detectPlanner() {
    const origin: string | undefined = (globalThis as any).location?.origin;
    if (this.state.settings.plannerUrl || !origin || !/^https?:\/\//.test(origin)) return;
    try {
      const ctl = new AbortController();
      const t = setTimeout(() => ctl.abort(), 4000);
      const res = await fetch(`${origin}/health`, { signal: ctl.signal });
      clearTimeout(t);
      const j = await res.json();
      if (res.ok && j?.ok) this.origin = origin;
      // a server that needs the app token is used only once this device has it (the judge link sets it)
      if (res.ok && j?.keyConfigured && !this.state.settings.plannerUrl && (!j.tokenRequired || this.state.settings.plannerToken || j.publicSteps > 0)) {
        this.set({ settings: { ...this.state.settings, plannerUrl: origin } });
        this.addLog('info', `AI planner found on this server (${j.model})`);
      }
    } catch {
      // not served by the planner Worker (e.g. local dev or a static host): built-in planner
    }
  }

  private origin = '';

  /** The SolarMind server: the URL in Settings, or (web) the server this page came from. */
  serverUrl(): string {
    const origin: string | undefined = (globalThis as any).location?.origin;
    return this.state.settings.plannerUrl || this.origin || (origin && /^https?:\/\//.test(origin) ? origin : '');
  }

  /** True when the panel data comes from a physical rig (rig numbers and calibration apply). */
  isRealRig(s = this.state.settings) {
    return s.mode === 'mqtt' || (s.mode === 'cloud' && s.cloudSource === 'real');
  }

  /** Web only: a shared link like ?planner=https://…&token=… preconfigures the AI planner for judges; ?source=mokxi|real follows that ESP32. */
  private applyLinkParams() {
    const loc = (globalThis as any).location;
    if (!loc?.search) return;
    const q = new URLSearchParams(loc.search);
    const planner = q.get('planner');
    if (planner && /^https:\/\//.test(planner)) this.updateSettings({ plannerUrl: planner, plannerToken: q.get('token') ?? this.state.settings.plannerToken });
    else if (q.get('token')) this.updateSettings({ plannerToken: q.get('token')! });
    const source = q.get('source');
    if (source === 'mokxi' || source === 'real') this.updateSettings({ mode: 'cloud', cloudSource: source });
    if (source === 'demo') this.updateSettings({ mode: 'simulator' });
    const wx = q.get('weather');
    if (wx === 'live' || wx === 'calm' || wx === 'rain' || wx === 'dust_storm' || wx === 'windy') this.updateSettings({ weatherMode: wx });
  }

  start() {
    this.stop();
    const s = this.state.settings;
    configureRig(this.isRealRig(s) ? s.rig : s.mode === 'cloud' && s.cloudSource === 'mokxi' ? MOKXI_RIG : SIM_RIG);
    this.since = 0;
    this.evaluating = undefined;
    this.transport =
      s.mode === 'mqtt' ? new MqttTransport(s.mqtt)
      : s.mode === 'cloud' ? new CloudTransport({ server: this.serverUrl(), token: s.plannerToken, source: s.cloudSource })
      : new SimulatorTransport();
    if (this.transport instanceof SimulatorTransport && this.state.weather) this.transport.setAirTemp(this.state.weather.now.tempC);
    this.set({ telemetry: {}, thermal: {}, photo: {}, status: {}, analysis: {}, history: { A: [], B: [] }, diag: { messages: 0, lastAt: {}, raw: [], retainedEstop: null } });
    if (s.mode === 'cloud' && !this.serverUrl()) this.addLog('safety', 'No SolarMind server set: Settings → SolarMind server → paste the URL');
    this.addLog('info',
      s.mode === 'mqtt' ? `Connecting to broker ${s.mqtt.url} (topics ${s.mqtt.prefix}/…)`
      : s.mode === 'cloud' ? `Following the ${s.cloudSource === 'real' ? 'real ESP32 rig' : `Mokxi simulated ESP32 (data labelled simulated)`} through ${this.serverUrl() || '(no server)'}`
      : 'Started the built-in simulated rig (all panel data labelled simulated)');
    this.transport.start({
      onLink: (link, linkDetail) => {
        if (link !== this.state.link) this.addLog(link === 'online' ? 'info' : 'safety', `${s.mode === 'mqtt' ? 'Broker' : s.mode === 'cloud' ? 'ESP32' : 'Controller'} link ${link}${linkDetail ? `: ${linkDetail}` : ''}`);
        this.set({ link, linkDetail });
        this.decide();
      },
      onTelemetry: (t) => this.onTelemetry(t),
      onThermal: (f) => this.set({ thermal: { ...this.state.thermal, [f.panel]: f } }),
      onPhoto: (p) => this.set({ photo: { ...this.state.photo, [p.panel]: p } }),
      onStatus: (st) => this.onStatus(st),
      onRaw: (topic, payload) => this.onRaw(topic, payload),
    });
    this.watchdog = setInterval(() => this.decide(), 2000);
    this.refreshWeather().catch(() => {});
    this.weatherTimer = setInterval(() => this.refreshWeather().catch(() => {}), 15 * 60_000);
  }

  stop() {
    this.transport?.stop();
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.weatherTimer) clearInterval(this.weatherTimer);
  }

  updateSettings(patch: Partial<Settings>) {
    const wxChanged = patch.weatherMode !== undefined && patch.weatherMode !== this.state.settings.weatherMode;
    this.set({ settings: { ...this.state.settings, ...patch } });
    if (wxChanged) {
      this.addLog('info', `Weather source: ${patch.weatherMode === 'live' ? 'live Open-Meteo' : `demo weather (${patch.weatherMode})`}`);
      this.refreshWeather().catch(() => {});
    }
    AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(this.state.settings)).catch(() => {});
  }

  /** Real external tool: Open-Meteo forecast + dust for the site. Also used by the planner. */
  async refreshWeather(): Promise<WeatherReport> {
    const { site, weatherMode } = this.state.settings;
    if (weatherMode && weatherMode !== 'live') {
      const w = demoWeather(weatherMode, site.lat, site.lon);
      this.set({ weather: w, weatherError: undefined });
      if (this.transport instanceof SimulatorTransport) this.transport.setAirTemp(w.now.tempC);
      return w;
    }
    try {
      const w = await fetchWeather(site.lat, site.lon);
      if (!this.state.weather) this.addLog('tool', `Open-Meteo: ${weatherSummary(w)}`);
      this.set({ weather: w, weatherError: undefined });
      if (this.transport instanceof SimulatorTransport) this.transport.setAirTemp(w.now.tempC);
      return w;
    } catch (e: any) {
      this.set({ weatherError: e?.message ?? String(e) });
      this.addLog('safety', `Open-Meteo unreachable (${e?.message ?? e}). Deciding without the forecast.`);
      throw e;
    }
  }

  private freshWeather() {
    const w = this.state.weather;
    return this.state.settings.useWeather && w && Date.now() - w.fetchedAt < 60 * 60_000 ? w : undefined;
  }

  private onRaw(topic: string, payload: string) {
    const d = this.state.diag;
    const pre = (this.state.settings.mode === 'cloud' ? this.state.settings.cloudSource : this.state.settings.mqtt.prefix) + '/';
    const key = topic.startsWith(pre) ? topic.slice(pre.length) : topic;
    const diag: Diag = {
      ...d,
      messages: d.messages + 1,
      lastAt: { ...d.lastAt, [key]: Date.now() },
      raw: [{ ts: Date.now(), topic, payload: payload.slice(0, 400) }, ...d.raw].slice(0, 30),
    };
    if (key === 'estop') diag.retainedEstop = payload.trim() === '1';
    this.set({ diag });
  }

  /** Hardware tab: with both panels clean and well lit, learn measured/expected for each panel. */
  calibrate(): string {
    const out: string[] = [];
    const calib = { ...this.state.settings.calib };
    for (const id of ['A', 'B'] as PanelId[]) {
      const xs = this.state.history[id].slice(-15).filter((x) => x.irr >= PANEL.irradianceThreshold && x.pExpRaw > 0);
      if (xs.length < 5) {
        out.push(`Panel ${id}: not enough light (need 5 samples above ${PANEL.irradianceThreshold} W/m²)`);
        continue;
      }
      const k = xs.reduce((s, x) => s + x.p / x.pExpRaw, 0) / xs.length;
      if (!(k > 0.02 && k < 20)) {
        out.push(`Panel ${id}: ratio ${k.toFixed(3)} looks wrong, check wiring`);
        continue;
      }
      calib[id] = +k.toFixed(4);
      out.push(`Panel ${id}: factor ${k.toFixed(3)}`);
    }
    this.updateSettings({ calib });
    this.set({ history: { A: [], B: [] } });
    this.since = Date.now();
    const msg = `Calibration: ${out.join('; ')}`;
    this.addLog('info', msg);
    return msg;
  }

  resetCalibration() {
    this.updateSettings({ calib: { A: 1, B: 1 } });
    this.addLog('info', 'Calibration reset to 1.0');
  }

  onProposalChange(fn: (p: Proposal) => void) {
    this.proposalListeners.add(fn);
    return () => this.proposalListeners.delete(fn);
  }

  setScenario(s: Scenario) {
    this.transport?.setScenario?.(s);
    this.set({ scenario: s });
    this.addLog('info', `Demo scenario: ${s.replace('_', ' ')}`);
  }

  private since = 0; // samples before the last physical action do not describe the panel any more
  private disagree = 0;

  private rAvg(id: PanelId, n = 10) {
    const rs = this.state.history[id].filter((s) => id === 'A' || s.ts > this.since).slice(-n).map((s) => s.r).filter((r): r is number => r !== null);
    return rs.length >= 3 ? rs.reduce((a, b) => a + b, 0) / rs.length : null;
  }

  private onTelemetry(t0: Telemetry) {
    let t = t0;
    const w = this.state.weather;
    if (t.source === 'measured' && !(t.dust > 0) && w?.now.dustUgm3 != null) t = { ...t, dust: w.now.dustUgm3, dustSource: 'forecast' };
    const other: PanelId = t.panel === 'A' ? 'B' : 'A';
    const k = this.isRealRig() ? this.state.settings.calib[t.panel] || 1 : 1;
    let a = analyse(t, this.state.thermal[t.panel], this.rAvg(t.panel), this.rAvg(other), k);
    // While the brush passes over the cells it shades them, so output dips for a few seconds.
    // That dip is the brush, not the panel: hold the health score and keep these samples out of the averages.
    const prevA = this.state.analysis[t.panel];
    if (this.state.status[t.panel]?.state === 'cleaning' && prevA && a.lossCause !== 'sensor_fault') {
      a = { ...a, health: prevA.health, lossCause: prevA.lossCause, maintenance: prevA.maintenance, residualLoss: null,
        notes: ['Cleaning in progress: the brush shades the cells while it passes, so output dips for a moment. Health is held until the brush finishes, then re-measured.'] };
    }
    const pExpRaw = expectedPower(t.irradiance, cellTemperature(t.moduleTemp, t.irradiance));
    const sample: Sample = { ts: t.ts, p: a.powerMeasured, pExp: a.powerExpected, pExpRaw, r: a.residualLoss, dust: t.dust, temp: t.moduleTemp, irr: t.irradiance };
    const hist = { ...this.state.history, [t.panel]: [...this.state.history[t.panel], sample].slice(-HISTORY) };
    this.set({ telemetry: { ...this.state.telemetry, [t.panel]: t }, analysis: { ...this.state.analysis, [t.panel]: a }, history: hist });
    if (t.panel === 'B') {
      this.trackEvaluation(a);
    }
  }

  private onStatus(st: DeviceStatus) {
    const prev = this.state.status[st.panel];
    this.set({ status: { ...this.state.status, [st.panel]: st } });
    if (st.panel === 'B' && prev && prev.state !== st.state) {
      if (st.state === 'cleaning') this.addLog('command', 'Panel B brush started');
      if (st.state === 'tilting') this.addLog('command', 'Panel B tilt motor moving');
      if (st.state === 'fault') {
        const reason = st.reason || 'independent safety check';
        this.addLog('safety', `Controller refused or aborted the command: ${reason}`);
        this.set({ diag: { ...this.state.diag, lastReject: { ts: Date.now(), reason } } });
      }
      if (st.state === 'stopped') this.addLog('safety', 'Controller confirms emergency stop');
      if (st.state === 'idle' && this.evaluating) {
        this.evaluating.started = true;
        this.since = Date.now();
      }
    }
    if (this.evaluating && (st.state === 'fault' || st.state === 'stopped') && st.panel === 'B') {
      this.finish(this.evaluating.proposal.id, 'failed', st.state === 'fault' ? `Refused by the controller: ${st.reason || 'safety check'}` : 'Stopped by the operator');
      this.evaluating = undefined;
    }
  }

  /** Evaluate stage: compare residual loss before and after the action under matched conditions. */
  private trackEvaluation(b: Analysis) {
    const ev = this.evaluating;
    if (!ev || !ev.started) return;
    ev.samples++;
    if (ev.samples < 6) return;
    const rAfter = this.rAvg('B', 5);
    const pAfter = b.powerMeasured;
    const p = ev.proposal;
    let outcome: string;
    if (p.action === 'clean') {
      outcome = `Measured just before and after the action: residual loss ${ev.rBefore !== null ? (ev.rBefore * 100).toFixed(1) : '?'}% → ${rAfter !== null ? (rAfter * 100).toFixed(1) : '?'}%. Output ${ev.pBefore.toFixed(2)} W → ${pAfter.toFixed(2)} W.`;
    } else {
      outcome = `Output ${ev.pBefore.toFixed(2)} W → ${pAfter.toFixed(2)} W at ${this.state.telemetry.B?.tilt.toFixed(0)}°.`;
    }
    const success = p.action === 'clean' ? rAfter !== null && ev.rBefore !== null && rAfter < ev.rBefore : pAfter >= ev.pBefore * 0.98;
    this.finish(p.id, success ? 'done' : 'failed', outcome + (success ? ' Net benefit verified.' : ' No measurable benefit: the agent will replan.'));
    this.cooldown[p.action] = Date.now() + 90_000; // let fresh evidence build up before re-proposing
    this.addLog('outcome', outcome);
    this.evaluating = undefined;
  }

  private finish(id: string, status: Proposal['status'], outcome: string) {
    this.set({ proposals: this.state.proposals.map((p) => (p.id === id ? { ...p, status, outcome } : p)) });
    const p = this.state.proposals.find((x) => x.id === id);
    if (p) this.proposalListeners.forEach((l) => l(p));
  }

  /** Runs every 2 s and on link changes: safety check, then plan/decide. */
  private decide() {
    const { telemetry, analysis, status, link } = this.state;
    const tB = telemetry.B;
    const b = analysis.B;
    const fresh = !!tB && Date.now() - tB.ts < this.staleMs();
    const now = Date.now();

    // Expire old approvals.
    let proposals = this.state.proposals.map((p) => (p.status === 'pending' && now > p.expiresAt ? { ...p, status: 'expired' as const, outcome: 'Approval window closed' } : p));
    proposals.forEach((p, i) => p !== this.state.proposals[i] && this.proposalListeners.forEach((l) => l(p)));

    if (!tB || !b) {
      const blocked = link !== 'online';
      this.set({ proposals, safety: { blocked, reasons: blocked ? ['Waiting for controller'] : [] } });
      return;
    }
    const enough = this.state.history.B.filter((x) => x.ts > this.since).length >= 8;
    const prop = plan({ b, a: analysis.A, tB, rAvgB: this.rAvg('B'), statusB: status.B, linkOnline: link === 'online', dataFresh: fresh, weather: this.freshWeather() });
    if (prop) prop.origin = 'rules';

    if (prop?.action === 'safe_stop') {
      if (!this.state.safety.blocked) {
        this.addLog('safety', prop.reason);
        if (status.B && (status.B.state === 'cleaning' || status.B.state === 'tilting')) this.transport?.send({ id: 'safe', panel: 'B', action: 'stop', approvedAt: now, expiresAt: now + 5000 });
      }
      proposals = proposals.map((p) => (p.status === 'pending' ? { ...p, status: 'expired', outcome: 'Invalidated by a safety stop' } : p));
      this.set({ proposals, safety: { blocked: true, reasons: prop.safety.reasons } });
      return;
    }
    if (this.state.safety.blocked && this.state.safety.reasons[0] !== 'Waiting for controller') this.addLog('safety', 'Data validated after recovery. Motion unblocked; fresh approval required.');
    const safety = { blocked: false, reasons: [] };

    const pending = proposals.find((p) => p.status === 'pending');
    const executing = proposals.find((p) => p.status === 'executing');
    if (executing) {
      this.set({ proposals, safety });
      return;
    }
    const differs = pending && pending.origin === 'rules' && (!prop || prop.action !== pending.action);
    this.disagree = differs ? this.disagree + 1 : 0;
    if (!enough && !prop?.safety.reasons.length) {
      this.set({ proposals, safety });
      return;
    }
    if (differs && this.disagree < 3) {
      this.set({ proposals, safety }); // wait for the change to persist before withdrawing
      return;
    }
    if (pending && differs) {
      proposals = proposals.map((p) => (p.id === pending.id ? { ...p, status: 'expired', outcome: 'Conditions changed, so this approval request was withdrawn' } : p));
      this.addLog('decision', `Withdrew "${pending.title}": conditions changed`);
    } else if (pending && pending.origin !== 'rules') {
      this.set({ proposals, safety }); // a planner or manual request waits for the operator
      return;
    } else if (pending && prop && prop.action === pending.action) {
      // Refresh numbers but keep the same request and expiry.
      proposals = proposals.map((p) => (p.id === pending.id ? { ...prop, id: p.id, createdAt: p.createdAt, expiresAt: p.expiresAt } : p));
      this.set({ proposals, safety });
      return;
    }
    if (prop && !pending && (this.cooldown[prop.action] ?? 0) < now) {
      proposals = [prop, ...proposals].slice(0, 40);
      this.addLog('decision', `Proposed: ${prop.title} (net ${prop.netWh.toFixed(1)} Wh, confidence ${(prop.confidence * 100).toFixed(0)}%)`);
    }
    this.set({ proposals, safety });
  }

  approve(id: string) {
    const p = this.state.proposals.find((x) => x.id === id);
    if (!p || p.status !== 'pending') return;
    const now = Date.now();
    if (now > p.expiresAt) return this.finish(id, 'expired', 'Approval window closed');
    if (this.state.safety.blocked) return this.addLog('safety', 'Approval refused: motion is blocked');
    this.addLog('approval', `Operator approved: ${p.title}`);
    if (p.action === 'inspect') {
      this.finish(id, 'done', 'Inspection request logged for the maintenance team.');
      this.cooldown.inspect = now + 5 * 60_000;
      return;
    }
    if (p.action !== 'clean' && p.action !== 'tilt') return;
    this.set({ proposals: this.state.proposals.map((x) => (x.id === id ? { ...x, status: 'executing' } : x)) });
    this.evaluating = { proposal: p, rBefore: this.rAvg('B'), pBefore: this.state.analysis.B?.powerMeasured ?? 0, samples: 0, started: false };
    this.transport?.send({ id: p.id, panel: 'B', action: p.action, targetTilt: p.targetTilt, approvedAt: now, expiresAt: now + 60_000 });
    this.addLog('command', `Sent ${p.action}${p.targetTilt ? ` → ${p.targetTilt}°` : ''} to Panel B controller`);
  }

  reject(id: string) {
    const p = this.state.proposals.find((x) => x.id === id);
    if (!p || p.status !== 'pending') return;
    this.cooldown[p.action] = Date.now() + 60_000;
    this.finish(id, 'rejected', 'Rejected by the operator. The agent will not repeat this for 1 minute.');
    this.addLog('approval', `Operator rejected: ${p.title}`);
  }

  /**
   * Request from the user or the planner: safety checks still run and the operator must approve.
   * Returns the proposal, or a string saying why nothing was queued.
   */
  requestAction(action: 'clean' | 'tilt' | 'inspect', opts: { targetTilt?: number; reason?: string; origin?: 'manual' | 'planner' } = {}): Proposal | string {
    const now = Date.now();
    const origin = opts.origin ?? 'manual';
    if (this.state.safety.blocked && action !== 'inspect') {
      const why = `Motion is blocked: ${this.state.safety.reasons.join(', ')}`;
      this.addLog('safety', `${origin === 'planner' ? 'Planner' : 'Manual'} ${action} refused. ${why}`);
      return why;
    }
    const busy = this.state.proposals.find((p) => p.status === 'pending' || p.status === 'executing');
    if (busy) {
      if (busy.origin === 'rules' && busy.status === 'pending' && busy.action === action) {
        this.set({ proposals: this.state.proposals.map((p) => (p.id === busy.id ? { ...p, origin } : p)) });
        return { ...busy, origin };
      }
      return `Another action is already ${busy.status}: "${busy.title}". It must be approved, rejected or finished first.`;
    }
    const targetTilt = action === 'tilt' ? Math.max(10, Math.min(45, Math.round(opts.targetTilt ?? 28))) : undefined;
    const r = Math.max(0, this.rAvg('B') ?? 0);
    const daily = PANEL.ratedW * PANEL.dailyYieldKWhPerKWp;
    const gain = action === 'clean' ? Math.max(0, r - 0.02) * daily : 0;
    const cost = action === 'clean' ? PANEL.cleanEnergyWh : action === 'tilt' ? PANEL.tiltEnergyWh : 0;
    const who = origin === 'planner' ? 'Planned by SolarMind (AI agent)' : 'Requested by you';
    const prop: Proposal = {
      id: Math.random().toString(36).slice(2, 10), createdAt: now, expiresAt: now + 120_000, panel: 'B',
      action, targetTilt, status: 'pending', origin,
      title: action === 'clean' ? 'Clean Panel B' : action === 'tilt' ? `Tilt Panel B to ${targetTilt}°` : 'Inspect Panel B',
      reason: `${who}. ${opts.reason ? opts.reason.trim() + ' ' : ''}Engineering estimate: ${gain.toFixed(2)} Wh gain over 24 h for ${cost} Wh of motor energy.`,
      alternatives: [], expectedGainWh: gain, interventionWh: cost, netWh: gain - cost,
      netJodPer33kWp: 0, confidence: origin === 'planner' ? 0.7 : 0.6, safety: { ok: true, reasons: [] },
    };
    this.set({ proposals: [prop, ...this.state.proposals].slice(0, 40) });
    this.addLog('decision', `${origin === 'planner' ? 'Planner' : 'Manual'} request waiting for approval: ${prop.title}`);
    return prop;
  }

  requestManual(action: 'clean' | 'tilt', targetTilt?: number) {
    return this.requestAction(action, { targetTilt, origin: 'manual' });
  }

  /** Snapshot the planner's tools read. */
  rAvgPublic(id: PanelId) {
    return this.rAvg(id);
  }
  setDayPlan(p: DayPlan) {
    this.set({ dayPlan: p });
    this.addLog('decision', `24 h plan: ${p.steps.map((x) => x.action).join(', ')}`);
  }

  private staleMs() {
    const st = this.state.settings;
    return st.mode === 'cloud' && st.cloudSource === 'mokxi' ? MOKXI_STALE_MS : STALE_MS;
  }

  planNow() {
    const { telemetry, analysis, status, link } = this.state;
    if (!telemetry.B || !analysis.B) return null;
    return plan({ b: analysis.B, a: analysis.A, tB: telemetry.B, rAvgB: this.rAvg('B'), statusB: status.B, linkOnline: link === 'online', dataFresh: Date.now() - telemetry.B.ts < this.staleMs(), weather: this.freshWeather() });
  }

  emergencyStop() {
    const now = Date.now();
    this.transport?.send({ id: 'estop', panel: 'B', action: 'stop', approvedAt: now, expiresAt: now + 5000 });
    this.addLog('safety', 'EMERGENCY STOP pressed');
  }

  resetEstop() {
    (this.transport as any)?.resetEstop?.();
    this.addLog('safety', 'Emergency stop released by operator');
  }

}

export const engine = new Engine();
export function useEngine<T>(sel: (s: State) => T): T {
  return useSyncExternalStore(engine.subscribe, () => sel(engine.state));
}
