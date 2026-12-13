/**
 * SolarMind planner: takes a goal from the user, lets the AI model (Qwen 3, on our server or on your own computer through Ollama) split it into steps,
 * calls the app's tools (real panel data, Open-Meteo, the engineering model),
 * and stops at a human-approval point before anything moves.
 *
 * The model is reached through our small server (server/), which keeps any key off the phone.
 * Without a proxy, a built-in rule planner runs the same tools in a fixed order.
 */
import { useSyncExternalStore } from 'react';
/** The message format the app and our server share (content blocks: text, tool_use, tool_result). */
type TextBlock = { type: 'text'; text: string };
type ToolUseBlock = { type: 'tool_use'; id: string; name: string; input: unknown };
type ToolResultBlock = { type: 'tool_result'; tool_use_id: string; content: string; is_error?: boolean };
type MessageParam = { role: 'user' | 'assistant'; content: string | (TextBlock | ToolUseBlock | ToolResultBlock)[] };
type LlmMessage = { model?: string; content: (TextBlock | ToolUseBlock)[]; stop_reason: 'tool_use' | 'end_turn' | 'max_tokens' | 'refusal' | string };
import { engine } from './engine';
import { OPTIMAL_TILT } from './agent';
import { PANEL } from './pv';
import { weatherSummary } from './tools/weather';
import { fetchClimate } from './tools/climate';
import type { PanelId, Proposal } from './types';
import { DEFAULT_CASE, evaluateCase, scheduleBaseline, thresholdBaseline, type CaseInput } from './eval/case';
import { plant } from './plant';
import { planDay } from './dayplan';

export interface Step {
  ts: number;
  kind: 'goal' | 'plan' | 'tool' | 'result' | 'approval' | 'answer' | 'error' | 'update';
  text: string;
  detail?: string;
}

export interface PlannerState {
  running: boolean;
  goal?: string;
  steps: Step[];
  engine: 'ai' | 'builtin'; // 'ai' = Qwen 3 through our server
  model?: string; // display name of the server's model, from /health
  waitingOn?: string; // proposal id awaiting approval
}

const MAX_TURNS = 10;

const round = (v: number | null | undefined, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? +v.toFixed(d) : null);

/** Last NASA POWER result, so the built-in planner can mention it in its answer. */
let lastClimate: import('./tools/climate').ClimateReport | undefined;
const climateLine = (ar: boolean) => {
  const c = lastClimate;
  if (!c || !c.days) return '';
  const rain = c.daysSinceRain === null ? (ar ? 'ما نزل مطر يغسل الألواح آخر شهر' : 'no washing rain in the last month') : ar ? `آخر مطر غسل الألواح قبل ${c.daysSinceRain} يوم` : `the last washing rain was ${c.daysSinceRain} days ago`;
  const sunTxt = c.meanSunKWhm2Day === null ? '' : ar ? `، ومعدل الشمس ${c.meanSunKWhm2Day} kWh/m² باليوم (${c.sunBasis === 'same-season-last-year' ? 'نفس الموسم من السنة الماضية' : `${c.sunFrom} إلى ${c.sunTo}`})` : `; mean sun ${c.meanSunKWhm2Day} kWh/m² a day (${c.sunBasis === 'same-season-last-year' ? 'same season last year' : `${c.sunFrom} to ${c.sunTo}`})`;
  return ar ? ` حسب NASA POWER: ${rain}${sunTxt}.` : ` NASA POWER: ${rain}${sunTxt}.`;
};

async function runTool(name: string, input: any): Promise<{ text: string; isError?: boolean; proposalId?: string; plantJobId?: string }> {
  const st = engine.state;
  switch (name) {
    case 'get_panel_readings': {
      const panels = (['A', 'B'] as PanelId[]).map((id) => {
        const t = st.telemetry[id], a = st.analysis[id];
        if (!t || !a) return { panel: id, available: false };
        return {
          panel: id, role: id === 'A' ? 'fixed clean baseline' : 'cleanable + tiltable',
          data: t.source, ageSeconds: Math.round((Date.now() - t.ts) / 1000),
          voltageV: round(t.voltage), currentA: round(t.current, 3), powerW: round(a.powerMeasured, 3), expectedCleanPowerW: round(a.powerExpected, 3),
          residualLossNowPct: a.residualLoss === null ? null : round(a.residualLoss * 100, 1),
          residualLossAvgPct: round((engine.rAvgPublic(id) ?? NaN) * 100, 1),
          irradianceWm2: round(t.irradiance, 0), moduleTempC: round(t.moduleTemp, 1), dustUgm3: round(t.dust, 0), dustSource: t.dustSource ?? 'sensor', tiltDeg: round(t.tilt, 1),
          health: a.health, likelyCause: a.lossCause, maintenance: a.maintenance, notes: a.notes,
          hotspotDeltaC: round(a.hotspotDelta, 1),
        };
      });
      return { text: JSON.stringify({ panels, optimalTiltDeg: OPTIMAL_TILT, ratedPanelW: PANEL.ratedW, lossEvaluatedAboveWm2: PANEL.irradianceThreshold }) };
    }
    case 'get_weather_forecast': {
      try {
        const w = await engine.refreshWeather();
        return { text: JSON.stringify({ source: w.source === 'demo' ? 'DEMO weather chosen by the operator for this demo (not real)' : `Open-Meteo (live), model: ${w.model ?? 'forecast'}`, site: st.settings.site.name, summary: weatherSummary(w), now: w.now, next12h: w.next12h, usedInDecisions: st.settings.useWeather }) };
      } catch (e: any) {
        return { text: `Open-Meteo request failed: ${e?.message ?? e}`, isError: true };
      }
    }
    case 'get_site_climate': {
      try {
        const { lat, lon } = st.settings.site;
        const c = await fetchClimate(lat, lon, engine.serverUrl() || undefined);
        lastClimate = c;
        engine.addLog('tool', `NASA POWER: ${c.days} days, sun ${c.meanSunKWhm2Day ?? 'not published yet'} kWh/m²/day (${c.sunFrom}–${c.sunTo}), ${c.daysSinceRain === null ? 'no rain ≥ 1 mm in the window' : `last rain ${c.daysSinceRain} days ago`}`);
        return { text: JSON.stringify({ ...c, site: st.settings.site.name, note: 'Daily history (open data, satellite and models), not a forecast. Rain, heat and wind cover the last 35 days; NASA publishes daily sun weeks late, so the sun and yield are NOT recent: they are the same season last year (sunBasis same-season-last-year) or the latest published month (latest-published), dates sunFrom–sunTo. Never call them recent or the last 30 days; say which period they cover. Yield = sun × 1.10 tilt gain × 0.80 performance ratio (rough).' }) };
      } catch (e: any) {
        // not an error for the model: it must carry on with the other tools and still answer
        return { text: JSON.stringify({ available: false, source: 'NASA POWER', reason: `not reachable right now (${e?.message ?? e})`, note: 'Site history is optional. Do not stop: answer from the panel readings, the forecast and the decision model, and mention in a few words that the NASA history was not available.' }) };
      }
    }
    case 'compare_actions': {
      const p = engine.planNow();
      if (!p) return { text: JSON.stringify({ recommendation: 'wait', reason: 'No clear net benefit, low light, or not enough data yet. Keep monitoring.' }) };
      return {
        text: JSON.stringify({
          recommendation: p.action, title: p.title, reason: p.reason, targetTilt: p.targetTilt,
          expectedGainWh24h: round(p.expectedGainWh), motorEnergyWh: round(p.interventionWh), netWh: round(p.netWh), confidence: round(p.confidence),
          alternatives: p.alternatives.map((a) => ({ ...a, netWh: round(a.netWh) })), safety: p.safety,
        }),
      };
    }
    case 'get_controller_status': {
      const t = st.telemetry.B;
      const waiting = st.proposals.find((p) => p.status === 'pending' || p.status === 'executing');
      return {
        text: JSON.stringify({
          mode: st.settings.mode === 'mqtt' ? 'real hardware over MQTT'
            : st.settings.mode === 'cloud' ? (st.settings.cloudSource === 'real' ? 'real ESP32 rig via the SolarMind server' : `ESP32 simulated on ${st.settings.cloudSource === 'mokxi' ? 'Mokxi' : 'Wokwi'} via the SolarMind server (simulated readings; dust on Panel B is virtual)`)
            : 'built-in simulator (a lab lamp at midday-level light, so the demo works at any hour; it does not follow the real sun)',
          link: st.link, dataAgeSeconds: t ? Math.round((Date.now() - t.ts) / 1000) : null,
          actuator: st.status.B ?? null, safetyBlocked: st.safety.blocked, safetyReasons: st.safety.reasons,
          waitingRequest: waiting ? { id: waiting.id, title: waiting.title, status: waiting.status } : null,
        }),
      };
    }
    case 'request_operator_approval': {
      const action = input?.action;
      if (action !== 'clean' && action !== 'tilt' && action !== 'inspect') return { text: 'action must be clean, tilt or inspect', isError: true };
      const r = engine.requestAction(action, { targetTilt: typeof input.target_tilt === 'number' ? input.target_tilt : undefined, reason: String(input.reason ?? '').slice(0, 400), origin: 'planner' });
      if (typeof r === 'string') return { text: `Not queued: ${r}`, isError: true };
      const lossOnCard = /([\d.]+)% deficit/.exec(r.reason)?.[1];
      const card = `The approval card shows: ${lossOnCard ? `loss ${lossOnCard}% after temperature correction, ` : ''}expected gain ${r.expectedGainWh.toFixed(1)} Wh over 24 h, action energy ${r.interventionWh} Wh, net ${r.netWh >= 0 ? '+' : ''}${r.netWh.toFixed(1)} Wh, confidence ${Math.round(r.confidence * 100)}%. Use these numbers in your answer.`;
      return { text: `Approval requested (id ${r.id}): "${r.title}". ${card} The operator has 2 minutes to approve or reject in the app. Nothing has moved. Stop here and summarise; you will get an update when it finishes.`, proposalId: r.id };
    }
    case 'evaluate_case': {
      const c: CaseInput = { ...DEFAULT_CASE, rainInHours: null, dustPeak: null, dustPeakInHours: null };
      for (const [k, v] of Object.entries(input ?? {})) if (typeof v === 'number' || typeof v === 'boolean') (c as any)[k] = v;
      if (c.dustPeak === null) c.dustPeak = c.dust;
      const r = evaluateCase(c);
      return {
        text: JSON.stringify({
          data: 'hypothetical case, readings made from the given numbers with the rig physics (not live data)',
          decision: r.decision, title: r.proposal?.title ?? 'Wait and keep monitoring', reason: r.summary,
          likelyCause: r.b.lossCause, lossVsCleanPct: r.b.residualLoss === null ? null : round(r.b.residualLoss * 100, 1),
          powerW: round(r.b.powerMeasured, 3), cleanPanelPowerW: round(r.b.powerExpected, 3), cellTempC: round(r.b.cellTemp, 1),
          alternatives: r.proposal?.alternatives?.map((a) => ({ ...a, netWh: round(a.netWh) })) ?? [],
          safety: r.proposal?.safety ?? { ok: true, reasons: [] },
          otherControllers: { fixedWeeklySchedule: scheduleBaseline(c), threshold85pct: thresholdBaseline(c), sameAgentWithoutForecast: evaluateCase(c, { useWeather: false }).decision },
        }),
      };
    }
    case 'plan_day': {
      let w = st.weather;
      if (!w || !w.hourly || Date.now() - w.fetchedAt > 60 * 60_000) {
        try { w = await engine.refreshWeather(); } catch (e: any) { return { text: `Forecast unavailable: ${e?.message ?? e}`, isError: true }; }
      }
      const b = st.analysis.B, t = st.telemetry.B;
      if (!b || !t) return { text: 'No Panel B readings yet.', isError: true };
      const rAvg = engine.rAvgPublic('B');
      const p = planDay({ weather: w!, lossPct: rAvg === null ? null : rAvg * 100, soiling: b.lossCause === 'soiling', tiltDeg: t.tilt });
      if (typeof p === 'string') return { text: p, isError: true };
      engine.setDayPlan(p);
      return { text: JSON.stringify({ weather: w!.source === 'demo' ? 'demo weather (not real)' : `Open-Meteo hourly (live, ${w!.model ?? 'forecast'})`, panelB: { cause: b.lossCause === 'none' ? 'no fault found' : b.lossCause, lossPct: rAvg === null ? null : round(rAvg * 100, 1), tiltDeg: round(t.tilt, 0) }, steps: p.steps.map((x) => ({ at: new Date(x.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), action: x.action, netWh: round(x.netWh), why: x.why })), note: 'Steps are advice; each action still needs operator approval when its time comes.' }) };
    }
    case 'get_plant_status':
      return { text: JSON.stringify(plant.snapshot()) };
    case 'estimate_savings':
      return { text: JSON.stringify(savings(input)) };
    case 'request_plant_approval': {
      const g = input?.group, a = input?.action;
      if (!['G1', 'G2', 'G3'].includes(g) || !['clean', 'tilt', 'inspect'].includes(a)) return { text: 'group must be G1–G3 and action clean, tilt or inspect', isError: true };
      const j = plant.request(g, a, String(input.reason ?? '').slice(0, 400), 'planner');
      if (typeof j === 'string') return { text: `Not queued: ${j}`, isError: true };
      return { text: `Plant job ${j.id} (${a} ${g}) is waiting for the operator (approval card on the Ask AI page and in the 60 panels tab). Nothing has moved. Summarise and stop; you will get an update when it finishes.`, plantJobId: j.id };
    }
    default:
      return { text: `Unknown tool ${name}`, isError: true };
  }
}

const TOOL_LABEL: Record<string, string> = {
  get_panel_readings: 'Read panel sensors',
  get_weather_forecast: 'Open-Meteo forecast',
  compare_actions: 'Engineering decision model',
  get_controller_status: 'Controller & safety status',
  request_operator_approval: 'Ask operator for approval',
  evaluate_case: 'Decision model on a new case',
  get_plant_status: '60-panel plant status',
  request_plant_approval: 'Ask operator to approve a plant job',
  plan_day: '24 h plan from the hourly forecast',
  get_site_climate: 'NASA POWER site history (sun, rain)',
  estimate_savings: 'Savings estimate (energy, JOD, CO₂)',
};

/** What cleaning is worth, from the live Panel B loss (or a given %) and the phase-1 planning constants. */
export function savings(input: { loss_pct?: number; plant_kwp?: number } = {}) {
  const st = engine.state;
  const b = st.analysis.B;
  const live = engine.rAvgPublic('B') ?? b?.residualLoss ?? null;
  const given = typeof input?.loss_pct === 'number' && input.loss_pct >= 0 && input.loss_pct <= 100 ? input.loss_pct : null;
  const lossPct = given ?? (live !== null && live > 0.005 ? live * 100 : null);
  const usedPct = lossPct ?? 10;
  const kWp = typeof input?.plant_kwp === 'number' && input.plant_kwp > 0 && input.plant_kwp < 1e5 ? input.plant_kwp : PANEL.plantKWp;
  const recover = Math.max(0, usedPct - 2) / 100; // minus the 2 % model error, as the decision model does
  const dailyKWh = kWp * PANEL.dailyYieldKWhPerKWp;
  const kWhDay = dailyKWh * recover;
  const week = kWhDay * 7 * 0.8; // panels re-soil during the week
  const robotJod = 2 * (kWp / 11); // 2 JOD per 11 kWp group pass
  return {
    basis: given !== null ? 'loss given by the operator' : lossPct !== null ? `live Panel B loss (${b?.lossCause ?? 'unknown cause'})` : 'no measurable loss right now (night, clouds or a clean panel): example with 10 % loss',
    lossPct: round(usedPct, 1),
    plant: { kWp, recoveredKWhPerDay: round(kWhDay, 1), jodPerDay: round(kWhDay * PANEL.energyValueJod, 2), co2KgPerDay: round(kWhDay * PANEL.co2KgPerKWh, 1), recoveredKWhPerWeek: round(week, 0), jodPerWeek: round(week * PANEL.energyValueJod, 1), robotCostJodPerPlantPass: round(robotJod, 1), robotCostNote: `2 JOD water and wear per 11 kWp group pass, so ${round(robotJod, 1)} JOD for one pass over the whole ${kWp} kWp plant`, netJodPerWeekAfterOneClean: round(week * PANEL.energyValueJod - robotJod, 1) },
    labPanelB: { ratedW: PANEL.ratedW, recoveredWhPerDay: round(PANEL.ratedW * PANEL.dailyYieldKWhPerKWp * recover, 2), motorWhPerClean: PANEL.cleanEnergyWh },
    vsScheduleCleaning: 'In our 30-case test the decision model chose right 30/30 with 0 unsafe moves; cleaning every 7 days was right 11/30 (4 unsafe). Smart timing avoids cleans before rain or a dust storm and cleans as soon as dirt costs more than the clean.',
    constants: '5 kWh/kWp/day, 0.1 JOD/kWh, 0.607 kg CO₂/kWh (phase-1 planning assumptions; estimates, not measurements)',
  };
}

class Planner {
  private listeners = new Set<() => void>();
  private messages: MessageParam[] = [];
  private unsub?: () => void;
  private unsubPlant?: () => void;
  state: PlannerState = { running: false, steps: [], engine: 'builtin' };

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private set(p: Partial<PlannerState>) {
    this.state = { ...this.state, ...p };
    this.listeners.forEach((l) => l());
  }
  private step(kind: Step['kind'], text: string, detail?: string) {
    // the step list shows plain text: drop markdown bold markers and heading hashes from model answers
    if (kind === 'plan' || kind === 'answer') text = text.replace(/\*\*/g, '').replace(/^#{1,6}\s+/gm, '');
    this.set({ steps: [...this.state.steps, { ts: Date.now(), kind, text, detail }] });
  }

  /** Asks the server which model it runs, for the labels in the app. */
  async refreshModel() {
    const url = engine.state.settings.plannerUrl;
    if (!url) return;
    try {
      const h = await (await fetch(`${url.replace(/\/$/, '')}/health`)).json();
      const m = String(h?.model ?? '');
      this.set({ model: /ollama/i.test(m) ? 'Qwen 3 (local, Ollama)' : /qwen/i.test(m) ? (h?.qwenPaused ? 'Built-in planner (Qwen 3 limit reached)' : 'Qwen 3') : m || undefined });
    } catch {}
  }

  async run(goal: string, ctx: { caseInput?: CaseInput } = {}) {
    if (this.state.running || !goal.trim()) return;
    const useAI = !!engine.state.settings.plannerUrl;
    this.unsub?.();
    this.unsubPlant?.();
    this.set({ running: true, goal, steps: [], engine: useAI ? 'ai' : 'builtin', waitingOn: undefined });
    this.step('goal', goal);
    engine.addLog('decision', `Goal from operator: ${goal}`);
    try {
      if (useAI) {
        if (!this.state.model) await this.refreshModel();
        this.messages = [{ role: 'user', content: goal }];
        try {
          await this.loop();
        } catch (e: any) {
          const msg = String(e?.message ?? e);
          const limit = (e as any)?.limit as string | undefined;
          if (this.state.waitingOn) return;
          this.set({ engine: 'builtin' });
          if (limit === 'qwen-daily') {
            this.set({ model: 'Built-in planner (Qwen 3 limit reached)' });
            this.step('update', 'Qwen 3 has used its free daily allowance on Cloudflare (it resets at 3 AM Jordan time), so the built-in planner answers with the same tools and safety rules.');
          } else if (limit === 'public') {
            this.step('update', 'This open link has used its small daily share of Qwen 3, so the built-in planner answers with the same tools (the judge link with the access key keeps Qwen 3).');
          } else {
            if (/ 401/.test(msg)) this.step('update', 'The AI planner is not connected on this device (open the app from the judge link that includes the access key).');
            else if (!/load failed|failed to fetch|network/i.test(msg)) this.step('error', msg);
            this.step('update', 'The connection to the AI planner dropped, so the built-in planner answers with the same tools.');
          }
          await this.builtin(goal, ctx);
        }
      } else {
        await this.builtin(goal, ctx);
      }
    } catch (e: any) {
      this.step('error', e?.message ?? String(e));
    } finally {
      this.set({ running: false });
    }
  }

  /** Manual agentic loop (so we control the approval pause). */
  private async loop() {
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const msg = await callProxy(this.messages);
      this.messages.push({ role: 'assistant', content: msg.content as any });
      let wrote = false;
      for (const b of msg.content) if (b.type === 'text' && b.text.trim()) { wrote = true; this.step(turn === 0 && msg.stop_reason === 'tool_use' ? 'plan' : 'answer', b.text.trim()); }
      // a model may end a turn with no visible text (e.g. after thinking about small talk): never leave the operator without an answer
      if (!wrote && msg.stop_reason !== 'tool_use') this.step('answer', aboutAnswer(/[\u0600-\u06FF]/.test(this.state.goal ?? '')));
      if (msg.stop_reason === 'refusal') {
        this.step('error', 'The model declined this request.');
        return;
      }
      if (msg.stop_reason === 'max_tokens') {
        this.step('error', 'The model ran out of room for this answer. Try a shorter goal.');
        return;
      }
      if (msg.stop_reason !== 'tool_use') return;
      const results: ToolResultBlock[] = [];
      for (const b of msg.content) {
        if (b.type !== 'tool_use') continue;
        const r = await runTool(b.name, b.input);
        engine.addLog('tool', `${TOOL_LABEL[b.name] ?? b.name}${r.isError ? ' (failed)' : ''}`);
        this.step((b.name === 'request_operator_approval' || b.name === 'request_plant_approval') && !r.isError ? 'approval' : 'tool', TOOL_LABEL[b.name] ?? b.name, r.text);
        if (r.proposalId) this.watch(r.proposalId);
        if (r.plantJobId) this.watchPlant(r.plantJobId);
        results.push({ type: 'tool_result', tool_use_id: b.id, content: r.text, is_error: r.isError || undefined });
      }
      this.messages.push({ role: 'user', content: results });
    }
    this.step('error', `Stopped after ${MAX_TURNS} model turns.`);
  }

  /** Evaluate stage: when the approved action finishes, tell the model and let it judge the result. */
  private watch(id: string) {
    this.set({ waitingOn: id });
    this.unsub = engine.onProposalChange(async (p: Proposal) => {
      if (p.id !== id || p.status === 'pending' || p.status === 'executing' || p.status === 'approved') return;
      this.unsub?.();
      this.set({ waitingOn: undefined });
      const update = `Update: request ${p.id} ("${p.title}") is now ${p.status}. ${p.outcome ?? ''}`;
      this.step('update', update);
      if (this.state.engine !== 'ai' || this.state.running) return;
      this.set({ running: true });
      try {
        this.messages.push({ role: 'user', content: `${update}\nCheck the panel readings again if useful, then give a short final evaluation in my language.` });
        await this.loop();
      } catch (e: any) {
        this.step('error', e?.message ?? String(e));
      } finally {
        this.set({ running: false });
      }
    });
  }

  /** Same for a 60-panel plant job: when it finishes, tell the model the re-evaluated ranking. */
  private watchPlant(id: string) {
    this.set({ waitingOn: id });
    this.unsubPlant?.();
    const off = plant.subscribe(() => {
      const j = plant.state.jobs.find((x) => x.id === id);
      if (!j || j.status === 'pending' || j.status === 'executing') return;
      off();
      this.unsubPlant = undefined;
      this.set({ waitingOn: undefined });
      setTimeout(() => this.afterPlantJob(j), 100); // let the plant re-evaluate first
    });
    this.unsubPlant = () => { off(); };
  }

  private afterPlantJob(j: { action: string; group: string; status: string }) {
    {
      const next = plant.state.plans.filter((p) => ['clean', 'tilt', 'inspect'].includes(p.action)).map((p) => `#${p.rank} ${p.group} ${p.action}${p.queued ? ' (queued)' : ''}`).join(', ') || 'no further job needed';
      const update = `Update: plant job ${j.action} ${j.group} is now ${j.status}. The plant was re-evaluated: ${next}.`;
      this.step('update', update);
      if (this.state.engine !== 'ai' || this.state.running) return;
      this.set({ running: true });
      (async () => {
        try {
          this.messages.push({ role: 'user', content: `${update}\nGive a short final evaluation in my language and say what comes next (do not request another job unless I ask).` });
          await this.loop();
        } catch (e: any) {
          this.step('error', e?.message ?? String(e));
        } finally {
          this.set({ running: false });
        }
      })();
    }
  }

  /** Same tools, fixed order: used when the AI model is not reachable (no server, or Qwen's daily limit). */
  private async builtin(goal: string, ctx: { caseInput?: CaseInput } = {}) {
    const ar = /[؀-ۿ]/.test(goal);
    if (!ctx.caseInput && ABOUT_RE.test(goal)) {
      this.step('answer', aboutAnswer(ar, SMALLTALK_RE.test(goal)));
      return;
    }
    const canned = ctx.caseInput ? null : cannedAnswer(goal, ar);
    if (canned) {
      this.step('answer', canned);
      return;
    }
    if (!ctx.caseInput && SAVINGS_RE.test(goal)) {
      this.step('plan', ar ? '1. حساب قيمة التنظيف من خسارة لوح B الحالية\n2. تحويلها لطاقة ودنانير وCO₂ للمحطة' : '1. Value of cleaning from the live Panel B loss\n2. Convert to energy, JOD and CO₂ for the plant');
      const kwp = goal.match(/(\d+(?:\.\d+)?)\s*(?:kwp|kw|كيلو ?واط)/i);
      const pct = goal.match(/(\d+(?:\.\d+)?)\s*%/);
      let r = await runTool('estimate_savings', { ...(kwp ? { plant_kwp: +kwp[1] } : {}), ...(pct ? { loss_pct: +pct[1] } : {}) });
      this.step('tool', TOOL_LABEL.estimate_savings, r.text);
      let v = JSON.parse(r.text);
      let example = false;
      if (!pct && v.lossPct < 5) {
        example = true;
        // a nearly clean panel: say so, then show what a typical dusty week (15 %) is worth
        this.step('update', ar ? `لوح B نظيف تقريباً هلّق (خسارة ${v.lossPct}%)، فالتنظيف هلّق ما بيستاهل.` : `Panel B is nearly clean now (${v.lossPct}% loss), so cleaning now is not worth it.`);
        r = await runTool('estimate_savings', { ...(kwp ? { plant_kwp: +kwp[1] } : {}), loss_pct: 15 });
        this.step('tool', TOOL_LABEL.estimate_savings, r.text);
        v = JSON.parse(r.text);
      }
      this.step('answer', ar
        ? `تنظيف محطة ${v.plant.kWp} kWp بيوفّر حوالي ${v.plant.jodPerWeek} دينار بالأسبوع (صافي ${v.plant.netJodPerWeekAfterOneClean} بعد كلفة الروبوت) و${v.plant.co2KgPerDay} كغ CO₂ باليوم${example ? '، لما الغبار يوصل 15%' : ` (الخسارة ${v.lossPct}%)`}. هاد تقدير تقريبي.`
        : `Cleaning a ${v.plant.kWp} kWp plant saves about ${v.plant.jodPerWeek} JOD a week (net ${v.plant.netJodPerWeekAfterOneClean} after the robot cost) and ${v.plant.co2KgPerDay} kg CO₂ a day${example ? ', at a typical 15% dust loss' : ` (at ${v.lossPct}% loss)`}. This is an estimate.`);
      return;
    }
    if (!ctx.caseInput) {
      const parsed = parseCase(goal);
      if (parsed) ctx = { ...ctx, caseInput: { ...DEFAULT_CASE, ...parsed } };
    }
    if (!ctx.caseInput && !ON_TOPIC_RE.test(goal)) {
      this.step('answer', ar
        ? 'هذا السؤال برّا اختصاصي 🙂 أنا SolarMind، متخصص بصيانة ألواح الطاقة الشمسية: بفحص الألواح، بقرّر إذا التنظيف أو تعديل الزاوية مفيد، وبخطط لأحسن وقت حسب الطقس. جرّب تسألني: "هل لوح B بحاجة تنظيف اليوم؟"'
        : 'That is outside my specialty 🙂 I am SolarMind, specialised in solar panel maintenance: I check the panels, decide whether cleaning or re-tilting is worth it, and plan the best time from the weather. Try: "Does Panel B need cleaning today?"');
      return;
    }
    if (ctx.caseInput) {
      this.step('plan', ar ? '1. تشغيل نموذج القرار على الحالة الجديدة\n2. شرح القرار والخيارات' : '1. Run the decision model on the new case\n2. Explain the decision and the options');
      const r = await runTool('evaluate_case', ctx.caseInput);
      engine.addLog('tool', TOOL_LABEL.evaluate_case);
      this.step('tool', TOOL_LABEL.evaluate_case, r.text);
      const j = JSON.parse(r.text);
      this.step('answer', `${ar ? 'القرار' : 'Decision'}: ${j.decision}. ${j.reason}`);
      return;
    }
    if (/plant|group|60|مجموع|محط|٦٠/i.test(goal)) {
      this.step('plan', ar ? '1. قراءة حالة المحطة (60 لوح)\n2. ترتيب المجموعات حسب الفائدة والموارد المشتركة\n3. طلب موافقة على أول مهمة' : '1. Read the 60-panel plant\n2. Rank groups by value and shared resources\n3. Ask approval for the top job');
      const r = await runTool('get_plant_status', {});
      engine.addLog('tool', TOOL_LABEL.get_plant_status);
      this.step('tool', TOOL_LABEL.get_plant_status, r.text);
      plant.evaluate();
      const top = plant.state.plans.filter((p) => !p.queued && ['clean', 'tilt', 'inspect'].includes(p.action));
      const queued = plant.state.plans.filter((p) => p.queued).map((p) => p.group);
      if (!top.length) {
        this.step('answer', ar ? 'ما في مهمة مفيدة أو آمنة هلّق بالمحطة.' : 'No useful or safe plant job right now.');
        return;
      }
      const first = top[0];
      const req = await runTool('request_plant_approval', { group: first.group, action: first.action, reason: first.reason });
      this.step(req.isError ? 'tool' : 'approval', TOOL_LABEL.request_plant_approval, req.text);
      if (req.plantJobId) this.watchPlant(req.plantJobId);
      const order = top.map((p) => `${p.group} (${p.action})`).join(ar ? '، ' : ', ');
      this.step('answer', ar
        ? `الترتيب: ${order}. ${queued.length ? `${queued.join('، ')} بالانتظار لأن المورد مشغول. ` : ''}${req.isError ? '' : `طلبت موافقتك على ${first.action} ${first.group}${first.netJod7d > 0 ? ` (+${first.netJod7d.toFixed(2)} دينار بالأسبوع تقريباً)` : first.action === 'inspect' ? ' (أمان أولاً)' : ''}.`}`
        : `Order: ${order}. ${queued.length ? `${queued.join(', ')} queued because the resource is busy. ` : ''}${req.isError ? '' : `I asked you to approve ${first.action} ${first.group}${first.netJod7d > 0 ? ` (about +${first.netJod7d.toFixed(2)} JOD a week)` : first.action === 'inspect' ? ' (safety first)' : ''}.`}`);
      return;
    }
    this.step('plan', ar
      ? '1. قراءة حساسات اللوحين\n2. جلب توقعات الطقس والغبار من Open-Meteo، وتاريخ الشمس والمطر من NASA POWER\n3. فحص حالة المتحكم والأمان\n4. مقارنة الخيارات بالطاقة الصافية\n5. طلب موافقة إذا في فائدة'
      : '1. Read both panels\n2. Get the Open-Meteo forecast and the NASA POWER sun and rain history\n3. Check controller and safety status\n4. Compare actions by net energy\n5. Ask for approval if there is a net benefit');
    const tools = ['get_panel_readings', 'get_weather_forecast', 'get_site_climate', 'get_controller_status', 'compare_actions'];
    if (/today|when|time|plan|اليوم|متى|إمتى|امتى|وقت|خطة|بكرة/i.test(goal)) tools.push('plan_day');
    for (const name of tools) {
      const r = await runTool(name, {});
      engine.addLog('tool', TOOL_LABEL[name]);
      this.step('tool', TOOL_LABEL[name], r.text);
    }
    if (tools.includes('plan_day') && engine.state.dayPlan && Date.now() - engine.state.dayPlan.made < 60_000)
      this.step('answer', (ar ? 'خطة الـ 24 ساعة: ' : '24 h plan: ') + engine.state.dayPlan.summary);
    this.step('answer', answerFor(goal, ar) + climateLine(ar));
    const p = engine.planNow();
    if (p && (p.action === 'clean' || p.action === 'tilt' || p.action === 'inspect')) {
      const r = await runTool('request_operator_approval', { action: p.action, target_tilt: p.targetTilt, reason: p.reason });
      this.step(r.isError ? 'tool' : 'approval', TOOL_LABEL.request_operator_approval, r.text);
      if (r.proposalId) this.watch(r.proposalId);
      this.step('answer', ar ? `القرار: ${p.title}. بستنى موافقتك بالتطبيق.` : `Decision: ${p.title}. Waiting for your approval.`);
    } else if (p?.action === 'safe_stop') {
      this.step('answer', ar ? `الحركة موقوفة لأسباب أمان: ${p.safety.reasons.join('، ')}` : `Motion is blocked for safety: ${p.safety.reasons.join(', ')}`);
    } else {
      this.step('answer', ar ? 'ما في فائدة صافية من أي حركة هلّق. رح أضل أراقب.' : 'No action has a net benefit right now. I will keep monitoring.');
    }
  }

  clear() {
    if (this.state.running) return;
    this.unsub?.();
    this.unsubPlant?.();
    this.set({ steps: [], goal: undefined, waitingOn: undefined });
  }
}

const CAUSE_AR: Record<string, string> = { none: 'ما في سبب واضح', soiling: 'غبار وأوساخ على اللوح', clouds: 'غيوم (إضاءة قليلة)', hotspot: 'نقطة ساخنة بخلية', temperature: 'حرارة اللوح العالية', tilt: 'الزاوية', sensor_fault: 'عطل بحساس', uncertain: 'سبب غير واضح بعد' };

function weatherLine(ar: boolean) {
  const w = engine.state.weather;
  if (!w) return ar ? 'الطقس غير متوفر هلّق' : 'weather unavailable right now';
  const n = w.now, f = w.next12h;
  if (!ar) return weatherSummary(w);
  return `${n.tempC.toFixed(0)}°، غيوم ${n.cloudPct.toFixed(0)}%، رياح ${n.windKmh.toFixed(0)} كم/س (هبّات ${n.gustKmh.toFixed(0)})، احتمال مطر خلال 12 ساعة لحد ${f.maxRainProbPct.toFixed(0)}%${f.rainHoursAhead !== null ? ` (غالباً بعد ~${f.rainHoursAhead} ساعة)` : ''}${n.dustUgm3 !== null ? `، غبار بالجو ${n.dustUgm3.toFixed(0)} µg/m³ وذروة ${f.maxDustUgm3?.toFixed(0)} بعد ~${f.dustPeakHoursAhead} ساعة` : ''}`;
}

/** The built-in planner's answer to what was actually asked (why lower / weather / safety / general). */
function answerFor(goal: string, ar: boolean): string {
  const st = engine.state, A = st.analysis.A, B = st.analysis.B, tB = st.telemetry.B;
  const r = engine.rAvgPublic('B') ?? B?.residualLoss ?? null;
  const loss = r === null ? null : +(r * 100).toFixed(1);
  const tiltOff = tB ? Math.abs(tB.tilt - OPTIMAL_TILT) : 0;
  if (/(why|less|lower|produc|ليش|ليه|لماذا|أقل|اقل|بينتج|ينتج|إنتاج|انتاج|ضعيف)/i.test(goal) && A && B) {
    const pa = A.powerMeasured.toFixed(2), pb = B.powerMeasured.toFixed(2), pe = B.powerExpected.toFixed(2);
    if (ar) {
      const why: string[] = [];
      why.push(loss === null ? 'الإضاءة قليلة هلّق، فما بنحكم على الخسارة' : `خسارة B عن اللوح النظيف ${loss}%، والسبب المرجّح: ${CAUSE_AR[B.lossCause] ?? B.lossCause}`);
      if (tB && tiltOff > 6) why.push(`زاوية B ${tB.tilt.toFixed(0)}° وأفضل زاوية ${OPTIMAL_TILT}° (فرق ${tiltOff.toFixed(0)}°)`);
      if (B.hotspotDelta && B.hotspotDelta > 10) why.push(`في نقطة ساخنة أعلى من باقي اللوح بـ${B.hotspotDelta.toFixed(0)}°`);
      if (tB?.dust !== undefined && tB.dust !== null) why.push(`الغبار بالجو ${Number(tB.dust).toFixed(0)} µg/m³`);
      return `لوح A بينتج ${pa} واط، ولوح B ${pb} واط (المتوقع لو نظيف ${pe} واط). الأسباب: ${why.join('؛ ')}.`;
    }
    return `Panel A makes ${pa} W and Panel B ${pb} W (clean-panel expectation ${pe} W). ${B.notes.join(' ')}`;
  }
  if (/(weather|forecast|rain|wind|طقس|الجو|مطر|رياح|ريح|غبار جاي|عاصفة)/i.test(goal)) return (ar ? 'الطقس: ' : 'Weather: ') + weatherLine(ar) + '.';
  if (/(safe|danger|آمن|امان|أمان|خطر)/i.test(goal)) {
    const p = engine.planNow();
    const reasons = p?.safety && !p.safety.ok ? p.safety.reasons : [];
    if (reasons.length) return ar ? `مش آمن هلّق: ${reasons.join('، ')}. الحركة موقوفة لحد ما يزول السبب.` : `Not safe right now: ${reasons.join(', ')}. Motion stays blocked until it clears.`;
    const g = st.weather?.now.gustKmh;
    const gAr = g === undefined ? 'توقعات الريح مش متوفرة هلّق' : `الهبّات ${g.toFixed(0)} كم/س (الحد 45)`;
    const gEn = g === undefined ? 'wind forecast unavailable right now' : `gusts ${g.toFixed(0)} km/h (limit 45)`;
    return ar ? `ما في مانع أمان هلّق: ${gAr}، والاتصال بالمتحكم شغّال، وزر الطوارئ مش مضغوط. بس أي حركة لسا بدها موافقتك.` : `No safety block right now: ${gEn}, controller online, no emergency stop. Any move still needs your approval.`;
  }
  return ar ? `الملخص: خسارة لوح B ${loss === null ? 'غير محسوبة (إضاءة قليلة)' : `${loss}%`}، السبب المرجّح: ${CAUSE_AR[B?.lossCause ?? 'none']}. الطقس: ${weatherLine(true)}.` : `Summary: Panel B loss ${loss === null ? 'not judged (low light)' : `${loss}%`}, likely cause: ${B?.lossCause ?? 'none'}. Weather: ${weatherLine(false)}.`;
}

/** Pulls a hypothetical case out of a typed question ("dust 20%, rain in 3 hours", "gusts 55 km/h", "tilt 9°"). */
export function parseCase(goal: string): Partial<CaseInput> | null {
  let g = goal.replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
  const out: Partial<CaseInput> = {};
  const num = (re: RegExp) => { const m = g.match(re); return m ? +m[m.length - 1] : null; };
  const hot = g.match(/(ساخن|سخونة|hot ?spot)[^0-9+]{0,25}\+?(\d+(?:\.\d+)?)/i);
  if (hot) { out.hotspotDeltaC = +hot[2]; g = g.replace(hot[0], ' '); }
  const dirt = num(/(?:غبار|تراب|وسخ|أوساخ|dirt|dust|soil\w*)[^0-9%]{0,25}(\d+(?:\.\d+)?)\s*%/i) ?? num(/(\d+(?:\.\d+)?)\s*%\s*(?:غبار|تراب|وسخ|dirt|dust|soil)/i);
  if (dirt !== null) { out.soilingB = dirt; if (dirt >= 8) out.dust = 120; } // dirt on the panel means dusty air too, so the model reads it as soiling
  const rainH = num(/(?:مطر|شتا|rain)[^0-9]{0,30}(\d+(?:\.\d+)?)\s*(?:ساع|hour|hr|h\b)/i);
  if (rainH !== null) { out.rainInHours = rainH; out.rainProbPct = num(/(?:مطر|rain)[^0-9]{0,20}(\d+)\s*%/i) ?? 80; }
  else { const rp = num(/(?:مطر|rain)[^0-9]{0,20}(\d+)\s*%/i); if (rp !== null) { out.rainProbPct = rp; if (rp >= 60) out.rainInHours = 3; } }
  const gust = num(/(\d+(?:\.\d+)?)\s*(?:km\/h|kmh|كم)/i);
  if (gust !== null) out.gustKmh = gust;
  const tilt = num(/(?:tilt|زاوية|ميل|ميلان|panel at|اللوح على)[^0-9]{0,20}(\d+(?:\.\d+)?)\s*(?:°|درج|deg)?/i) ?? num(/(\d+(?:\.\d+)?)\s*(?:°|degrees?\b)/i);
  if (tilt !== null && tilt <= 90) out.tiltB = tilt;
  const irr = num(/(\d+(?:\.\d+)?)\s*(?:w\/m|واط\/م|w\/m²)/i) ?? num(/(?:إشعاع|اشعاع|irradiance|الإضاءة|light)[^0-9]{0,12}(\d+(?:\.\d+)?)/i);
  if (irr !== null) out.irradiance = irr;
  const peak = g.match(/(?:عاصفة|ذروة|dust (?:peak|storm))[^0-9]{0,20}(\d+)(?:[^0-9]{1,25}(\d+)\s*(?:ساع|hour|h\b))?/i);
  if (peak) { out.dustPeak = +peak[1] > 100 ? +peak[1] : 300; out.dustPeakInHours = peak[2] ? +peak[2] : 4; }
  return Object.keys(out).length ? out : null;
}

const SAVINGS_RE = /(save|saving|money|cost|worth|jod|dinar|profit|co2|co₂|carbon|وفر|اوفر|أوفر|توفير|بوفر|بتوفر|فلوس|مصاري|دينار|دنانير|كلفة|تكلفة|ربح|يستاهل|بيستاهل|كربون|انبعاث)/i;

/** Fixed answers for common questions about the system itself (built-in planner, no AI needed). */
function cannedAnswer(goal: string, ar: boolean): string | null {
  const g = goal.toLowerCase();
  if (/(how (does|do) (it|you|solarmind) work|how it works|what can you do|كيف (بتشتغل|بيشتغل|يشتغل|تشتغل|بتعمل|يعمل)|شو بتقدر تعمل|شو وظيفتك|شو بتعمل انت|شو بتعمل إنت)/i.test(g))
    return ar ? 'بشتغل على 4 مراحل: باخذ هدفك، بكتب خطة قصيرة، بستدعي أدوات حقيقية (حساسات الألواح، توقعات الطقس والغبار من Open-Meteo، تاريخ الشمس والمطر من NASA POWER، نموذج القرار الهندسي، خطة الـ24 ساعة، والمحطة الافتراضية 60 لوح)، وبعدين بوقف وبطلب موافقتك قبل أي حركة. بعد ما المتحكم ينفّذ، بقيس النتيجة. الأمان (الريح، انقطاع الاتصال، زر الطوارئ، أعطال الحساسات) مكتوب ككود ثابت، والنموذج ما بيقدر يتجاوزه.'
      : 'I work in 4 stages: take your goal, write a short plan, call real tools (panel sensors, the Open-Meteo weather and dust forecast, the NASA POWER sun and rain history, the engineering decision model, a 24 h plan, the 60-panel plant), then stop and ask for your approval before anything moves. After the controller acts, I measure the result. Safety (wind, link loss, emergency stop, sensor faults) is fixed code that the model cannot override.';
  if (/(hardware|esp32|mokxi|wokwi|servo|ina219|bh1750|ds18b20|هاردوير|هارد وير|موكسي|سيرفو|القطع|شو الحساسات|which sensors|what sensors)/i.test(g))
    return ar ? 'الهاردوير مصمَّم ومبرمج بس ما انبنى لهاد النموذج (العرض شغال على رِغ محاكاة داخل التطبيق): متحكم ESP32، وحساس INA219 للجهد والتيار، وBH1750 للإضاءة، وDS18B20 للحرارة، وسيرفو بفرشاة للتنظيف وسيرفو للزاوية. نسخ Mokxi وWokwi بتحاكي نفس الـESP32 وبتبعت لسيرفرنا، وكل قراءة مكتوب عليها إذا مقاسة أو محاكاة. الـESP32 كمان بيرجع يفحص الأمان قبل أي حركة.'
      : 'Hardware (designed and coded, not built for this prototype; the demo runs on the built-in simulated rig): an ESP32 controller, an INA219 (voltage/current), a BH1750 (light), a DS18B20 (temperature), a servo brush for cleaning and a servo for tilt. Mokxi and Wokwi simulate the same ESP32 and post to our server; every reading is labelled measured or simulated. The ESP32 re-checks safety before any move.';
  if (/(accura|how good|evaluation|baseline|test cases|دقة|دقيق|قديش صح|نسبة النجاح|التقييم|الاختبار|30 حالة)/i.test(g))
    return ar ? 'جرّبناه على 30 حالة مُعلَّمة مسبقاً: نموذج القرار صح 30/30 بدون ولا حركة خطرة، ونتيجة Qwen 3 لما نكتب له الحالات بالكلام موجودة بملف EVAL-LLM. نفس الوكيل بدون أداة الطقس صح 25/30، والتنظيف كل 7 أيام صح 11/30 (4 حركات خطرة)، والتنظيف لما الإنتاج ينزل تحت 85% صح 10/30 (6 خطرة). ومع ضجيج ±2% بالحساسات ضل 88–90 من 90. بتقدر تجرّبه بنفسك من تبويب Test.'
      : 'We tested it on 30 pre-labelled cases: the decision model was right 30/30 with 0 unsafe moves. The score of Qwen 3 on the cases typed in words is in docs/EVAL-LLM.md. The same agent without the weather tool scored 25/30, cleaning every 7 days 11/30 (4 unsafe), and cleaning below 85 % output 10/30 (6 unsafe). With ±2 % sensor noise it stayed at 88–90/90. Try it yourself in the Test tab.';
  if (/(data source|what data|personal data|where.*data|مصدر البيانات|البيانات من وين|بيانات شخصية|شو البيانات)/i.test(g))
    return ar ? 'البيانات: قراءات المحاكاة (مكتوب عليها simulated)، وقراءات حساساتنا على الألواح، وبيانات مفتوحة من Open-Meteo للطقس والغبار، ومن NASA POWER لتاريخ الشمس والمطر. ما في أي بيانات شخصية.'
      : 'Data: simulated rig readings (labelled simulated), our own panel sensors, open Open-Meteo weather and air-quality data, and open NASA POWER sun and rain history. No personal data.';
  if (/(internet|offline|connection|wifi|wi-fi|link (drops|lost|goes)|النت\b|الانترنت|الإنترنت|الاتصال|الشبكة|الواي فاي|الوايفاي)/i.test(g))
    return ar ? 'إذا النت أو الاتصال بالمتحكم انقطع: الـESP32 بيوقف أي حركة لحاله (failsafe)، والتطبيق بيوضح الحالة وبيكمّل بالوكيل الداخلي بنفس الأدوات، وتبويب Test بيشتغل بدون إنترنت.'
      : 'If the internet or the controller link drops, the ESP32 stops all motion by itself (failsafe), the app shows it and keeps working with the built-in planner, and the Test tab works offline.';
  if (/(by itself|on its own|without (my |human )?approval|automatic(ally)?|approval|لحاله|لوحده|بدون موافقة|بدون إذن|موافقة|الموافقة|أوتوماتيك|اوتوماتيك)/i.test(g))
    return ar ? 'لا، ما في ولا حركة بدون موافقتك. الوكيل بيقترح وبيطلب موافقة بالتطبيق، والطلب بينتهي بعد دقيقتين إذا ما وافقت. وفي زر طوارئ بيوقف كل إشي، والـESP32 بيرجع يفحص الأمان قبل ما يتحرك.'
      : 'No. Nothing moves without your approval: the agent proposes and asks in the app, the request expires after 2 minutes, there is an emergency stop, and the ESP32 re-checks safety before moving.';
  if (/(limitation|weakness|drawback|حدود|عيوب|نقاط ضعف|سلبيات)/i.test(g))
    return ar ? 'الحدود: الألواح بحجم مختبر، وحساس الإضاءة بده معايرة، وأرقام المحطة (60 لوح) توضيحية، وطاقة موتور التنظيف تقديرية. وحد Qwen 3 المجاني على Cloudflare صغير، فلما يخلص بيجاوب المخطط المبني جوا التطبيق بنفس الأدوات، أو بتقدر تشغّل Qwen 3 على جهازك عبر Ollama.'
      : 'Limits: lab-scale panels, the light sensor needs calibration, the 60-panel plant numbers are illustrative, and the cleaning motor energy is estimated. The free Qwen 3 allowance on Cloudflare is small: when it runs out, the built-in planner answers with the same tools, or you can run Qwen 3 on your own computer through Ollama.';
  return null;
}

/** Goals the built-in planner can work on; anything else gets a polite "outside my specialty". */
const ON_TOPIC_RE = /(panel|solar|\bpv\b|clean|tilt|dust|dirt|soil|weather|forecast|rain|wind|gust|irradian|energy|kwh|watt|inverter|robot|hot ?spot|sensor|plant group|60 panels|لوح|الواح|ألواح|شمسي|طاقة|تنظيف|نظف|نظّف|زاوية|إمالة|امالة|ميلان|غبار|غبرة|تراب|وسخ|أوساخ|طقس|مطر|رياح|ريح|غيم|إنتاج|انتاج|كهرب|واط|محطة|مجموعات|روبوت|حساس|نقطة ساخنة|انفرتر|بطارية)/i;

/** Small talk ("how are you", thanks): a friendly line, then what SolarMind can do. */
const SMALLTALK_RE = /(how are you|how's it going|thank|كيفك|كيف حالك|كيف الحال|شو أخبارك|شو اخبارك|شلونك|شكرا|شكراً|يسلمو|تسلم)/i;

function aboutAnswer(ar: boolean, smallTalk = false) {
  const hi = smallTalk ? (ar ? 'تمام الحمد لله، شكراً إنك سألت! ' : "I'm doing well, thanks for asking! ") : '';
  return hi + (ar
    ? 'أنا SolarMind، وكيل ذكاء اصطناعي بيعتني بألواح الطاقة الشمسية، من عمل فريق ROOTICE لمسابقة RoboCraft 2.0.0. بقرأ الحساسات والطقس، بقرّر إذا التنظيف أو تعديل الزاوية مفيد، وبطلب موافقتك قبل أي حركة. جرّب تسألني: "شو أحسن وقت أنظف اليوم؟"'
    : 'I am SolarMind, an AI agent that looks after solar panels, built by Team ROOTICE for RoboCraft 2.0.0. I read the sensors and the weather, decide whether cleaning or re-tilting is worth it, and ask for your approval before anything moves. Try: "When is the best time to clean today?"');
}

/** Questions about the app itself: answered directly instead of running the rig tools. */
const ABOUT_RE = /(how are you|how's it going|^thanks?\b|كيفك|كيف حالك|كيف الحال|شو أخبارك|شو اخبارك|شلونك|^شكرا|^يسلمو|who (made|built|created|are)|what are you|what is (this|solarmind)|your name|^(hi|hello|hey)\b|مين (عمل|سوّى|سوى|صمم|برمج|انت|إنت|أنت)|من (صنع|عمل|صمم|برمج|أنت)|شو (هذا|هاد|هاظ) (البرنامج|التطبيق)|شو اسمك|ما اسمك|^(مرحبا|هلا|السلام))/i;

/** A dropped mobile connection (Safari: "Load failed") or a brief server hiccup is retried twice before giving up. */
async function callProxy(messages: MessageParam[]): Promise<LlmMessage> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await callProxyOnce(messages);
    } catch (e: any) {
      const msg = String(e?.message ?? e);
      const retryable = e?.name === 'TypeError' || /load failed|failed to fetch|network|Planner server 5\d\d/i.test(msg);
      if (!retryable || attempt >= 2) throw e;
      await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
    }
  }
}

async function callProxyOnce(messages: MessageParam[]): Promise<LlmMessage> {
  const { plannerUrl, plannerToken } = engine.state.settings;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 60_000);
  try {
    const res = await fetch(`${plannerUrl.replace(/\/$/, '')}/v1/plan-step`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(plannerToken ? { 'X-SolarMind-Token': plannerToken } : {}) },
      body: JSON.stringify({ messages }), // the server owns the system prompt and tool list
      signal: ctl.signal,
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw Object.assign(new Error(`Planner server ${res.status}: ${body?.error ?? res.statusText}`), { limit: body?.limit });
    return body as LlmMessage;
  } catch (e: any) {
    if (e?.name === 'AbortError') throw new Error('Planner server did not answer within 60 s');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

export const planner = new Planner();

/** Used by the "Plan the next 24 h" button: same tool the AI agent calls. */
export async function makeDayPlan() {
  return runTool('plan_day', {});
}
export function usePlanner<T>(sel: (s: PlannerState) => T): T {
  return useSyncExternalStore(planner.subscribe, () => sel(planner.state));
}
