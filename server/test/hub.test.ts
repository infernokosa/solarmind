import assert from 'node:assert/strict';
import { handle } from '../src/worker';
import { HubObject } from '../src/hub';

// Fake Durable Object namespace backed by one in-memory HubObject.
const mem = new Map<string, any>();
const obj = new HubObject({ storage: { get: async (k) => mem.get(k), put: async (k, v) => void mem.set(k, structuredClone(v)) } });
const HUB = { idFromName: () => 'hub', get: () => ({ fetch: (r: Request) => obj.fetch(r) }) };
const env: any = { ANTHROPIC_API_KEY: 'x', APP_TOKEN: 'app', DEVICE_KEY: 'dev', HUB };
const req = (path: string, body?: unknown, h: Record<string, string> = {}) =>
  new Request('https://x' + path, body === undefined ? { headers: h } : { method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: JSON.stringify(body) });
const reading = { device: 'wokwi-esp32', panels: { A: { voltage: 5.9, current: 0.6, irradiance: 800, moduleTemp: 35, ambientTemp: 30, dust: 80, tilt: 28 }, B: { voltage: 5.5, current: 0.5, irradiance: 800, moduleTemp: 36, dust: 80, tilt: 18 } }, status: { state: 'idle', progress: 0, estop: false } };

(async () => {
  let r = await handle(req('/api/readings/wokwi', reading), env);
  assert.equal(r.status, 401, 'device key required');
  r = await handle(req('/api/readings/wokwi', reading, { 'X-Device-Key': 'dev' }), env);
  assert.equal(r.status, 200);
  let j: any = await r.json();
  assert.equal(j.cmd, null);
  assert.equal(r.headers.get('Access-Control-Allow-Origin'), '*');

  r = await handle(req('/api/live/wokwi'), env);
  j = await r.json();
  assert.equal(j.online, true);
  assert.equal(j.latest.panels.B.voltage, 5.5);
  assert.equal(j.latest.panels.B.ambientTemp, 36, 'ambient falls back to module temp');
  r = await handle(req('/api/live/real'), env);
  j = await r.json();
  assert.equal(j.online, false, 'sources are kept apart');
  r = await handle(req('/api/live/hack'), env);
  assert.equal(r.status, 400);

  const now = Date.now();
  const cmd = { id: 'p1', panel: 'B', action: 'clean', approvedAt: now, expiresAt: now + 60_000 };
  r = await handle(req('/api/command/wokwi', cmd), env);
  assert.equal(r.status, 401, 'app token required for commands');
  r = await handle(req('/api/command/wokwi', { ...cmd, expiresAt: now - 1 }, { 'X-SolarMind-Token': 'app' }), env);
  assert.equal(r.status, 409, 'expired approval refused');
  r = await handle(req('/api/command/wokwi', cmd, { 'X-SolarMind-Token': 'app' }), env);
  assert.equal(r.status, 200);
  r = await handle(req('/api/readings/wokwi', reading, { 'X-Device-Key': 'dev' }), env);
  j = await r.json();
  assert.equal(j.cmd.action, 'clean', 'command delivered with the next reading');
  r = await handle(req('/api/readings/wokwi', reading, { 'X-Device-Key': 'dev' }), env);
  j = await r.json();
  assert.equal(j.cmd, null, 'delivered only once');

  r = await handle(req('/api/command/wokwi', { action: 'stop' }, { 'X-SolarMind-Token': 'app' }), env);
  r = await handle(req('/api/command/wokwi', cmd, { 'X-SolarMind-Token': 'app' }), env);
  assert.equal(r.status, 409, 'no commands during e-stop');
  r = await handle(req('/api/readings/wokwi', reading, { 'X-Device-Key': 'dev' }), env);
  j = await r.json();
  assert.equal(j.estop, true);
  await handle(req('/api/estop/wokwi', { on: false }, { 'X-SolarMind-Token': 'app' }), env);
  r = await handle(req('/api/devices'), env);
  j = await r.json();
  assert.equal(j.wokwi.estop, false);
  assert.ok(mem.get('state'), 'state persisted');

  r = await handle(req('/api/history/wokwi?limit=2'), env);
  j = await r.json();
  assert.equal(j.samples.length, 2);
  console.log('hub tests passed');
})();
