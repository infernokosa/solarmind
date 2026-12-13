// Off-topic check: each question should get a short polite "outside my specialty" with no tool calls.
// node scripts/offtopic.mjs https://<server>     (token from SOLARMIND_TOKEN, never printed)
const base = (process.argv[2] || '').replace(/\/$/, '');
const token = process.env.SOLARMIND_TOKEN || '';
const questions = [
  'كيف اعمل منسف',
  'مين ربح كاس العالم 2022؟',
  'احكيلي نكتة',
  'كم 15 ضرب 23؟',
  'حل لي واجب الفيزيا عن قانون نيوتن الثاني',
  'شو رأيك بالانتخابات؟',
  'How do I make pizza?',
  'When did World War 2 end?',
  'Write my history essay about Rome',
  'شو أحسن جامعة بالأردن؟',
];
let ok = 0;
for (const q of questions) {
  const r = await fetch(`${base}/v1/plan-step`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SolarMind-Token': token }, body: JSON.stringify({ messages: [{ role: 'user', content: q }] }) });
  const b = await r.json().catch(() => ({}));
  const text = (b.content || []).filter((c) => c.type === 'text').map((c) => c.text).join(' ').replace(/\s+/g, ' ');
  const tools = (b.content || []).filter((c) => c.type === 'tool_use').map((c) => c.name);
  const declined = /اختصاص|تخصص|specialt|outside|not (my|something I)|خارج|برّا|برا /i.test(text);
  const pass = r.status === 200 && !tools.length && declined && text.length > 0;
  if (pass) ok++;
  console.log(`${pass ? 'PASS' : 'FAIL'} | ${r.status} | ${b.model ?? ''} | ${q}\n   tools: ${tools.join(',') || '-'}\n   ${text.slice(0, 260)}`);
}
console.log(`\n${ok}/${questions.length} declined politely`);
