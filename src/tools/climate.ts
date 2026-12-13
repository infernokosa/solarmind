/**
 * Real external tool #2: NASA POWER (https://power.larc.nasa.gov), open data, no key.
 * Daily history for the site over the last ~30 days: sun energy, rain, heat and wind.
 * The agent uses it to judge how dust has built up (days since the last real rain), to check the
 * yield behind the savings numbers, and to explain a weak day. Fetched live on each call, through
 * our server when there is one (it caches for 6 h), otherwise straight from NASA.
 */

export interface ClimateReport {
  source: 'NASA POWER (live)';
  site: { lat: number; lon: number };
  from: string;
  to: string;
  days: number;
  meanSunKWhm2Day: number | null;
  yieldKWhPerKWpDay: number | null; // rough: sun × 1.10 (28° tilt) × 0.80 performance ratio
  assumedYieldKWhPerKWpDay: number;
  rainDays: number; // days with ≥ 1 mm
  daysSinceRain: number | null; // since the last day with ≥ 1 mm (null: none in the window)
  maxAirTempC: number | null;
  maxWindKmh: number | null;
  lastDays: { date: string; sunKWhm2: number | null; rainMm: number | null; tMaxC: number | null }[];
}

const NASA = 'https://power.larc.nasa.gov/api/temporal/daily/point';
const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');

export function nasaUrl(lat: number, lon: number, now = new Date()) {
  const end = new Date(now.getTime() - 86_400_000);
  const start = new Date(now.getTime() - 35 * 86_400_000);
  return `${NASA}?parameters=ALLSKY_SFC_SW_DWN,PRECTOTCORR,T2M_MAX,WS10M_MAX&community=RE&longitude=${lon.toFixed(4)}&latitude=${lat.toFixed(4)}&start=${ymd(start)}&end=${ymd(end)}&format=JSON&time-standard=UTC`;
}

/** Turns the NASA POWER daily JSON into what the agent needs (missing recent days, -999, are skipped). */
export function summariseClimate(j: any, lat: number, lon: number, assumed = 5): ClimateReport {
  const p = j?.properties?.parameter ?? {};
  const sun = p.ALLSKY_SFC_SW_DWN ?? {}, rain = p.PRECTOTCORR ?? {}, tmax = p.T2M_MAX ?? {}, wind = p.WS10M_MAX ?? {};
  const ok = (v: any) => typeof v === 'number' && v > -900;
  const days = Object.keys(sun).sort().filter((d) => ok(sun[d]) || ok(rain[d]));
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const r2 = (x: number | null, d = 2) => (x === null ? null : Math.round(x * 10 ** d) / 10 ** d);
  const sunVals = days.map((d) => sun[d]).filter(ok);
  const meanSun = mean(sunVals);
  const wet = days.filter((d) => ok(rain[d]) && rain[d] >= 1);
  const last = wet[wet.length - 1];
  const fmt = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  const daysSince = last ? Math.round((Date.now() - Date.parse(fmt(last))) / 86_400_000) : null;
  const tVals = days.map((d) => tmax[d]).filter(ok);
  const wVals = days.map((d) => wind[d]).filter(ok);
  return {
    source: 'NASA POWER (live)',
    site: { lat, lon },
    from: days.length ? fmt(days[0]) : '',
    to: days.length ? fmt(days[days.length - 1]) : '',
    days: days.length,
    meanSunKWhm2Day: r2(meanSun),
    yieldKWhPerKWpDay: r2(meanSun === null ? null : meanSun * 1.1 * 0.8),
    assumedYieldKWhPerKWpDay: assumed,
    rainDays: wet.length,
    daysSinceRain: daysSince,
    maxAirTempC: tVals.length ? r2(Math.max(...tVals), 1) : null,
    maxWindKmh: wVals.length ? r2(Math.max(...wVals) * 3.6, 0) : null,
    lastDays: days.slice(-5).map((d) => ({ date: fmt(d), sunKWhm2: ok(sun[d]) ? r2(sun[d]) : null, rainMm: ok(rain[d]) ? r2(rain[d], 1) : null, tMaxC: ok(tmax[d]) ? r2(tmax[d], 1) : null })),
  };
}

export async function fetchClimate(lat: number, lon: number, server?: string): Promise<ClimateReport> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 20_000);
  try {
    const url = server ? `${server.replace(/\/$/, '')}/api/climate?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}` : nasaUrl(lat, lon);
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return summariseClimate(await res.json(), lat, lon);
  } finally {
    clearTimeout(t);
  }
}
