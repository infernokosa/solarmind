import assert from 'node:assert/strict';
import { handle } from '../src/worker';
import { toOpenAI, fromOpenAI, QWEN_MODEL, QWEN_TOOLS } from '../src/qwen';

// 1. App history → OpenAI messages
const history: any[] = [
  { role: 'user', content: 'هل لوح B بحاجة تنظيف؟' },
  { role: 'assistant', content: [{ type: 'text', text: '1. أقرأ الحساسات' }, { type: 'tool_use', id: 'tu_1', name: 'get_panel_readings', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_1', content: '{"lossB":12}' }] },
];
const oa = toOpenAI(history);
assert.equal(oa[0].role, 'system');
assert.ok(oa[0].content.startsWith('You are SolarMind'));
assert.ok(oa[0].content.includes('wrote in Arabic'));
assert.ok(toOpenAI([{ role: 'user', content: 'Should we tilt?' }])[0].content.includes('English only'));
assert.equal(oa[2].role, 'assistant');
assert.equal(oa[2].tool_calls![0].function.name, 'get_panel_readings');
assert.equal(oa[3].role, 'tool');
assert.equal(oa[3].tool_call_id, 'tu_1');
assert.equal(oa[3].content, '{"lossB":12}');
assert.equal(QWEN_TOOLS.length, 11);

// 2. OpenAI-shaped answer with a tool call (arguments as a string), plus thinking to strip
let m = fromOpenAI({ choices: [{ message: { content: '<think>hmm</think>1. Check weather', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'get_weather_forecast', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] });
assert.equal(m.stop_reason, 'tool_use');
assert.deepEqual(m.content[0], { type: 'text', text: '1. Check weather' });
assert.equal(m.content[1].name, 'get_weather_forecast');

// 3. Older shape: response + tool_calls with object arguments; unknown tools dropped
m = fromOpenAI({ response: '', tool_calls: [{ name: 'evaluate_case', arguments: { irradiance: 800 } }, { name: 'rm_rf', arguments: {} }] });
assert.equal(m.content.length, 1);
assert.equal(m.content[0].input.irradiance, 800);

// 4. Tool call written as text
m = fromOpenAI({ choices: [{ message: { content: 'ok <tool_call>{"name":"plan_day","arguments":{}}</tool_call>' } }] });
assert.equal(m.stop_reason, 'tool_use');
assert.equal(m.content[1].name, 'plan_day');

// 5. Plain final answer
m = fromOpenAI({ choices: [{ message: { content: 'أنا SolarMind' }, finish_reason: 'stop' }] });
assert.equal(m.stop_reason, 'end_turn');

// 6. Worker path with LLM=qwen and a fake AI binding
let lastModel = '';
let lastInput: any;
const env: any = {
  LLM: 'qwen',
  APP_TOKEN: 'secret',
  AI: { run: async (model: string, input: any) => { lastModel = model; lastInput = input; return { choices: [{ message: { content: 'تمام' }, finish_reason: 'stop' }] }; } },
};
const post = (body: unknown) => new Request('https://x/v1/plan-step', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SolarMind-Token': 'secret' }, body: JSON.stringify(body) });

(async () => {
  let r = await handle(new Request('https://x/health'), env);
  const h: any = await r.json();
  assert.equal(h.model, QWEN_MODEL);
  assert.equal(h.keyConfigured, true);
  r = await handle(post({ messages: history }), env);
  assert.equal(r.status, 200);
  const body: any = await r.json();
  assert.equal(body.content[0].text, 'تمام');
  assert.equal(lastModel, QWEN_MODEL);
  assert.equal(lastInput.tools.length, 11);
  assert.equal(lastInput.reasoning_effort, 'low');
  env.AI.run = async () => { throw new Error('4006: you have used up your daily free allocation of 10,000 neurons'); };
  r = await handle(post({ messages: history }), env);
  assert.equal(r.status, 429);

  // 7. Claude backup through the service binding when Qwen hits its daily limit
  let backupCalls = 0;
  let backupToken = '';
  env.CLAUDE = { fetch: async (req: Request) => { backupCalls++; backupToken = req.headers.get('X-SolarMind-Token') ?? ''; return new Response(JSON.stringify({ model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'backup' }], stop_reason: 'end_turn' }), { headers: { 'Content-Type': 'application/json' } }); } };
  r = await handle(post({ messages: history }), env);
  assert.equal(r.status, 200);
  assert.equal(((await r.json()) as any).model, 'claude-haiku-5-5');
  assert.equal(r.headers.get('X-SolarMind-Backup'), 'qwen-daily-limit');
  assert.equal(backupToken, 'secret');
  // paused: the next call goes straight to the backup without trying Qwen
  let qwenTried = false;
  env.AI.run = async () => { qwenTried = true; return { choices: [{ message: { content: 'q' } }] }; };
  r = await handle(post({ messages: history }), env);
  assert.equal(qwenTried, false);
  assert.equal(backupCalls, 2);
  const h2: any = await (await handle(new Request('https://x/health'), env)).json();
  assert.equal(h2.qwenPaused, true);
  assert.equal(h2.backup, 'claude-haiku-5-5');
  // 8. the access key can ask for a Qwen-only answer (no backup): a paused Qwen is tried and its limit is returned
  env.AI.run = async () => { throw new Error('4006: daily free allocation used'); };
  const noBackup = new Request('https://x/v1/plan-step', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SolarMind-Token': 'secret', 'X-SolarMind-No-Backup': '1' }, body: JSON.stringify({ messages: history }) });
  r = await handle(noBackup, env);
  assert.equal(r.status, 429);
  assert.equal(backupCalls, 2);
  // 9. the open link (no key) goes to the backup, keeping Qwen's allowance for the judge link
  let quotaAsked = 0;
  env.PUBLIC_DAILY_STEPS = '5';
  env.HUB = { idFromName: () => 'id', get: () => ({ fetch: async () => { quotaAsked++; return new Response(JSON.stringify({ ok: true })); } }) };
  qwenTried = false;
  env.AI.run = async () => { qwenTried = true; return { choices: [{ message: { content: 'q' } }] }; };
  r = await handle(new Request('https://x/v1/plan-step', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: history }) }), env);
  assert.equal(r.status, 200);
  assert.equal(qwenTried, false);
  assert.equal(quotaAsked, 1);
  assert.equal(((await r.json()) as any).backup, 'public-link');
  console.log('qwen tests passed');
})();
