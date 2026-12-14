/**
 * Qwen 3 backend (Cloudflare Workers AI). The app speaks one message format (content blocks with
 * text / tool_use / tool_result), so this file translates it to the OpenAI-style chat format that
 * Workers AI uses, calls Qwen with the same system prompt and tools, and translates the answer back.
 * Nothing changes in the app: the planner loop, the tools and the approval step are the same.
 */
import { SYSTEM, TOOLS } from './spec';

export const QWEN_MODEL = '@cf/qwen/qwen3.8-27b';
/** Qwen3 30B-A3B (mixture of experts): about 9× fewer Workers AI neurons per token, so the free daily allowance lasts far longer. */
export const QWEN_SMALL = '@cf/qwen/qwen3-30b-a3b-fp8';
/** Models that take reasoning_effort; the others are Qwen3 hybrid models switched to fast mode with /no_think. */
const HAS_EFFORT = (m: string) => /qwen3\.8/.test(m);

export interface AiBinding {
  run(model: string, input: Record<string, unknown>): Promise<any>;
}

type Block = { type: string; [k: string]: any };
export type InMsg = { role: 'user' | 'assistant'; content: string | Block[] };
type OaMsg = { role: 'system' | 'user' | 'assistant' | 'tool'; content: string; tool_calls?: any[]; tool_call_id?: string; name?: string };

const QWEN_RULES = `
Extra rules for this model:
- Call tools with the exact names and JSON arguments given. Never write a tool call as plain text.
- Do not show your reasoning; reply with the plan, the tool calls, then the short summary.
- Write plain text: short lines or "-" bullets. No markdown tables, no "#" headings.`;

const textOf = (c: unknown): string => {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map((b: any) => (b?.type === 'text' ? b.text : '')).join('\n');
  return '';
};

/** App messages → OpenAI-style messages (system first). */
export function toOpenAI(messages: InMsg[], noThink = false): OaMsg[] {
  const first = messages.find((m) => m.role === 'user' && typeof m.content === 'string');
  const arabic = /[\u0600-\u06FF]/.test(String(first?.content ?? ''));
  const lang = arabic ? '\n- The operator wrote in Arabic: write the plan and the answer in clear Arabic.' : '\n- The operator wrote in English: write the plan and the answer in English only, even if tool results contain Arabic.';
  const out: OaMsg[] = [{ role: 'system', content: SYSTEM + QWEN_RULES + lang + (noThink ? '\n/no_think' : '') }];
  const names = new Map<string, string>(); // tool_use id → tool name
  for (const m of messages) {
    if (typeof m.content === 'string') {
      out.push({ role: m.role, content: m.content });
      continue;
    }
    if (m.role === 'assistant') {
      const text = m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
      const calls = m.content
        .filter((b) => b.type === 'tool_use')
        .map((b) => {
          names.set(b.id, b.name);
          return { id: b.id, type: 'function', function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } };
        });
      out.push(calls.length ? { role: 'assistant', content: text, tool_calls: calls } : { role: 'assistant', content: text });
      continue;
    }
    // user: tool results become `tool` messages, any text stays a user message
    for (const b of m.content) {
      if (b.type === 'tool_result') {
        const content = textOf(b.content) || (b.is_error ? 'error' : 'ok');
        out.push({ role: 'tool', tool_call_id: b.tool_use_id, name: names.get(b.tool_use_id), content: b.is_error ? `ERROR: ${content}` : content });
      }
    }
    const text = m.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n');
    if (text.trim()) out.push({ role: 'user', content: text });
  }
  return out;
}

export const QWEN_TOOLS = TOOLS.map((t) => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));
const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

const stripThink = (s: string) => s.replace(/<think>[\s\S]*?<\/think>/g, '').replace(/^[\s\S]*?<\/think>/, '').trim();

function parseArgs(a: unknown): Record<string, unknown> {
  if (a && typeof a === 'object') return a as Record<string, unknown>;
  if (typeof a === 'string' && a.trim()) {
    try {
      const v = JSON.parse(a);
      return v && typeof v === 'object' ? v : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** Some models write the call as text: <tool_call>{"name":..,"arguments":..}</tool_call>. */
function callsInText(text: string): { name: string; arguments: unknown }[] {
  const found: { name: string; arguments: unknown }[] = [];
  for (const m of text.matchAll(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/g)) {
    try {
      const v = JSON.parse(m[1]);
      if (v?.name) found.push({ name: v.name, arguments: v.arguments ?? v.parameters ?? {} });
    } catch {}
  }
  return found;
}

/** Workers AI answer (OpenAI `choices` shape or the older `response`/`tool_calls` shape) → app message. */
export function fromOpenAI(res: any, model = QWEN_MODEL) {
  const msg = res?.choices?.[0]?.message ?? {};
  let text = stripThink(String(msg.content ?? res?.response ?? ''));
  let raw: any[] = msg.tool_calls ?? res?.tool_calls ?? [];
  if (!raw.length && /<tool_call>/.test(text)) {
    raw = callsInText(text);
    text = text.replace(/<tool_call>[\s\S]*?<\/tool_call>/g, '').trim();
  }
  const stamp = Date.now().toString(36);
  const uses = raw
    .map((c: any, i: number) => ({ id: String(c.id || `call_${stamp}_${i}`), name: c.function?.name ?? c.name, input: parseArgs(c.function?.arguments ?? c.arguments) }))
    .filter((c) => TOOL_NAMES.has(c.name))
    .map((c) => ({ type: 'tool_use' as const, ...c }));
  const content: any[] = [];
  if (text) content.push({ type: 'text', text });
  content.push(...uses);
  if (!content.length) content.push({ type: 'text', text: 'Sorry, I could not produce an answer. Please try again.' });
  const finish = res?.choices?.[0]?.finish_reason;
  return {
    id: String(res?.id ?? `msg_${stamp}`),
    type: 'message',
    role: 'assistant',
    model,
    content,
    stop_reason: uses.length ? 'tool_use' : finish === 'length' ? 'max_tokens' : 'end_turn',
    stop_sequence: null,
    usage: { input_tokens: res?.usage?.prompt_tokens ?? 0, output_tokens: res?.usage?.completion_tokens ?? 0 },
  };
}

/** Workers AI defaults this model to the slowest reasoning level (xhigh); planning steps need far less. */
export const QWEN_EFFORT = 'low';

export async function qwenStep(ai: AiBinding, messages: InMsg[], effort: string = QWEN_EFFORT, model: string = QWEN_MODEL) {
  const effortOk = HAS_EFFORT(model);
  const res = await ai.run(model, {
    messages: toOpenAI(messages, !effortOk),
    tools: QWEN_TOOLS,
    max_tokens: 2000,
    temperature: 0.2,
    ...(effortOk ? { reasoning_effort: effort } : {}),
  });
  return fromOpenAI(res, model);
}

/** Same step on an OpenAI-compatible server, e.g. Qwen 3 on the team's computer through Ollama. */
export async function ollamaStep(baseUrl: string, model: string, messages: InMsg[]) {
  const res = await fetch(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, messages: toOpenAI(messages), tools: QWEN_TOOLS, max_tokens: 2000, temperature: 0.2, reasoning_effort: 'low' }),
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
  return fromOpenAI(await res.json(), `${model} (Ollama)`);
}
