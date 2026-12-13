/**
 * Real external tool #1: Open-Meteo (https://open-meteo.com), free, no API key for non-commercial use.
 *  - Weather forecast: the NOAA GFS model through Open-Meteo's GFS API (as in the phase-1 proposal):
 *    irradiance, cloud cover, rain probability, wind. If GFS has a gap, Open-Meteo's default forecast fills it.
 *  - Air-quality API: surface dust (µg/m³) and aerosol optical depth.
 * The agent uses it to decide WHEN to act: no cleaning just before rain, no motion in high wind,
 * and site dust when the rig has no dust sensor.
 */

export interface WeatherReport {
  fetchedAt: number;
  lat: number;
  lon: number;
  now: {
    tempC: number;
    windKmh: number;
    gustKmh: number;
    cloudPct: number;
    precipMm: number;
    radiationWm2: number;
    dustUgm3: number | null;
    aod: number | null;
  };
  next12h: {
    maxRainProbPct: number;
    rainHoursAhead: number | null; // first hour with ≥ 60 % rain probability
    maxGustKmh: number;
    maxDustUgm3: number | null;
    dustPeakHoursAhead: number | null;
    meanRadiationWm2: number;
  };
  /** Next 24 hourly slots (for the day planner). Missing on reports made by hand (test cases). */
  hourly?: { time: number[]; rainProbPct: number[]; gustKmh: number[]; radiationWm2: number[]; dustUgm3: (number | null)[] };
  source: 'open-meteo' | 'demo';
  model?: 'NOAA GFS' | 'Open-Meteo best match'; // forecast model behind a live report
}

const FORECAST = 'https://api.open-meteo.com/v1/forecast';
const GFS = 'https://api.open-meteo.com/v1/gfs'; // NOAA GFS
const AIR = 'https://air-quality-api.open-meteo.com/v1/air-quality';

async function getJson(url: string, timeoutMs = 10_000) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

/** Index of the hourly slot that contains `nowSec` (Open-Meteo hourly values describe the preceding hour). */
function slot(times: number[], nowSec: number) {
  let i = times.findIndex((t) => t >= nowSec);
  if (i < 0) i = times.length - 1;
  return i;
}

export async function fetchWeather(lat: number, lon: number): Promise<WeatherReport> {
  const q = `latitude=${lat.toFixed(4)}&longitude=${lon.toFixed(4)}&timeformat=unixtime`;
  const wxQuery = `${q}&current=temperature_2m,wind_speed_10m,wind_gusts_10m,cloud_cover,precipitation` +
    `&hourly=precipitation_probability,shortwave_radiation,wind_gusts_10m&forecast_days=2`;
  const usable = (j: any) => Array.isArray(j?.hourly?.time) && (j.hourly.precipitation_probability ?? []).some((v: unknown) => typeof v === 'number') && (j.hourly.wind_gusts_10m ?? []).some((v: unknown) => typeof v === 'number');
  const [gfs, air] = await Promise.all([
    getJson(`${GFS}?${wxQuery}`).catch(() => null),
    getJson(`${AIR}?${q}&hourly=dust,aerosol_optical_depth&forecast_days=2`).catch(() => null), // air quality is optional
  ]);
  const model: WeatherReport['model'] = usable(gfs) ? 'NOAA GFS' : 'Open-Meteo best match';
  const wx = usable(gfs) ? gfs : await getJson(`${FORECAST}?${wxQuery}`);
  const nowSec = Date.now() / 1000;
  const h = wx.hourly;
  const i0 = slot(h.time, nowSec);
  const win = (arr: (number | null)[] | undefined, start: number) => (arr ?? []).slice(start, start + 12).map((v) => (typeof v === 'number' ? v : 0));
  const rain = win(h.precipitation_probability, i0);
  const gust = win(h.wind_gusts_10m, i0);
  const rad = win(h.shortwave_radiation, i0);
  const rainIdx = rain.findIndex((p) => p >= 60);
  const win24 = (arr: (number | null)[] | undefined, start: number) => (arr ?? []).slice(start, start + 24).map((v) => (typeof v === 'number' ? v : 0));
  let dust24: (number | null)[] = win24(h.shortwave_radiation, i0).map(() => null);

  let dustNow: number | null = null, aodNow: number | null = null, dustMax: number | null = null, dustPeak: number | null = null;
  if (air?.hourly?.time) {
    const j0 = slot(air.hourly.time, nowSec);
    const d = air.hourly.dust as (number | null)[] | undefined;
    const a = air.hourly.aerosol_optical_depth as (number | null)[] | undefined;
    dustNow = typeof d?.[j0] === 'number' ? d[j0]! : null;
    aodNow = typeof a?.[j0] === 'number' ? a[j0]! : null;
    const dw = win(d, j0);
    dust24 = dust24.map((_, k) => {
      const t = (h.time as number[])[i0 + k];
      const j = (air.hourly.time as number[]).indexOf(t);
      return j >= 0 && typeof d?.[j] === 'number' ? d[j]! : null;
    });
    if (dw.length) {
      dustMax = Math.max(...dw);
      dustPeak = dw.indexOf(dustMax);
    }
  }

  const c = wx.current ?? {};
  return {
    fetchedAt: Date.now(),
    lat,
    lon,
    now: {
      tempC: c.temperature_2m ?? NaN,
      windKmh: c.wind_speed_10m ?? 0,
      gustKmh: c.wind_gusts_10m ?? 0,
      cloudPct: c.cloud_cover ?? 0,
      precipMm: c.precipitation ?? 0,
      radiationWm2: rad[0] ?? 0,
      dustUgm3: dustNow,
      aod: aodNow,
    },
    next12h: {
      maxRainProbPct: rain.length ? Math.max(...rain) : 0,
      rainHoursAhead: rainIdx >= 0 ? rainIdx : null,
      maxGustKmh: gust.length ? Math.max(...gust) : 0,
      maxDustUgm3: dustMax,
      dustPeakHoursAhead: dustPeak,
      meanRadiationWm2: rad.length ? rad.reduce((s, v) => s + v, 0) / rad.length : 0,
    },
    hourly: {
      time: (h.time as number[]).slice(i0, i0 + 24).map((t) => t * 1000),
      rainProbPct: win24(h.precipitation_probability, i0),
      gustKmh: win24(h.wind_gusts_10m, i0),
      radiationWm2: win24(h.shortwave_radiation, i0),
      dustUgm3: dust24,
    },
    source: 'open-meteo',
    model,
  };
}

/** Limits the agent applies to the forecast (deterministic, not the model). */
export const WEATHER_LIMITS = {
  maxGustKmhForMotion: 45, // no tilt or brush in strong gusts
  rainSkipCleanHours: 6, // rain this soon will wash the panel: skip cleaning
  dustStormUgm3: 150, // a dust peak above this is coming: clean after it, not before
};

export function weatherSummary(w: WeatherReport) {
  const n = w.now, f = w.next12h;
  return [
    `${n.tempC.toFixed(0)} °C, cloud ${n.cloudPct.toFixed(0)} %, wind ${n.windKmh.toFixed(0)} km/h (gusts ${n.gustKmh.toFixed(0)})`,
    `rain chance next 12 h up to ${f.maxRainProbPct.toFixed(0)} %${f.rainHoursAhead !== null ? ` (likely in ~${f.rainHoursAhead} h)` : ''}`,
    n.dustUgm3 !== null ? `dust ${n.dustUgm3.toFixed(0)} µg/m³ now, peak ${f.maxDustUgm3?.toFixed(0)} in ~${f.dustPeakHoursAhead} h` : 'dust forecast unavailable',
  ].join('; ');
}

export type WeatherMode = 'live' | 'calm' | 'rain' | 'dust_storm' | 'windy';
export const WEATHER_MODES: { id: WeatherMode; label: string; hint: string }[] = [
  { id: 'live', label: 'Live (Open-Meteo)', hint: 'Real forecast for the site. Real wind or rain can block actions.' },
  { id: 'calm', label: 'Calm day (demo)', hint: 'Clear, light wind, no rain: shows the full clean / tilt flow.' },
  { id: 'rain', label: 'Rain in 3 h (demo)', hint: 'The agent should skip cleaning and let the rain wash the panel.' },
  { id: 'dust_storm', label: 'Dust storm in 4 h (demo)', hint: 'The agent should wait and clean after the storm.' },
  { id: 'windy', label: 'Strong wind (demo)', hint: 'Gusts 58 km/h: all motion is blocked.' },
];

/** Demo weather, clearly labelled source 'demo'. Built on the same shape as the live report. */
export function demoWeather(mode: Exclude<WeatherMode, 'live'>, lat: number, lon: number): WeatherReport {
  const now = Date.now();
  const t0 = Math.floor(now / 3600_000) * 3600_000;
  const time = Array.from({ length: 24 }, (_, k) => t0 + k * 3600_000);
  const hourLocal = (t: number) => new Date(t).getHours();
  const rad = time.map((t) => { const h = hourLocal(t); return h >= 6 && h <= 18 ? Math.round(Math.sin((Math.PI * (h - 6)) / 12) * 850) : 0; });
  const rain: number[] = time.map((_, k) => (mode === 'rain' && k >= 3 && k <= 6 ? 80 : 5));
  const gust: number[] = time.map(() => (mode === 'windy' ? 58 : 16));
  const dust: number[] = time.map((_, k) => (mode === 'dust_storm' && k >= 4 && k <= 7 ? 320 : 45));
  const first = rain.findIndex((r) => r >= 60);
  const d12 = dust.slice(0, 12);
  const dmax = Math.max(...d12);
  return {
    fetchedAt: now, lat, lon, source: 'demo',
    now: { tempC: 24, windKmh: mode === 'windy' ? 35 : 9, gustKmh: gust[0], cloudPct: mode === 'rain' ? 60 : 8, precipMm: 0, radiationWm2: rad[0], dustUgm3: dust[0], aod: 0.2 },
    next12h: {
      maxRainProbPct: Math.max(...rain.slice(0, 12)), rainHoursAhead: first >= 0 && first < 12 ? first : null,
      maxGustKmh: Math.max(...gust.slice(0, 12)), maxDustUgm3: dmax, dustPeakHoursAhead: d12.indexOf(dmax),
      meanRadiationWm2: rad.slice(0, 12).reduce((a, b) => a + b, 0) / 12,
    },
    hourly: { time, rainProbPct: rain, gustKmh: gust, radiationWm2: rad, dustUgm3: dust },
  };
}
