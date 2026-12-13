// Judge-question bank against a deployed server (first model step of each question).
// node scripts/questions.mjs https://<server>     (token from SOLARMIND_TOKEN, never printed)
import fs from 'node:fs';
const base = (process.argv[2] || '').replace(/\/$/, '');
const token = process.env.SOLARMIND_TOKEN || '';
const bank = JSON.parse(fs.readFileSync(new URL('../../scripts/questions.json', import.meta.url), 'utf8'));
const DECLINE = /اختصاص|تخصص|specialt|outside|can't help with|cannot help with|خارج|برّا|برا /i;
let pass = 0;
const fails = [];
for (const item of bank) {
  const t0 = Date.now();
  const r = await fetch(`${base}/v1/plan-step`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SolarMind-Token': token }, body: JSON.stringify({ messages: [{ role: 'user', content: item.q }] }) });
  const b = await r.json().catch(() => ({}));
  const text = (b.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(' ').replace(/\s+/g, ' ').trim();
  const tools = (b.content || []).filter((c) => c.type === 'tool_use').map((c) => c.name);
  let ok = r.status === 200;
  if (item.cat === 'offtopic') ok &&= !tools.length && DECLINE.test(text);
  // an about answer fails only if it opens with a decline (the word can appear later, e.g. "outside" in a list of limits)
  else if (item.cat === 'about') ok &&= (text.length > 20 || tools.length > 0) && !DECLINE.test(text.slice(0, 90));
  else ok &&= tools.some((t) => item.tools.includes(t));
  if (ok) pass++; else fails.push(item.q);
  console.log(`${ok ? 'PASS' : 'FAIL'} | ${item.cat} | ${((Date.now() - t0) / 1000).toFixed(1)}s | ${b.model ?? r.status} | ${item.q}\n   tools: ${tools.join(', ') || '-'}\n   ${text.slice(0, 220)}`);
}
console.log(`\n${pass}/${bank.length} passed${fails.length ? `\nFAILED: ${fails.join(' | ')}` : ''}`);
