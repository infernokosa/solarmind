import assert from 'node:assert/strict';
import { handle, resetPause } from '../src/worker';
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

// 6. Worker path with a fake Workers AI binding
let lastModel = '';
let lastInput: any;
const env: any = {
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
  assert.equal(((await r.json()) as any).limit, 'qwen-daily', 'the app reads this and lets its built-in planner answer');

  // 7. paused after the limit: the next call returns the limit at once, without trying Qwen; no other model is called
  let qwenTried = false;
  env.AI.run = async () => { qwenTried = true; return { choices: [{ message: { content: 'q' } }] }; };
  r = await handle(post({ messages: history }), env);
  assert.equal(r.status, 429);
  assert.equal(qwenTried, false);
  const h2: any = await (await handle(new Request('https://x/health'), env)).json();
  assert.equal(h2.qwenPaused, true);
  resetPause();

  // 8. the open link (no key) also uses Qwen, within the small public allowance
  let quotaAsked = 0;
  env.PUBLIC_DAILY_STEPS = '5';
  env.HUB = { idFromName: () => 'id', get: () => ({ fetch: async () => { quotaAsked++; return new Response(JSON.stringify({ ok: quotaAsked <= 1 })); } }) };
  const open = () => new Request('https://x/v1/plan-step', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ messages: history }) });
  r = await handle(open(), env);
  assert.equal(r.status, 200);
  assert.equal(qwenTried, true);
  r = await handle(open(), env);
  assert.equal(r.status, 429);
  assert.equal(((await r.json()) as any).limit, 'public');

  // 8b. a short rate limit is NOT the daily allowance: 503 (the app retries), Qwen is not paused
  env.AI.run = async () => { throw new Error('3040: Capacity temporarily exceeded, please try again'); };
  r = await handle(post({ messages: history }), env);
  assert.equal(r.status, 503);
  assert.match(((await r.json()) as any).detail, /Capacity/);
  assert.equal(((await (await handle(new Request('https://x/health'), env)).json()) as any).qwenPaused, false);

  // 8c. the cheaper Qwen3 30B-A3B: no reasoning_effort, fast mode (/no_think), model name reported
  resetPause();
  let smallModel = '', smallInput: any;
  env.AI.run = async (m: string, input: any) => { smallModel = m; smallInput = input; return { choices: [{ message: { content: '<think></think>تمام' }, finish_reason: 'stop' }] }; };
  env.QWEN_MODEL = '@cf/qwen/qwen3-30b-a3b-fp8';
  r = await handle(post({ messages: history }), env);
  assert.equal(r.status, 200);
  assert.equal(smallModel, '@cf/qwen/qwen3-30b-a3b-fp8');
  assert.equal(smallInput.reasoning_effort, undefined);
  assert.ok(smallInput.messages[0].content.endsWith('/no_think'));
  const sb: any = await r.json();
  assert.equal(sb.model, '@cf/qwen/qwen3-30b-a3b-fp8');
  assert.equal(sb.content[0].text, 'تمام');
  assert.equal(((await (await handle(new Request('https://x/health'), env)).json()) as any).model, '@cf/qwen/qwen3-30b-a3b-fp8');
  delete env.QWEN_MODEL;

  // 9. local Qwen 3 through Ollama (OpenAI-compatible): same prompt and tools, no Workers AI
  let seenUrl = '', seenBody: any;
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = async (u: any, init: any) => { seenUrl = String(u); seenBody = JSON.parse(init.body); return new Response(JSON.stringify({ choices: [{ message: { content: '<think>x</think>جاهز' }, finish_reason: 'stop' }] })); };
  const local: any = { LLM_URL: 'http://localhost:11434/v1', LLM_MODEL: 'qwen3:8b' };
  const hl: any = await (await handle(new Request('https://x/health'), local)).json();
  assert.equal(hl.model, 'qwen3:8b (Ollama)');
  r = await handle(post({ messages: history }), local);
  (globalThis as any).fetch = realFetch;
  assert.equal(r.status, 200);
  assert.equal(seenUrl, 'http://localhost:11434/v1/chat/completions');
  assert.equal(seenBody.model, 'qwen3:8b');
  assert.equal(seenBody.tools.length, 11);
  assert.ok(seenBody.messages[0].content.startsWith('You are SolarMind'));
  const lb: any = await r.json();
  assert.equal(lb.content[0].text, 'جاهز');
  assert.equal(lb.model, 'qwen3:8b (Ollama)');
  console.log('qwen tests passed');
})();
