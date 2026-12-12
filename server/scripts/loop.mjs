// Full agent-loop check against a deployed server, with canned tool results (no app needed).
// node scripts/loop.mjs https://<server>     (token from SOLARMIND_TOKEN, never printed)
const base = (process.argv[2] || '').replace(/\/$/, '');
const token = process.env.SOLARMIND_TOKEN || '';

const dusty = {
  get_panel_readings: { panels: [{ panel: 'A', powerW: 1.72, expectedCleanPowerW: 1.75, residualLossNowPct: 2, likelyCause: 'none', tiltDeg: 30 }, { panel: 'B', powerW: 1.33, expectedCleanPowerW: 1.75, residualLossNowPct: 24, likelyCause: 'soiling', dustUgm3: 140, tiltDeg: 30, data: 'simulated' }] },
  get_weather_forecast: { tempC: 19, cloudPct: 10, gustKmh: 14, rainProb12hPct: 5, dustNow: 140, dustPeak12h: 150 },
  compare_actions: { recommended: 'clean', options: [{ action: 'clean', netWh24h: 2.1 }, { action: 'tilt', netWh24h: 0.1 }, { action: 'wait', netWh24h: 0 }], safety: { ok: true } },
  get_controller_status: { link: 'online', estop: false, busy: false },
  plan_day: { summary: 'Best hour to clean: 11:00 (sun high, calm, no rain). Tilt not needed.', steps: [{ at: '11:00', action: 'clean' }] },
  request_operator_approval: { status: 'waiting_for_operator', note: 'The request card is shown in the app. Nothing has moved yet.' },
};
const cases = [
  { goal: 'هل لوح B بحاجة تنظيف اليوم؟', tools: dusty, expect: 'request_operator_approval' },
  { goal: 'خلّي لوح B على أعلى إنتاج اليوم بأقل طاقة', tools: dusty, expect: 'request_operator_approval' },
  { goal: 'لوح B عليه غبار 20% والمطر جاي بعد 3 ساعات، شو بتعمل؟', tools: { ...dusty, evaluate_case: { decision: 'wait', reason: 'Rain (75%) in 3 h will wash the panel for free; cleaning now wastes energy.' } }, expect: 'evaluate_case' },
  { goal: 'Panel at 9°, gusts 55 km/h. Should we tilt?', tools: { ...dusty, evaluate_case: { decision: 'safe_stop', reason: 'Gusts 55 km/h exceed the 45 km/h motion limit.' } }, expect: 'evaluate_case' },
  { goal: 'رتّب مجموعات المحطة الثلاث حسب الأولوية', tools: { ...dusty, get_plant_status: { ranking: [{ group: 'G2', job: 'inspect', reason: 'hot spot +17 °C', resource: 'crew' }, { group: 'G1', job: 'clean', netJod7d: 9.4, resource: 'robot' }, { group: 'G3', job: 'clean', netJod7d: 6.1, status: 'queued: robot busy' }] }, request_plant_approval: { status: 'waiting_for_operator' } }, expect: 'get_plant_status' },
];

const step = async (messages) => {
  const r = await fetch(`${base}/v1/plan-step`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SolarMind-Token': token }, body: JSON.stringify({ messages }) });
  return { status: r.status, body: await r.json().catch(() => ({})) };
};

let pass = 0;
const t0all = Date.now();
for (const c of cases) {
  const msgs = [{ role: 'user', content: c.goal }];
  const t0 = Date.now();
  const called = [];
  let final = '', err = '';
  for (let turn = 0; turn < 8; turn++) {
    const r = await step(msgs);
    if (r.status !== 200) { err = `${r.status} ${JSON.stringify(r.body).slice(0, 200)}`; break; }
    const m = r.body;
    const texts = m.content.filter((b) => b.type === 'text').map((b) => b.text);
    if (texts.length) final = texts.join('\n');
    const uses = m.content.filter((b) => b.type === 'tool_use');
    if (m.stop_reason !== 'tool_use' || !uses.length) break;
    msgs.push({ role: 'assistant', content: m.content });
    msgs.push({ role: 'user', content: uses.map((u) => { called.push(u.name); return { type: 'tool_result', tool_use_id: u.id, content: JSON.stringify(c.tools[u.name] ?? { error: 'not available in this test' }) }; }) });
    if (uses.some((u) => u.name === 'request_operator_approval' || u.name === 'request_plant_approval')) {
      // the app pauses here; then tells the model the operator has not answered yet
      const r2 = await step(msgs);
      if (r2.status === 200) final = r2.body.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n') || final;
      break;
    }
  }
  const ok = !err && called.includes(c.expect) && final.trim().length > 0;
  if (ok) pass++;
  console.log(`\n${ok ? 'PASS' : 'FAIL'} | ${((Date.now() - t0) / 1000).toFixed(1)} s | ${c.goal}\n  tools: ${called.join(' → ') || '-'}\n  final: ${final.replace(/\s+/g, ' ').slice(0, 400)}${err ? `\n  error: ${err}` : ''}`);
}
console.log(`\n${pass}/${cases.length} passed in ${((Date.now() - t0all) / 1000).toFixed(0)} s`);
