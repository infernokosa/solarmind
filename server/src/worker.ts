/**
 * SolarMind planner proxy (Cloudflare Worker).
 * The phone/web app sends only the conversation; this server adds the fixed system prompt and
 * tool list, calls Claude Haiku with the API key it keeps secret, and returns the message.
 *
 * The same Worker also serves the exported web app (static assets), so judges get one link
 * where the app, the Claude planner and the Open-Meteo calls all work.
 *
 * Secrets / vars (wrangler secret put ...):
 *   ANTHROPIC_API_KEY  required
 *   APP_TOKEN          optional shared token; the app sends it as X-SolarMind-Token
 *   DEVICE_KEY         optional key the ESP32 (Wokwi or real) sends as X-Device-Key
 *
 * Device hub (Durable Object HUB, see hub.ts):
 *   POST /api/readings/<mokxi|wokwi|real>   ESP32 → server, every ~2 s; the reply carries any approved command
 *   GET  /api/live/<source>       latest readings + status (the app polls this)
 *   GET  /api/history/<source>    last ~20 min
 *   GET  /api/devices                 which sources are online
 *   POST /api/command/<source>    app → ESP32: approved clean/tilt, or {action:"stop"}
 *   POST /api/estop/<source>      {on:false} releases the emergency stop
 */
import Anthropic from '@anthropic-ai/sdk';
import { SYSTEM, TOOLS } from './spec';
import { HubObject } from './hub';
import { qwenStep, QWEN_MODEL, type AiBinding } from './qwen';
export { HubObject };

export interface Env {
  ANTHROPIC_API_KEY?: string;
  LLM?: string; // 'qwen' → Qwen 3 on Cloudflare Workers AI (binding AI); otherwise Claude
  AI?: AiBinding;
  PUBLIC_DAILY_STEPS?: string; // planner steps per day allowed without the app token (shared), 0/unset = token only
  QWEN_EFFORT?: string; // low | medium | xhigh (default low)
  CLAUDE?: { fetch(req: Request): Promise<Response> }; // service binding to the Claude worker: backup when Qwen fails
  APP_TOKEN?: string;
  ASSETS?: { fetch: (req: Request) => Promise<Response> }; // the exported web app (../dist), if deployed with it
  DEVICE_KEY?: string;
  HUB?: { idFromName(n: string): unknown; get(id: unknown): { fetch(req: Request): Promise<Response> } };
}

const MODEL = 'claude-haiku-5-5';

/** After Qwen reports its daily free limit, skip it until the next UTC midnight (when Cloudflare resets it). */
let qwenPausedUntil = 0;
const nextUtcMidnight = () => { const d = new Date(); d.setUTCHours(24, 0, 0, 0); return d.getTime(); };
const MAX_BODY = 200_000; // bytes
const MAX_MESSAGES = 40;

const cors = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, X-SolarMind-Token, X-Device-Key, X-SolarMind-Test-Backup, X-SolarMind-No-Backup',
  'Access-Control-Expose-Headers': 'X-SolarMind-Backup',
};
const publicLimit = (env: Env) => Math.max(0, Math.min(2000, Number(env.PUBLIC_DAILY_STEPS ?? 0) || 0));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...cors } });

export async function handle(req: Request, env: Env, client?: Anthropic): Promise<Response> {
  const url = new URL(req.url);
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
  const qwen = env.LLM === 'qwen';
  if (req.method === 'GET' && url.pathname === '/health') return json({ ok: true, model: qwen ? QWEN_MODEL : MODEL, keyConfigured: qwen ? !!env.AI : !!env.ANTHROPIC_API_KEY, hub: !!env.HUB, tokenRequired: !!env.APP_TOKEN, publicSteps: publicLimit(env), ...(qwen ? { backup: env.CLAUDE ? MODEL : null, qwenPaused: Date.now() < qwenPausedUntil } : {}) });
  if (req.method === 'GET' && url.pathname === '/api/climate') return climateRoute(url);
  if (url.pathname.startsWith('/api/')) return hubRoute(req, url, env);
  if (req.method !== 'POST' || url.pathname !== '/v1/plan-step') {
    if (env.ASSETS && req.method === 'GET') return env.ASSETS.fetch(req); // serve the web app
    return json({ error: 'not found' }, 404);
  }
  const isPublic = !!env.APP_TOKEN && req.headers.get('X-SolarMind-Token') !== env.APP_TOKEN;
  if (isPublic) {
    // no (or wrong) token: allowed only within the small public daily allowance
    if (!publicLimit(env) || !env.HUB) return json({ error: 'bad app token' }, 401);
    const stub = env.HUB.get(env.HUB.idFromName('hub'));
    const q = await stub.fetch(new Request('https://hub/internal/quota', { method: 'POST', body: JSON.stringify({ ip: req.headers.get('CF-Connecting-IP') ?? '?', total: publicLimit(env), perIp: 60 }) }));
    const qj = (await q.json().catch(() => ({ ok: false }))) as { ok?: boolean };
    if (!qj.ok) return json({ error: 'public daily limit reached: open the judge link with the access key' }, 429);
  }
  if (qwen && !env.AI) return json({ error: 'Workers AI binding (AI) is not set on the server' }, 500);
  if (!qwen && !env.ANTHROPIC_API_KEY && !client) return json({ error: 'ANTHROPIC_API_KEY is not set on the server' }, 500);

  const raw = await req.text();
  if (raw.length > MAX_BODY) return json({ error: 'request too large' }, 413);
  let messages: Anthropic.MessageParam[];
  try {
    messages = JSON.parse(raw).messages;
  } catch {
    return json({ error: 'invalid JSON' }, 400);
  }
  if (!Array.isArray(messages) || messages.length === 0 || messages.length > MAX_MESSAGES) return json({ error: `messages must be an array of 1–${MAX_MESSAGES}` }, 400);
  if (messages.some((m) => m?.role !== 'user' && m?.role !== 'assistant')) return json({ error: 'only user and assistant messages are accepted' }, 400);

  if (qwen) {
    // Claude backup through the service binding: same app token, same prompt and tools on that server
    const backup = async (why: string) => {
      const res = await env.CLAUDE!.fetch(new Request('https://claude.internal/v1/plan-step', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SolarMind-Token': env.APP_TOKEN ?? '' }, body: raw }));
      const body = (await res.json().catch(() => ({ error: 'backup server returned no JSON' }))) as Record<string, unknown>;
      const out = json({ ...body, backup: why }, res.status); // the app says why the backup answered
      out.headers.set('X-SolarMind-Backup', why);
      return out;
    };
    // Qwen's small free daily allowance is kept for the judge link (with the access key); the open link uses the backup
    if (env.CLAUDE && isPublic) return backup('public-link');
    // Qwen-only test runs (access key required): no backup, so the score is Qwen's own
    const noBackup = !isPublic && req.headers.get('X-SolarMind-No-Backup') === '1';
    if (env.CLAUDE && !noBackup && Date.now() < qwenPausedUntil) return backup('qwen-daily-limit');
    if (env.CLAUDE && req.headers.get('X-SolarMind-Test-Backup') === '1') return backup('test'); // token already checked: lets us verify the backup path live
    try {
      return json(await qwenStep(env.AI!, messages as any, env.QWEN_EFFORT || undefined));
    } catch (e) {
      const m = String((e as Error)?.message ?? e);
      const quota = /4006|neurons|daily|quota|limit/i.test(m);
      if (quota) qwenPausedUntil = nextUtcMidnight();
      if (env.CLAUDE && !noBackup) return backup(quota ? 'qwen-daily-limit' : 'qwen-error');
      if (quota) return json({ error: 'Qwen daily free limit reached, try again later' }, 429);
      return json({ error: `Qwen (Workers AI) error: ${m.slice(0, 200)}` }, 502);
    }
  }
  const anthropic = client ?? new Anthropic({ apiKey: env.ANTHROPIC_API_KEY });
  try {
    const msg = await anthropic.messages.create({
      model: MODEL,
      max_tokens: 8000,
      system: SYSTEM,
      tools: TOOLS,
      messages,
    });
    return json(msg);
  } catch (e) {
    if (e instanceof Anthropic.RateLimitError) return json({ error: 'Claude rate limit reached, try again in a minute' }, 429);
    if (e instanceof Anthropic.AuthenticationError) return json({ error: 'The server API key is invalid' }, 502);
    if (e instanceof Anthropic.APIConnectionError) return json({ error: 'Could not reach the Claude API' }, 502);
    if (e instanceof Anthropic.APIError) return json({ error: `Claude API error ${e.status ?? ''}: ${e.type ?? e.message}` }, 502);
    return json({ error: (e as Error)?.message ?? 'unknown error' }, 500);
  }
}

/** NASA POWER daily history for the site (open data), fetched server-side and cached for 6 h. */
async function climateRoute(url: URL): Promise<Response> {
  const la = url.searchParams.get('lat'), lo = url.searchParams.get('lon');
  const lat = Number(la), lon = Number(lo);
  if (!la || !lo || !Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) return json({ error: 'lat and lon are required' }, 400);
  const day = new Date();
  const ymd = (d: Date) => d.toISOString().slice(0, 10).replace(/-/g, '');
  const start = ymd(new Date(day.getTime() - 400 * 86_400_000)), end = ymd(new Date(day.getTime() - 86_400_000));
  const nasa = `https://power.larc.nasa.gov/api/temporal/daily/point?parameters=ALLSKY_SFC_SW_DWN,PRECTOTCORR,T2M_MAX,WS10M_MAX&community=RE&longitude=${lon.toFixed(4)}&latitude=${lat.toFixed(4)}&start=${start}&end=${end}&format=JSON&time-standard=UTC`;
  const cache = (globalThis as any).caches?.default as Cache | undefined;
  const key = new Request(nasa);
  const hit = await cache?.match(key).catch(() => undefined);
  if (hit) return new Response(hit.body, { status: 200, headers: { 'Content-Type': 'application/json', ...cors, 'X-Cache': 'hit' } });
  const res = await fetch(nasa);
  if (!res.ok) return json({ error: `NASA POWER ${res.status}` }, 502);
  const body = await res.text();
  const out = new Response(body, { status: 200, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'max-age=21600', ...cors } });
  await cache?.put(key, out.clone()).catch(() => undefined);
  return out;
}

async function hubRoute(req: Request, url: URL, env: Env): Promise<Response> {
  if (!env.HUB) return json({ error: 'device hub is not configured on this server' }, 500);
  const kind = url.pathname.split('/')[2];
  if (kind === 'readings' && env.DEVICE_KEY && req.headers.get('X-Device-Key') !== env.DEVICE_KEY) return json({ error: 'bad device key' }, 401);
  if ((kind === 'command' || kind === 'estop') && env.APP_TOKEN && req.headers.get('X-SolarMind-Token') !== env.APP_TOKEN) return json({ error: 'bad app token' }, 401);
  const stub = env.HUB.get(env.HUB.idFromName('hub'));
  const res = await stub.fetch(req);
  const out = new Response(res.body, res);
  for (const [k, v] of Object.entries(cors)) out.headers.set(k, v);
  return out;
}

// never let an uncaught error reach the browser without CORS headers (Safari shows that as "Load failed")
export default {
  fetch: async (req: Request, env: Env) => {
    try {
      return await handle(req, env);
    } catch (e) {
      return json({ error: `server error: ${String((e as Error)?.message ?? e).slice(0, 200)}` }, 500);
    }
  },
};
