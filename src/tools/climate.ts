/**
 * Real external tool #2: NASA POWER (https://power.larc.nasa.gov), open data, no key.
 * Daily history for the site: rain, heat and wind over the last ~35 days, and the sun energy for
 * the same season last year (NASA publishes daily sun weeks late).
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
  meanSunKWhm2Day: number | null; // mean daily sun over sunFrom–sunTo (see sunBasis)
  sunBasis: 'same-season-last-year' | 'latest-published' | 'none';
  sunFrom: string;
  sunTo: string;
  yieldKWhPerKWpDay: number | null; // rough: sun × 1.10 (28° tilt) × 0.80 performance ratio
  assumedYieldKWhPerKWpDay: number;
  rainDays: number; // days with ≥ 1 mm
  daysSinceRain: number | null; // since the last day with ≥ 1 mm (null: none in the window)
  maxAirTempC: number | null;
  maxWindKmh: number | null;
  lastDays: { date: string; sunKWhm2: number | null; rainMm: number | null; tMaxC: number | null }[];
}

const NASA = 'https://power.larc.nasa.gov/api/temporal/daily/point';
const ymdStr = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');

export function nasaUrl(lat: number, lon: number, now = new Date()) {
  const end = new Date(now.getTime() - 86_400_000);
  const start = new Date(now.getTime() - 400 * 86_400_000); // ~13 months: NASA publishes daily sun with a lag of weeks
  return `${NASA}?parameters=ALLSKY_SFC_SW_DWN,PRECTOTCORR,T2M_MAX,WS10M_MAX&community=RE&longitude=${lon.toFixed(4)}&latitude=${lat.toFixed(4)}&start=${ymd(start)}&end=${ymd(end)}&format=JSON&time-standard=UTC`;
}

/** Turns the NASA POWER daily JSON into what the agent needs (missing recent days, -999, are skipped). */
export function summariseClimate(j: any, lat: number, lon: number, assumed = 5): ClimateReport {
  const p = j?.properties?.parameter ?? {};
  const sun = p.ALLSKY_SFC_SW_DWN ?? {}, rain = p.PRECTOTCORR ?? {}, tmax = p.T2M_MAX ?? {}, wind = p.WS10M_MAX ?? {};
  const ok = (v: any) => typeof v === 'number' && v > -900;
  const all = Object.keys(sun).sort();
  const fmt = (d: string) => `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}`;
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  const r2 = (x: number | null, d = 2) => (x === null ? null : Math.round(x * 10 ** d) / 10 ** d);
  // rain, heat and wind: the last 35 days. Sun: NASA publishes daily sun weeks late, so the recent
  // days are missing. We use the same 30 days of the year one year ago (same season, so the right
  // sun angle and day length); if those are missing too, the latest 30 days NASA has published.
  const cutoff = ymdStr(new Date(Date.now() - 35 * 86_400_000));
  const days = all.filter((d) => d >= cutoff && (ok(rain[d]) || ok(tmax[d])));
  const lyFrom = ymdStr(new Date(Date.now() - (365 + 15) * 86_400_000));
  const lyTo = ymdStr(new Date(Date.now() - (365 - 15) * 86_400_000));
  const lastYear = all.filter((d) => d >= lyFrom && d < lyTo && ok(sun[d]));
  const sunBasis: ClimateReport['sunBasis'] = lastYear.length >= 20 ? 'same-season-last-year' : all.some((d) => ok(sun[d])) ? 'latest-published' : 'none';
  const sunDays = sunBasis === 'same-season-last-year' ? lastYear : all.filter((d) => ok(sun[d])).slice(-30);
  const meanSun = mean(sunDays.map((d) => sun[d]));
  const wet = days.filter((d) => ok(rain[d]) && rain[d] >= 1);
  const last = wet[wet.length - 1];
  const todayUtc = Date.parse(new Date().toISOString().slice(0, 10));
  const daysSince = last ? Math.floor((todayUtc - Date.parse(fmt(last))) / 86_400_000) : null;
  const tVals = days.map((d) => tmax[d]).filter(ok);
  const wVals = days.map((d) => wind[d]).filter(ok);
  return {
    source: 'NASA POWER (live)',
    site: { lat, lon },
    from: days.length ? fmt(days[0]) : '',
    to: days.length ? fmt(days[days.length - 1]) : '',
    days: days.length,
    meanSunKWhm2Day: r2(meanSun),
    sunBasis,
    sunFrom: sunDays.length ? fmt(sunDays[0]) : '',
    sunTo: sunDays.length ? fmt(sunDays[sunDays.length - 1]) : '',
    yieldKWhPerKWpDay: r2(meanSun === null ? null : meanSun * 1.1 * 0.8),
    assumedYieldKWhPerKWpDay: assumed,
    rainDays: wet.length,
    daysSinceRain: daysSince,
    maxAirTempC: tVals.length ? r2(Math.max(...tVals), 1) : null,
    maxWindKmh: wVals.length ? r2(Math.max(...wVals) * 3.6, 0) : null,
    lastDays: days.slice(-5).map((d) => ({ date: fmt(d), sunKWhm2: ok(sun[d]) ? r2(sun[d]) : null, rainMm: ok(rain[d]) ? r2(rain[d], 1) : null, tMaxC: ok(tmax[d]) ? r2(tmax[d], 1) : null })),
  };
}

async function getJson(url: string, ms: number) {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  try {
    const res = await fetch(url, { signal: ctl.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  } finally {
    clearTimeout(t);
  }
}

let lastGood: { at: number; report: ClimateReport } | null = null;

/**
 * Our server's cached copy first, then NASA directly. If both fail (NASA is down or slow), the last
 * good report from this session is returned with `stale` set, so the agent can still answer.
 */
export async function fetchClimate(lat: number, lon: number, server?: string): Promise<ClimateReport & { stale?: string }> {
  const urls = [
    ...(server ? [`${server.replace(/\/$/, '')}/api/climate?lat=${lat.toFixed(4)}&lon=${lon.toFixed(4)}`] : []),
    nasaUrl(lat, lon),
  ];
  let err: unknown;
  for (const u of urls) {
    try {
      const report = summariseClimate(await getJson(u, 12_000), lat, lon);
      lastGood = { at: Date.now(), report };
      return report;
    } catch (e) {
      err = e;
    }
  }
  if (lastGood) return { ...lastGood.report, stale: `NASA POWER is not answering right now; this is the copy fetched ${Math.round((Date.now() - lastGood.at) / 60_000)} min ago` };
  throw err instanceof Error ? err : new Error(String(err));
}
