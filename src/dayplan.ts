/**
 * Day planner: uses the hourly Open-Meteo forecast for the next 24 h to pick WHEN to act,
 * not just whether to act now. Cleaning is worth the energy it recovers until the panel is
 * washed by rain or re-soiled by a dust peak, so the best slot is the calm hour that
 * protects the most sunshine. Tilting is done in the first calm hour.
 */
import { OPTIMAL_TILT } from './agent';
import { PANEL } from './pv';
import { WEATHER_LIMITS, type WeatherReport } from './tools/weather';

export interface DayHour { t: number; rain: number; gust: number; rad: number; dust: number | null; flags: ('rain' | 'wind' | 'dust')[] }
export interface DayStep { at: number; action: 'clean' | 'tilt' | 'skip_clean' | 'monitor'; why: string; netWh?: number }
export interface DayPlan { hours: DayHour[]; steps: DayStep[]; summary: string; made: number }

export interface DayInput {
  weather: WeatherReport;
  lossPct: number | null; // Panel B residual loss now, % (soiling only)
  soiling: boolean; // diagnosis says the loss is dirt
  tiltDeg: number;
}

const hhmm = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function planDay(inp: DayInput): DayPlan | string {
  const h = inp.weather.hourly;
  if (!h || h.time.length < 6) return 'Hourly forecast not available yet. Refresh the weather first.';
  const n = h.time.length;
  const hours: DayHour[] = h.time.map((t, k) => {
    const flags: DayHour['flags'] = [];
    if (h.rainProbPct[k] >= 60) flags.push('rain');
    if (h.gustKmh[k] > WEATHER_LIMITS.maxGustKmhForMotion) flags.push('wind');
    if ((h.dustUgm3[k] ?? 0) > WEATHER_LIMITS.dustStormUgm3) flags.push('dust');
    return { t, rain: h.rainProbPct[k], gust: h.gustKmh[k], rad: h.radiationWm2[k], dust: h.dustUgm3[k], flags };
  });
  const steps: DayStep[] = [];
  const firstRain = hours.findIndex((x) => x.flags.includes('rain'));
  const sunWh = (from: number, to: number) => hours.slice(from, to).reduce((s, x) => s + (PANEL.ratedW * x.rad) / 1000, 0); // Wh a clean panel makes

  // Cleaning
  const r = Math.max(0, (inp.lossPct ?? 0) / 100 - 0.02);
  if (inp.soiling && r > 0) {
    const netAt = (k: number) => {
      const storm = hours.findIndex((x, j) => j > k && x.flags.includes('dust'));
      const until = Math.min(firstRain >= k ? firstRain : n, storm >= 0 ? storm : n);
      const why = until === n ? 'end' : until === firstRain ? 'rain' : 'dust';
      return { k, net: r * sunWh(k, until) - PANEL.cleanEnergyWh, until, why };
    };
    let best = { k: -1, net: -Infinity, until: n, why: 'end' };
    for (let k = 0; k < n; k++) {
      if (hours[k].flags.includes('wind')) continue;
      const c = netAt(k);
      if (c.net > best.net + 0.01) best = c;
    }
    if (firstRain >= 0 && firstRain <= 6 && (best.k < 0 || best.net < PANEL.minNetWh)) {
      steps.push({ at: hours[firstRain].t, action: 'skip_clean', why: `Rain (${hours[firstRain].rain.toFixed(0)} %) around ${hhmm(hours[firstRain].t)} will wash Panel B for free: no brush energy needed.` });
    } else if (best.k < 0) {
      steps.push({ at: hours[0].t, action: 'skip_clean', why: 'Wind stays above the safe limit all day: no cleaning window.' });
    } else if (best.net < PANEL.minNetWh) {
      steps.push({ at: hours[best.k].t, action: 'skip_clean', why: `The best slot would recover only ${best.net.toFixed(2)} Wh before the panel gets dirty or washed again, not worth the brush.` });
    } else {
      const end = best.until < n ? ` until ${best.why === 'rain' ? 'the rain' : 'the next dust peak'} at ${hhmm(hours[best.until].t)}` : ' over the next 24 h';
      const nowNet = netAt(0).net;
      steps.push({
        at: hours[best.k].t, action: 'clean', netWh: best.net,
        why: `Clean at ${hhmm(hours[best.k].t)}: recovers ~${(best.net + PANEL.cleanEnergyWh).toFixed(1)} Wh${end} for ${PANEL.cleanEnergyWh} Wh of brush energy${best.k > 0 ? ` (cleaning now would net ${nowNet.toFixed(1)} Wh${hours[0].flags.includes('wind') ? ', and wind blocks it now' : ''})` : ''}.`,
      });
    }
  }

  // Tilt: first calm hour, if far enough from the optimum to be worth it.
  const off = Math.abs(inp.tiltDeg - OPTIMAL_TILT);
  if (off > 4) {
    const f = (t: number) => 1 - 0.0003 * (t - OPTIMAL_TILT) ** 2;
    const gain = sunWh(0, n) * (f(OPTIMAL_TILT) / f(inp.tiltDeg) - 1) - PANEL.tiltEnergyWh;
    const calm = hours.findIndex((x) => !x.flags.includes('wind'));
    if (gain >= PANEL.minNetWh && calm >= 0)
      steps.push({ at: hours[calm].t, action: 'tilt', netWh: gain, why: `Tilt to ${OPTIMAL_TILT}° at ${hhmm(hours[calm].t)}${calm > 0 ? ' (first hour with gusts under the limit)' : ''}: +${gain.toFixed(1)} Wh over 24 h.` });
  }

  if (!steps.length) steps.push({ at: hours[0].t, action: 'monitor', why: 'Panel B is clean and near the best tilt: just keep monitoring.' });
  steps.sort((a, b) => a.at - b.at);
  const sum = steps.map((s) => s.why).join(' ');
  return { hours, steps, summary: sum, made: Date.now() };
}
