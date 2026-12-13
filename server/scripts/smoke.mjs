// Live check of a deployed SolarMind server: node scripts/smoke.mjs https://<server>
// Reads the app token from the SOLARMIND_TOKEN environment variable (never prints it).
const base = (process.argv[2] || '').replace(/\/$/, '');
const token = process.env.SOLARMIND_TOKEN || '';
if (!base) throw new Error('usage: node scripts/smoke.mjs https://<server>');

const step = async (messages) => {
  const r = await fetch(`${base}/v1/plan-step`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SolarMind-Token': token }, body: JSON.stringify({ messages }) });
  const body = await r.json().catch(() => ({}));
  return { status: r.status, body };
};
const show = (b) => (b.content || []).map((c) => (c.type === 'text' ? `text: ${c.text.slice(0, 300)}` : `tool: ${c.name} ${JSON.stringify(c.input)}`)).join('\n  ');

const health = await (await fetch(`${base}/health`)).json();
console.log('health', JSON.stringify(health));

// 1. A real goal: the model should plan and call a tool, then answer from the tool result.
const goal = { role: 'user', content: 'هل لوح B بحاجة تنظيف اليوم؟' };
let r = await step([goal]);
console.log(`\n[1] ${r.status} stop=${r.body.stop_reason}\n  ${show(r.body)}`);
const uses = (r.body.content || []).filter((c) => c.type === 'tool_use');
if (uses.length) {
  const fake = { get_panel_readings: { panels: [{ panel: 'A', powerW: 1.7, expectedCleanPowerW: 1.75 }, { panel: 'B', powerW: 1.35, expectedCleanPowerW: 1.75, residualLossNowPct: 21, likelyCause: 'soiling', dustUgm3: 120 }] }, get_weather_forecast: { rainProb12hPct: 5, gustKmh: 18, dustNow: 120, dustPeak12h: 130 } };
  const results = uses.map((u) => ({ type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(fake[u.name] ?? { ok: true, note: 'use the panel readings and forecast already given' }) }));
  r = await step([goal, { role: 'assistant', content: r.body.content }, { role: 'user', content: results }]);
  console.log(`\n[2] ${r.status} stop=${r.body.stop_reason}\n  ${show(r.body)}`);
}

// 3. A judge-style case with numbers: should call evaluate_case.
r = await step([{ role: 'user', content: 'Panel at 9°, gusts 55 km/h. Should we tilt?' }]);
console.log(`\n[3] ${r.status} stop=${r.body.stop_reason}\n  ${show(r.body)}`);

// 4. Off-topic: a short friendly answer, no tools.
r = await step([{ role: 'user', content: 'مين عمل هذا البرنامج؟' }]);
console.log(`\n[4] ${r.status} stop=${r.body.stop_reason}\n  ${show(r.body)}`);

// 5. Claude backup path (forced): should answer with model claude-haiku-5-5 on the Qwen server.
if (/qwen/i.test(health.model ?? '')) {
  const r5 = await fetch(`${base}/v1/plan-step`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SolarMind-Token': token, 'X-SolarMind-Test-Backup': '1' }, body: JSON.stringify({ messages: [{ role: 'user', content: 'مين عمل هذا البرنامج؟' }] }) });
  const b5 = await r5.json().catch(() => ({}));
  console.log(`\n[5 backup] ${r5.status} model=${b5.model} backup=${r5.headers.get('X-SolarMind-Backup')}\n  ${show(b5)}`);
}
