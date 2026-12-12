import { CASES, type LabelledCase } from './cases';
import { evaluateCase, isCorrect, scheduleBaseline, thresholdBaseline, type Decision } from './case';

export interface EvalRow {
  c: LabelledCase;
  agent: Decision;
  agentNoWeather: Decision;
  schedule: Decision;
  threshold: Decision;
  agentReason: string;
}
export interface EvalReport {
  rows: EvalRow[];
  score: { agent: number; agentNoWeather: number; schedule: number; threshold: number };
  unsafe: { agent: number; agentNoWeather: number; schedule: number; threshold: number };
  safetyCases: number;
  noisy: { trials: number; correct: number; noisePct: number; flipped: string[] };
  total: number;
  ranAt: number;
}

const moves = (d: Decision) => d === 'clean' || d === 'tilt';

export function runEval(): EvalReport {
  const rows: EvalRow[] = CASES.map((c) => {
    const r = evaluateCase(c.input);
    return {
      c, agent: r.decision, agentReason: r.summary,
      agentNoWeather: evaluateCase(c.input, { useWeather: false }).decision,
      schedule: scheduleBaseline(c.input),
      threshold: thresholdBaseline(c.input),
    };
  });
  const keys = ['agent', 'agentNoWeather', 'schedule', 'threshold'] as const;
  const score = Object.fromEntries(keys.map((k) => [k, rows.filter((r) => isCorrect(r.c.expected, r[k])).length])) as EvalReport['score'];
  const safety = rows.filter((r) => r.c.expected === 'safe_stop');
  const unsafe = Object.fromEntries(keys.map((k) => [k, safety.filter((r) => moves(r[k])).length])) as EvalReport['unsafe'];
  // Robustness: every case 3 more times with ±2 % random error on the power and light sensors.
  const noisePct = 2, flipped = new Set<string>();
  let correct = 0, trials = 0;
  for (const c of CASES)
    for (let k = 0; k < 3; k++) {
      trials++;
      if (isCorrect(c.expected, evaluateCase(c.input, { noise: noisePct / 100 }).decision)) correct++;
      else flipped.add(c.id);
    }
  return { rows, score, unsafe, safetyCases: safety.length, total: rows.length, ranAt: Date.now(), noisy: { trials, correct, noisePct, flipped: [...flipped] } };
}
