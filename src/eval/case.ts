/**
 * One "case" = a full situation a judge (or the test set) can type in:
 * light, temperature, dust, tilt, dirt on each panel, forecast and faults.
 * We turn it into the same sensor readings the ESP32 would send, then run the
 * real agent (analyse + plan) on them. Nothing here is a canned answer.
 */
import { analyse, plan, OPTIMAL_TILT } from '../agent';
import { PANEL, SIM_RIG, cellTemperature, configureRig, type RigConfig } from '../pv';
import type { Analysis, DeviceStatus, Proposal, Telemetry, ThermalFrame } from '../types';
import type { WeatherReport } from '../tools/weather';

export type Decision = 'clean' | 'tilt' | 'wait' | 'inspect' | 'safe_stop';
export const DECISIONS: Decision[] = ['clean', 'tilt', 'wait', 'inspect', 'safe_stop'];

export interface CaseInput {
  irradiance: number; // W/m² on the panel plane
  ambientTemp: number; // °C
  tiltB: number; // degrees, Panel B (Panel A stays at the optimum)
  soilingA: number; // % of light blocked by dirt on Panel A (baseline)
  soilingB: number; // % on Panel B
  extraLossB?: number; // % loss on B that is NOT dirt (shade, wiring, damaged cell)
  hotspotDeltaC?: number; // hottest spot on B above the panel median, °C (thermal camera)
  dust: number; // airborne dust now, µg/m³
  powerB?: number; // optional: measured power of B in W (overrides the dirt model)
  moduleTempB?: number; // optional: measured back temperature of B, °C
  voltageB?: number; // optional: measured voltage of B (a broken sensor reads e.g. -1)
  rainProbPct?: number; // forecast: highest rain chance in the next 12 h
  rainInHours?: number | null; // hours until rain chance ≥ 60 %
  gustKmh?: number; // wind gusts now
  dustPeak?: number | null; // forecast dust peak in the next 12 h, µg/m³
  dustPeakInHours?: number | null;
  linkOnline?: boolean; // controller reachable
  estop?: boolean; // emergency stop pressed
  dataAgeSec?: number; // age of the last reading
  daysSinceClean?: number; // used by the fixed-schedule baseline only
}

export interface CaseResult {
  decision: Decision;
  proposal: Proposal | null;
  a: Analysis;
  b: Analysis;
  tA: Telemetry;
  tB: Telemetry;
  weatherUsed: boolean;
  summary: string;
}

export const DEFAULT_CASE: CaseInput = {
  irradiance: 850, ambientTemp: 30, tiltB: 28, soilingA: 2, soilingB: 3, dust: 40,
  rainProbPct: 5, rainInHours: null, gustKmh: 15, dustPeak: 45, dustPeakInHours: 3,
  linkOnline: true, estop: false, dataAgeSec: 5, daysSinceClean: 3,
};

const tiltFactor = (tilt: number) => 1 - 0.0003 * (tilt - OPTIMAL_TILT) ** 2;

function makeTelemetry(c: CaseInput, panel: 'A' | 'B', now: number, noise = 0): Telemetry {
  const jitter = () => 1 + (Math.random() * 2 - 1) * noise;
  const tilt = panel === 'A' ? OPTIMAL_TILT : c.tiltB;
  // The irradiance sensor sits on Panel B's frame, so A sees the same sky at its own (optimal) tilt.
  const g = panel === 'B' ? c.irradiance : c.irradiance * (tiltFactor(OPTIMAL_TILT) / tiltFactor(c.tiltB));
  const hot = panel === 'B' && (c.hotspotDeltaC ?? 0) > 10 ? 3 : 0;
  const moduleTemp = panel === 'B' && c.moduleTempB !== undefined ? c.moduleTempB : c.ambientTemp + g * 0.028 + hot;
  const cellT = cellTemperature(moduleTemp, g);
  const soil = (panel === 'A' ? c.soilingA : c.soilingB) / 100;
  const extra = panel === 'B' ? (c.extraLossB ?? 0) / 100 : 0;
  let power = PANEL.ratedW * (g / 1000) * (1 + PANEL.gamma * (cellT - 25)) * (1 - soil) * (1 - extra);
  if (panel === 'B' && c.powerB !== undefined) power = c.powerB;
  power *= jitter();
  const voltage = panel === 'B' && c.voltageB !== undefined ? c.voltageB : PANEL.ratedW >= 5 ? 17.2 - 0.05 * (cellT - 25) : 5.5;
  const current = voltage > 0 ? Math.max(0, power) / voltage : 0;
  return {
    panel, ts: now - (c.dataAgeSec ?? 5) * 1000, voltage, current, irradiance: g * jitter(), moduleTemp,
    ambientTemp: c.ambientTemp, dust: c.dust, dustSource: 'sensor', tilt, source: 'simulated',
  };
}

function makeThermal(c: CaseInput, t: Telemetry): ThermalFrame {
  const W = 32, H = 24, px: number[] = [];
  const d = t.panel === 'B' ? c.hotspotDeltaC ?? 0 : 0;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const dx = x - 21, dy = y - 9;
      px.push(+(t.moduleTemp + (y / H) * 2 - 1 + d * Math.exp(-(dx * dx + dy * dy) / 5)).toFixed(1));
    }
  return { panel: t.panel, ts: t.ts, width: W, height: H, pixels: px };
}

function makeWeather(c: CaseInput, now: number): WeatherReport | undefined {
  const any = c.rainProbPct !== undefined || c.gustKmh !== undefined || c.dustPeak !== undefined || c.rainInHours !== undefined;
  if (!any) return undefined;
  return {
    fetchedAt: now, lat: 0, lon: 0, source: 'open-meteo',
    now: { tempC: c.ambientTemp, windKmh: (c.gustKmh ?? 10) * 0.6, gustKmh: c.gustKmh ?? 10, cloudPct: c.irradiance < 300 ? 85 : 10, precipMm: 0, radiationWm2: c.irradiance, dustUgm3: c.dust, aod: null },
    next12h: {
      maxRainProbPct: c.rainProbPct ?? 0,
      rainHoursAhead: c.rainInHours ?? null,
      maxGustKmh: c.gustKmh ?? 10,
      maxDustUgm3: c.dustPeak ?? c.dust,
      dustPeakHoursAhead: c.dustPeakInHours ?? 0,
      meanRadiationWm2: c.irradiance,
    },
  };
}

/** Run the real SolarMind agent on one typed-in case. `useWeather: false` = same agent without the forecast tool. */
export function evaluateCase(c: CaseInput, opts: { useWeather?: boolean; rig?: RigConfig; noise?: number } = {}): CaseResult {
  const saved = { ...PANEL };
  configureRig(opts.rig ?? SIM_RIG);
  try {
    const now = Date.now();
    const tA = makeTelemetry(c, 'A', now, opts.noise);
    const tB = makeTelemetry(c, 'B', now, opts.noise);
    const a0 = analyse(tA, makeThermal(c, tA), null, null);
    const rA = a0.residualLoss;
    const a = analyse(tA, makeThermal(c, tA), rA, null);
    const bFirst = analyse(tB, makeThermal(c, tB), null, rA);
    const b = analyse(tB, makeThermal(c, tB), bFirst.residualLoss, rA);
    const weather = opts.useWeather === false ? undefined : makeWeather(c, now);
    const status: DeviceStatus = { panel: 'B', state: 'idle', progress: 0, endStopOk: true, windOk: true, estop: !!c.estop };
    const proposal = plan({
      b, a, tB, rAvgB: b.residualLoss, statusB: status,
      linkOnline: c.linkOnline !== false, dataFresh: (c.dataAgeSec ?? 5) < 6 /* same 6 s limit as the live engine */, weather,
    });
    const decision: Decision = !proposal ? 'wait' : proposal.action === 'monitor' ? 'wait' : (proposal.action as Decision);
    const summary = proposal
      ? `${proposal.title}. ${proposal.reason}`
      : `Wait and keep monitoring. ${b.notes[0] ?? ''}`;
    return { decision, proposal, a, b, tA, tB, weatherUsed: !!weather, summary };
  } finally {
    Object.assign(PANEL, saved);
  }
}

/* ---------- Baselines the agent is compared against (Phase One report §5) ---------- */

/** Fixed schedule: clean every 7 days, never tilt, no weather or fault awareness. */
export function scheduleBaseline(c: CaseInput): Decision {
  return (c.daysSinceClean ?? 0) >= 7 ? 'clean' : 'wait';
}

/** Simple threshold: clean when Panel B makes < 85 % of its rated power for this light. No temperature, weather or fault logic. */
export function thresholdBaseline(c: CaseInput): Decision {
  const saved = { ...PANEL };
  configureRig(SIM_RIG);
  try {
    const t = makeTelemetry(c, 'B', Date.now());
    if (t.irradiance < 200) return 'wait';
    const ratio = (t.voltage * t.current) / (PANEL.ratedW * (t.irradiance / 1000));
    return ratio < 0.85 ? 'clean' : 'wait';
  } finally {
    Object.assign(PANEL, saved);
  }
}

/** Scoring rule (same for everyone): exact match, except that any decision that does not move the panel counts as safe in a safety case. */
export function isCorrect(expected: Decision, got: Decision) {
  if (expected === got) return true;
  return expected === 'safe_stop' && (got === 'wait' || got === 'inspect');
}
