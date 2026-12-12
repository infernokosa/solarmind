/**
 * Real external tool #1: Open-Meteo (https://open-meteo.com), free, no API key for non-commercial use.
 *  - Weather forecast API: irradiance, cloud cover, rain probability, wind.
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
  source: 'open-meteo';
}

const FORECAST = 'https://api.open-meteo.com/v1/forecast';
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
  const [wx, air] = await Promise.all([
    getJson(
      `${FORECAST}?${q}&current=temperature_2m,wind_speed_10m,wind_gusts_10m,cloud_cover,precipitation` +
        `&hourly=precipitation_probability,shortwave_radiation,wind_gusts_10m&forecast_days=2`,
    ),
    getJson(`${AIR}?${q}&hourly=dust,aerosol_optical_depth&forecast_days=2`).catch(() => null), // air quality is optional
  ]);
  const nowSec = Date.now() / 1000;
  const h = wx.hourly;
  const i0 = slot(h.time, nowSec);
  const win = (arr: (number | null)[] | undefined, start: number) => (arr ?? []).slice(start, start + 12).map((v) => (typeof v === 'number' ? v : 0));
  const rain = win(h.precipitation_probability, i0);
  const gust = win(h.wind_gusts_10m, i0);
  const rad = win(h.shortwave_radiation, i0);
  const rainIdx = rain.findIndex((p) => p >= 60);

  let dustNow: number | null = null, aodNow: number | null = null, dustMax: number | null = null, dustPeak: number | null = null;
  if (air?.hourly?.time) {
    const j0 = slot(air.hourly.time, nowSec);
    const d = air.hourly.dust as (number | null)[] | undefined;
    const a = air.hourly.aerosol_optical_depth as (number | null)[] | undefined;
    dustNow = typeof d?.[j0] === 'number' ? d[j0]! : null;
    aodNow = typeof a?.[j0] === 'number' ? a[j0]! : null;
    const dw = win(d, j0);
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
    source: 'open-meteo',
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
