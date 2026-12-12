import { PANEL, cellTemperature, dailyEnergyWh, expectedPower, median, residualLoss } from './pv';
import type { ActionKind, Analysis, DeviceStatus, Proposal, Telemetry, ThermalFrame } from './types';
import { WEATHER_LIMITS, type WeatherReport } from './tools/weather';

export const OPTIMAL_TILT = 28; // site optimum for Irbid-like latitude (brief §2.1)
const tiltFactor = (tilt: number) => 1 - 0.0003 * (tilt - OPTIMAL_TILT) ** 2;

export function isValid(t: Telemetry) {
  return (
    Number.isFinite(t.voltage) && t.voltage >= 0 && t.voltage < 30 &&
    Number.isFinite(t.current) && t.current >= 0 && t.current < 2 &&
    t.moduleTemp > -20 && t.moduleTemp < 100 &&
    t.irradiance >= 0 && t.irradiance < 1500
  );
}

/** Diagnose one panel from its latest sample, thermal frame and the recent residual-loss average. */
export function analyse(t: Telemetry, thermal: ThermalFrame | undefined, rAvg: number | null, baselineR: number | null, calib = 1): Analysis {
  const notes: string[] = [];
  const valid = isValid(t);
  const cellTemp = cellTemperature(t.moduleTemp, t.irradiance);
  const pMeas = t.voltage * t.current;
  const pExp = expectedPower(t.irradiance, cellTemp) * calib; // calib: measured/expected ratio on a clean panel (Hardware tab)
  const r = valid ? residualLoss(pMeas, pExp, t.irradiance) : null;

  let hotspotDelta = 0;
  let hotspotCount = 0;
  if (thermal && thermal.pixels.length) {
    const med = median(thermal.pixels);
    hotspotDelta = Math.max(...thermal.pixels) - med;
    hotspotCount = thermal.pixels.filter((p) => p > med + 10).length;
  }
  const dustLevel: Analysis['dustLevel'] = t.dust < 75 ? 'low' : t.dust < 150 ? 'moderate' : 'high';

  let lossCause: Analysis['lossCause'] = 'none';
  const persistent = rAvg ?? r ?? 0;
  if (!valid) {
    lossCause = 'sensor_fault';
    notes.push('Readings are outside physical limits. Motion is blocked until the sensor is checked.');
  } else if (t.irradiance < PANEL.irradianceThreshold) {
    lossCause = 'clouds';
    notes.push(`Irradiance ${t.irradiance.toFixed(0)} W/m² is below the ${PANEL.irradianceThreshold} W/m² threshold, so a drop in output is expected and loss is not evaluated.`);
  } else if (hotspotDelta > 10) {
    lossCause = 'hotspot';
    notes.push(`Thermal camera shows ${hotspotCount} cells ${hotspotDelta.toFixed(1)} °C above the panel median: possible cracked cell, bypass diode fault or bird dropping.`);
  } else if (persistent > 0.08) {
    if (dustLevel !== 'low' || (baselineR !== null && baselineR > 0.06)) {
      lossCause = 'soiling';
      notes.push(`Persistent ${(persistent * 100).toFixed(1)}% deficit after temperature correction, with ${dustLevel} airborne dust${baselineR !== null ? ` and the baseline panel at ${(baselineR * 100).toFixed(1)}%` : ''}: probable soiling.`);
    } else {
      lossCause = 'uncertain';
      notes.push(`Persistent ${(persistent * 100).toFixed(1)}% deficit but dust is low and the baseline is clean: check shading, wiring or sensor calibration first.`);
    }
  } else if (cellTemp > 65) {
    lossCause = 'temperature';
    notes.push(`Cell temperature ${cellTemp.toFixed(0)} °C reduces output by about ${(-PANEL.gamma * (cellTemp - 25) * 100).toFixed(0)}%. Cleaning will not fix this.`);
  } else {
    notes.push(r === null ? 'Waiting for enough light to evaluate.' : `Output is within ${(Math.max(0, persistent) * 100).toFixed(1)}% of the expected clean-panel power.`);
  }
  if (valid && Math.abs(t.tilt - OPTIMAL_TILT) > 6) notes.push(`Tilt ${t.tilt.toFixed(0)}° is ${Math.abs(t.tilt - OPTIMAL_TILT).toFixed(0)}° from the ${OPTIMAL_TILT}° optimum.`);

  let health = 100;
  if (!valid) health = 0;
  else {
    health -= Math.max(0, persistent) * 220;
    if (hotspotDelta > 10) health -= 25 + hotspotDelta;
    if (cellTemp > 65) health -= (cellTemp - 65) * 1.5;
    health -= Math.max(0, Math.abs(t.tilt - OPTIMAL_TILT) - 6) * 0.6;
  }
  health = Math.round(Math.max(0, Math.min(100, health)));

  const maintenance: Analysis['maintenance'] =
    lossCause === 'sensor_fault' ? 'urgent' : lossCause === 'hotspot' || lossCause === 'uncertain' ? 'inspection' : lossCause === 'soiling' ? 'cleaning' : 'none';

  return {
    panel: t.panel, ts: t.ts, powerMeasured: pMeas, powerExpected: pExp, cellTemp, residualLoss: r,
    lossCause, hotspotDelta, hotspotCount, dustLevel, health, maintenance, notes,
  };
}

export interface PlanContext {
  b: Analysis;
  a?: Analysis;
  tB: Telemetry;
  rAvgB: number | null;
  statusB?: DeviceStatus;
  linkOnline: boolean;
  dataFresh: boolean;
  weather?: WeatherReport; // Open-Meteo forecast, if fetched in the last hour
}

const uid = () => Math.random().toString(36).slice(2, 10);

/**
 * Decide stage: compare clean, tilt, wait, monitor and inspect for the actuated panel (B)
 * and return a proposal that needs explicit approval, or null to keep monitoring.
 * Safety rules are deterministic and cannot be overridden by the model.
 */
export function plan(ctx: PlanContext): Proposal | null {
  const { b, tB, rAvgB, statusB } = ctx;
  const now = Date.now();
  const safetyReasons: string[] = [];
  if (!ctx.linkOnline) safetyReasons.push('Controller link lost');
  if (!ctx.dataFresh) safetyReasons.push('Telemetry is stale');
  if (b.lossCause === 'sensor_fault') safetyReasons.push('Critical sensor fault');
  if (statusB?.estop) safetyReasons.push('Emergency stop is active');
  if (statusB && !statusB.windOk) safetyReasons.push('Wind limit exceeded');
  if (statusB && !statusB.endStopOk) safetyReasons.push('End stop fault');
  const wx = ctx.weather;
  if (wx && wx.now.gustKmh > WEATHER_LIMITS.maxGustKmhForMotion)
    safetyReasons.push(`Wind gusts ${wx.now.gustKmh.toFixed(0)} km/h above the ${WEATHER_LIMITS.maxGustKmhForMotion} km/h limit (Open-Meteo)`);
  const busy = statusB && (statusB.state === 'cleaning' || statusB.state === 'tilting');
  if (busy) return null;

  const daily = dailyEnergyWh();
  const base = { id: uid(), createdAt: now, expiresAt: now + 120_000, panel: 'B' as const, status: 'pending' as const };
  const scale = (wh: number) => (wh / daily) * PANEL.plantKWp * PANEL.dailyYieldKWhPerKWp * PANEL.energyValueJod;

  if (safetyReasons.length) {
    return {
      ...base, action: 'safe_stop', title: 'Safe stop: motion blocked',
      reason: `${safetyReasons.join(', ')}. The controller holds Panel B still and new motion is blocked. After recovery the agent revalidates data and asks for fresh approval.`,
      alternatives: [], expectedGainWh: 0, interventionWh: 0, netWh: 0, netJodPer33kWp: 0, confidence: 1,
      safety: { ok: false, reasons: safetyReasons },
    };
  }

  if (b.lossCause === 'clouds') return null; // monitor, no action just because output fell

  const r = Math.max(0, rAvgB ?? 0);
  const modelError = 0.02; // do not credit cleaning with the model's own uncertainty
  let cleanGain = b.lossCause === 'soiling' ? Math.max(0, r - modelError) * daily : 0;
  let cleanNote = b.lossCause === 'soiling' ? 'Brush pass recovers soiling loss' : 'No soiling evidence';
  // Weather-aware timing (Open-Meteo): rain will wash the panel; a coming dust peak would re-soil it.
  if (cleanGain > 0 && wx) {
    const f = wx.next12h;
    if (f.rainHoursAhead !== null && f.rainHoursAhead <= WEATHER_LIMITS.rainSkipCleanHours) {
      cleanGain = 0;
      cleanNote = `Rain is likely in ~${f.rainHoursAhead} h (${f.maxRainProbPct.toFixed(0)} %), which will wash the panel for free`;
    } else if (f.maxDustUgm3 !== null && f.maxDustUgm3 > WEATHER_LIMITS.dustStormUgm3 && (f.dustPeakHoursAhead ?? 0) > 0 && f.maxDustUgm3 > (wx.now.dustUgm3 ?? 0) * 1.5) {
      cleanGain = 0;
      cleanNote = `A dust peak of ${f.maxDustUgm3.toFixed(0)} µg/m³ is forecast in ~${f.dustPeakHoursAhead} h: clean after it passes`;
    }
  }
  const cleanNet = cleanGain - PANEL.cleanEnergyWh;
  const tiltGain = Math.abs(tB.tilt - OPTIMAL_TILT) > 4 ? daily * (tiltFactor(OPTIMAL_TILT) / tiltFactor(tB.tilt) - 1) : 0;
  const tiltNet = tiltGain - PANEL.tiltEnergyWh;

  const options: { action: ActionKind; netWh: number; gain: number; cost: number; note: string }[] = [
    { action: 'clean', netWh: cleanNet, gain: cleanGain, cost: PANEL.cleanEnergyWh, note: cleanNote },
    { action: 'tilt', netWh: tiltNet, gain: tiltGain, cost: PANEL.tiltEnergyWh, note: tiltGain > 0 ? `Move ${tB.tilt.toFixed(0)}° → ${OPTIMAL_TILT}°` : 'Tilt already near optimum' },
    { action: 'wait', netWh: 0, gain: 0, cost: 0, note: 'Keep monitoring' },
  ];

  if (b.lossCause === 'hotspot') {
    return {
      ...base, action: 'inspect', title: 'Inspect Panel B for a hot spot',
      reason: b.notes[0] + ' Cleaning or tilting will not fix this, and a hot spot can damage the module. Approve to log an inspection request.',
      alternatives: options.map(({ action, netWh, note }) => ({ action, netWh, note })),
      expectedGainWh: 0, interventionWh: 0, netWh: 0, netJodPer33kWp: 0, confidence: 0.85,
      safety: { ok: true, reasons: [] },
    };
  }
  if (b.lossCause === 'uncertain') {
    return {
      ...base, action: 'inspect', title: 'Unexplained loss: check before cleaning',
      reason: b.notes[0],
      alternatives: options.map(({ action, netWh, note }) => ({ action, netWh, note })),
      expectedGainWh: 0, interventionWh: 0, netWh: 0, netJodPer33kWp: 0, confidence: 0.5,
      safety: { ok: true, reasons: [] },
    };
  }

  const best = [...options].sort((x, y) => y.netWh - x.netWh)[0];
  if (best.action === 'wait' || best.netWh < PANEL.minNetWh) return null;

  const conf =
    best.action === 'clean'
      ? Math.min(0.95, 0.55 + (b.dustLevel === 'high' ? 0.25 : b.dustLevel === 'moderate' ? 0.15 : 0) + Math.min(0.15, r))
      : 0.8;
  return {
    ...base,
    action: best.action,
    targetTilt: best.action === 'tilt' ? OPTIMAL_TILT : undefined,
    title: best.action === 'clean' ? 'Clean Panel B' : `Tilt Panel B to ${OPTIMAL_TILT}°`,
    reason:
      best.action === 'clean'
        ? `${b.notes[0]} Cleaning should recover about ${best.gain.toFixed(1)} Wh over the next 24 h for ${best.cost} Wh of brush energy.`
        : `Panel B is at ${tB.tilt.toFixed(0)}°. Moving to ${OPTIMAL_TILT}° should add about ${best.gain.toFixed(1)} Wh over 24 h for ${best.cost} Wh of motor energy.`,
    alternatives: options.filter((o) => o.action !== best.action).map(({ action, netWh, note }) => ({ action, netWh, note })),
    expectedGainWh: best.gain,
    interventionWh: best.cost,
    netWh: best.netWh,
    netJodPer33kWp: scale(best.netWh),
    confidence: conf,
    safety: { ok: true, reasons: [] },
  };
}
