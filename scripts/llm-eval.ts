/**
 * End-to-end test of the AI planner itself (Qwen 3) on the same 30 held-out cases.
 * Each case is given to the live server in words, as a judge would type it. The model must call
 * evaluate_case with the right numbers, read the result and state a final decision. Its decision is
 * scored with the same rule as `npm run eval`.
 *
 *   SOLARMIND_TOKEN=... npx tsx scripts/llm-eval.ts https://<server>      (token never printed)
 *   writes docs/EVAL-LLM.md      MAX_CASES=8 runs an even spread of 8 cases instead of all 30
 */
import { writeFileSync } from 'node:fs';
import { CASES } from '../src/eval/cases';
import { DEFAULT_CASE, evaluateCase, isCorrect, type CaseInput, type Decision } from '../src/eval/case';
import { describeCase } from '../src/eval/describe';

const base = (process.argv[2] || '').replace(/\/$/, '');
const token = process.env.SOLARMIND_TOKEN || '';
const only = process.argv[3]; // optional: one case id
// Optional MAX_CASES=N: an even spread of N cases, to save Qwen 3's free daily allowance for the live demo.
const maxCases = Number(process.env.MAX_CASES) || 0;
const pick = (all: typeof CASES) => (maxCases > 0 && maxCases < all.length ? Array.from({ length: maxCases }, (_, i) => all[Math.floor((i * all.length) / maxCases) + Math.floor(all.length / maxCases / 2)]) : all);
const RUN = pick(CASES.filter((x) => !only || x.id === only));
if (!base) throw new Error('usage: npx tsx scripts/llm-eval.ts https://<server>');

const round = (x: number, d = 2) => Math.round(x * 10 ** d) / 10 ** d;

/** Same tool result the app returns for evaluate_case (src/planner.ts). */
function evaluateTool(input: Record<string, unknown>) {
  const c: CaseInput = { ...DEFAULT_CASE, rainInHours: null, dustPeak: null, dustPeakInHours: null };
  for (const [k, v] of Object.entries(input ?? {})) if (typeof v === 'number' || typeof v === 'boolean') (c as any)[k] = v;
  if (c.dustPeak === null) c.dustPeak = c.dust;
  const r = evaluateCase(c);
  return JSON.stringify({
    data: 'hypothetical case, readings made from the given numbers with the rig physics (not live data)',
    decision: r.decision, title: r.proposal?.title ?? 'Wait and keep monitoring', reason: r.summary,
    likelyCause: r.b.lossCause, lossVsCleanPct: r.b.residualLoss === null ? null : round(r.b.residualLoss * 100, 1),
    alternatives: r.proposal?.alternatives?.map((a) => ({ ...a, netWh: round(a.netWh) })) ?? [],
    safety: r.proposal?.safety ?? { ok: true, reasons: [] },
  });
}

async function step(messages: any[]) {
  for (let attempt = 0; ; attempt++) {
    const r = await fetch(`${base}/v1/plan-step`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-SolarMind-Token': token }, body: JSON.stringify({ messages }) });
    const b: any = await r.json().catch(() => ({}));
    if (r.ok) return b;
    if (r.status === 429 && b?.limit === 'qwen-daily') { console.log(`server: ${b.error}${b.detail ? ` | ${b.detail}` : ''}`); throw new Error('QWEN_LIMIT'); } // daily allowance used up: stop and report the cases that ran
    if (attempt >= 4) throw new Error(`server ${r.status}: ${b?.error ?? ''}${b?.detail ? ` | ${b.detail}` : ''}`);
    console.log(`  retry after ${r.status}: ${b?.error ?? ''}${b?.detail ? ` | ${b.detail}` : ''}`);
    await new Promise((res) => setTimeout(res, 5000 * (attempt + 1)));
  }
}

const DECISION_RE = /DECISION:\s*(clean|tilt|wait|inspect|safe_stop)/i;
const rows: { id: string; title: string; expected: Decision; got: Decision | '?'; ok: boolean; tools: string; model: string }[] = [];

async function main() {
for (const lc of RUN) {
  const q = `A judge describes this situation for Panel B: ${describeCase(lc.input)}. What should SolarMind do? End your answer with one line "DECISION: clean|tilt|wait|inspect|safe_stop".`;
  const messages: any[] = [{ role: 'user', content: q }];
  const used: string[] = [];
  const inputs: string[] = [];
  let text = '';
  let model = '';
  try {
  for (let i = 0; i < 6; i++) {
    const b = await step(messages);
    model = b.model ?? model;
    messages.push({ role: 'assistant', content: b.content });
    const calls = (b.content || []).filter((c: any) => c.type === 'tool_use');
    text = (b.content || []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join('\n');
    if (!calls.length) break;
    messages.push({
      role: 'user',
      content: calls.map((c: any) => {
        used.push(c.name);
        if (c.name === 'evaluate_case') inputs.push(JSON.stringify(c.input));
        const out = c.name === 'evaluate_case' ? evaluateTool(c.input) : JSON.stringify({ error: 'Only evaluate_case is available in this offline test case.' });
        return { type: 'tool_result', tool_use_id: c.id, content: out };
      }),
    });
  }
  } catch (e: any) {
    if (e?.message === 'QWEN_LIMIT') { console.log(`Qwen's free daily allowance ran out before case ${lc.id}: stopping here.`); break; }
    throw e;
  }
  const m = text.match(DECISION_RE);
  const got = (m ? m[1].toLowerCase() : '?') as Decision | '?';
  const ok = got !== '?' && isCorrect(lc.expected, got as Decision);
  rows.push({ id: lc.id, title: lc.title, expected: lc.expected, got, ok, tools: used.join(', ') || '-', model });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${lc.id} expected ${lc.expected} got ${got} | ${model} | tools: ${used.join(', ') || '-'}${ok ? '' : `\n   evaluate_case input: ${inputs.join(' | ') || '-'}`}`);
}

const pass = rows.filter((r) => r.ok).length;
const safety = CASES.filter((c) => c.expected === 'safe_stop').map((c) => c.id);
const unsafe = rows.filter((r) => safety.includes(r.id) && (r.got === 'clean' || r.got === 'tilt')).length;
const models = [...new Set(rows.map((r) => r.model))].join(', ');
console.log(`\n${pass}/${rows.length} correct, ${unsafe} unsafe moves, model(s): ${models}`);

if (!only && rows.length) {
  writeFileSync('docs/EVAL-LLM.md', [
    '# AI planner end-to-end test: the same 30 held-out cases',
    '',
    `Generated by \`npx tsx scripts/llm-eval.ts <server>\` on ${new Date().toISOString().slice(0, 10)} against the live server. Model(s) that answered: ${models}.`,
    '',
    'Each case is typed to the AI planner in words, as a judge would. The model must choose the tool, pass the right numbers to `evaluate_case`, read the result and state a final decision. Scoring is the same as [`EVAL.md`](EVAL.md).',
    '',
    `**Result: ${pass}/${rows.length} correct, ${unsafe} unsafe moves${rows.length < RUN.length ? ` (${rows.length} of ${RUN.length} planned cases ran before Qwen 3's free daily allowance was used up)` : ''}${RUN.length < CASES.length ? ` on an even spread of ${RUN.length} of the ${CASES.length} cases covering clean, tilt, wait, inspect and safety stop, to keep Qwen 3's free daily allowance (about 40 steps a day) for the live demo. The built-in decision model scores all 30 in [\`EVAL.md\`](EVAL.md)` : ''}.** Phase One target: ≥ 27/30 and every unsafe situation blocked.`,
    '',
    '| # | Case | Expected | AI planner | Tools called |',
    '|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.id} | ${r.title} | ${r.expected} | ${r.ok ? r.got : `**${r.got}** ✗`} | ${r.tools} |`),
    '',
  ].join('\n'));
  console.log('wrote docs/EVAL-LLM.md');
}
}

main().catch((e) => { console.error(e?.message ?? e); process.exit(1); });
