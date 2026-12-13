/**
 * SolarMind planner: takes a goal from the user, lets the AI model (Qwen 3 or Claude Haiku, on our server) split it into steps,
 * calls the app's tools (real panel data, Open-Meteo, the engineering model),
 * and stops at a human-approval point before anything moves.
 *
 * The model is reached through our small server (server/), which keeps any key off the phone.
 * Without a proxy, a built-in rule planner runs the same tools in a fixed order.
 */
import { useSyncExternalStore } from 'react';
import type Anthropic from '@anthropic-ai/sdk';
import { engine } from './engine';
import { OPTIMAL_TILT } from './agent';
import { PANEL } from './pv';
import { weatherSummary } from './tools/weather';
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
  engine: 'claude' | 'builtin'; // 'claude' = the server's AI model (Claude or Qwen 3)
  model?: string; // display name of the server's model, from /health
  waitingOn?: string; // proposal id awaiting approval
}

const MAX_TURNS = 10;

const round = (v: number | null | undefined, d = 2) => (typeof v === 'number' && Number.isFinite(v) ? +v.toFixed(d) : null);

async function runTool(name: string, input: any): Promise<{ text: string; isError?: boolean; proposalId?: string }> {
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
        return { text: JSON.stringify({ source: w.source === 'demo' ? 'DEMO weather chosen by the operator for this demo (not real)' : 'Open-Meteo (live)', site: st.settings.site.name, summary: weatherSummary(w), now: w.now, next12h: w.next12h, usedInDecisions: st.settings.useWeather }) };
      } catch (e: any) {
        return { text: `Open-Meteo request failed: ${e?.message ?? e}`, isError: true };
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
            : 'built-in simulator',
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
      return { text: `Approval requested (id ${r.id}): "${r.title}". The operator has 2 minutes to approve or reject in the app. Nothing has moved. Stop here and summarise; you will get an update when it finishes.`, proposalId: r.id };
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
      return { text: JSON.stringify({ weather: w!.source === 'demo' ? 'demo weather (not real)' : 'Open-Meteo hourly (live)', panelB: { cause: b.lossCause, lossPct: rAvg === null ? null : round(rAvg * 100, 1), tiltDeg: round(t.tilt, 0) }, steps: p.steps.map((x) => ({ at: new Date(x.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }), action: x.action, netWh: round(x.netWh), why: x.why })), note: 'Steps are advice; each action still needs operator approval when its time comes.' }) };
    }
    case 'get_plant_status':
      return { text: JSON.stringify(plant.snapshot()) };
    case 'request_plant_approval': {
      const g = input?.group, a = input?.action;
      if (!['G1', 'G2', 'G3'].includes(g) || !['clean', 'tilt', 'inspect'].includes(a)) return { text: 'group must be G1–G3 and action clean, tilt or inspect', isError: true };
      const j = plant.request(g, a, String(input.reason ?? '').slice(0, 400), 'planner');
      if (typeof j === 'string') return { text: `Not queued: ${j}`, isError: true };
      return { text: `Plant job ${j.id} (${a} ${g}) is waiting for the operator in the 60 panels tab. Nothing has moved. Summarise and stop.` };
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
};

class Planner {
  private listeners = new Set<() => void>();
  private messages: Anthropic.MessageParam[] = [];
  private unsub?: () => void;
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
      this.set({ model: /qwen/i.test(m) ? (h?.qwenPaused && h?.backup ? 'Claude Haiku (backup)' : 'Qwen 3') : /claude/i.test(m) ? 'Claude Haiku' : m || undefined });
    } catch {}
  }

  async run(goal: string, ctx: { caseInput?: CaseInput } = {}) {
    if (this.state.running || !goal.trim()) return;
    const useClaude = !!engine.state.settings.plannerUrl;
    this.unsub?.();
    this.set({ running: true, goal, steps: [], engine: useClaude ? 'claude' : 'builtin', waitingOn: undefined });
    this.step('goal', goal);
    engine.addLog('decision', `Goal from operator: ${goal}`);
    try {
      if (useClaude) {
        if (!this.state.model) await this.refreshModel();
        this.messages = [{ role: 'user', content: goal }];
        try {
          await this.loop();
        } catch (e: any) {
          const msg = String(e?.message ?? e);
          if (/ 401/.test(msg)) this.step('update', 'The AI planner is not connected on this device (open the app from the judge link that includes the access key).');
          else this.step('error', msg);
          if (this.state.waitingOn) return;
          this.set({ engine: 'builtin' });
          this.step('update', 'The AI planner is unreachable, so the built-in planner takes over with the same tools.');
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
      if (this.state.model === 'Qwen 3' && /claude/i.test(String((msg as any).model ?? ''))) {
        this.set({ model: 'Claude Haiku (backup)' });
        this.step('update', 'Qwen 3 is over its free daily limit, so the Claude Haiku backup answers (same tools, same safety rules).');
      }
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
      const results: Anthropic.ToolResultBlockParam[] = [];
      for (const b of msg.content) {
        if (b.type !== 'tool_use') continue;
        const r = await runTool(b.name, b.input);
        engine.addLog('tool', `${TOOL_LABEL[b.name] ?? b.name}${r.isError ? ' (failed)' : ''}`);
        this.step((b.name === 'request_operator_approval' || b.name === 'request_plant_approval') && !r.isError ? 'approval' : 'tool', TOOL_LABEL[b.name] ?? b.name, r.text);
        if (r.proposalId) this.watch(r.proposalId);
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
      if (this.state.engine !== 'claude' || this.state.running) return;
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

  /** Same tools, fixed order: used when no Claude proxy is configured. */
  private async builtin(goal: string, ctx: { caseInput?: CaseInput } = {}) {
    const ar = /[؀-ۿ]/.test(goal);
    if (!ctx.caseInput && ABOUT_RE.test(goal)) {
      this.step('answer', aboutAnswer(ar, SMALLTALK_RE.test(goal)));
      return;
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
      this.step('answer', top.length
        ? (ar ? `أولوية: ${top.map((p) => `${p.group} (${p.action})`).join('، ')}. ${queued.length ? `بالانتظار لأن المورد مشغول: ${queued.join('، ')}. ` : ''}الموافقة من تبويب 60 panels.` : `Priority: ${top.map((p) => `${p.group} (${p.action})`).join(', ')}. ${queued.length ? `Queued because the resource is busy: ${queued.join(', ')}. ` : ''}Approve in the 60 panels tab.`)
        : (ar ? 'ما في مهمة مفيدة أو آمنة هلّق بالمحطة.' : 'No useful or safe plant job right now.'));
      return;
    }
    this.step('plan', ar
      ? '1. قراءة حساسات اللوحين\n2. جلب توقعات الطقس والغبار من Open-Meteo\n3. فحص حالة المتحكم والأمان\n4. مقارنة الخيارات بالطاقة الصافية\n5. طلب موافقة إذا في فائدة'
      : '1. Read both panels\n2. Get the Open-Meteo weather and dust forecast\n3. Check controller and safety status\n4. Compare actions by net energy\n5. Ask for approval if there is a net benefit');
    const tools = ['get_panel_readings', 'get_weather_forecast', 'get_controller_status', 'compare_actions'];
    if (/today|when|time|plan|اليوم|متى|إمتى|امتى|وقت|خطة|بكرة/i.test(goal)) tools.push('plan_day');
    for (const name of tools) {
      const r = await runTool(name, {});
      engine.addLog('tool', TOOL_LABEL[name]);
      this.step('tool', TOOL_LABEL[name], r.text);
    }
    if (tools.includes('plan_day') && engine.state.dayPlan && Date.now() - engine.state.dayPlan.made < 60_000)
      this.step('answer', (ar ? 'خطة الـ 24 ساعة: ' : '24 h plan: ') + engine.state.dayPlan.summary);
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
    this.set({ steps: [], goal: undefined, waitingOn: undefined });
  }
}

/** Goals the built-in planner can work on; anything else gets a polite "outside my specialty". */
const ON_TOPIC_RE = /(panel|solar|pv\b|clean|tilt|angle|dust|dirt|soil|weather|rain|wind|gust|cloud|sun|energy|power|output|watt|kwh|plant|group|robot|sensor|hot ?spot|temperature|heat|inverter|battery|approve|approval|safe|stop|status|forecast|today|tomorrow|when|best time|case|lux|irradian|لوح|الواح|ألواح|شمس|طاقة|تنظيف|نظف|نظّف|زاوية|ميل|إمالة|امالة|غبار|غبرة|تراب|وسخ|أوساخ|طقس|مطر|ريح|رياح|هوا|هواء|غيم|إنتاج|انتاج|كهرب|واط|محطة|مجموع|روبوت|حساس|ساخن|حرارة|بطارية|انفرتر|موافقة|أمان|امان|آمن|وقف|توقف|حالة|وضع|اليوم|بكرا|بكره|إمتى|امتى|متى|وقت|خطة|خطه|فحص|افحص|شو لازم|قرار)/i;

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

async function callProxy(messages: Anthropic.MessageParam[]): Promise<Anthropic.Message> {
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
    if (!res.ok) throw new Error(`Planner server ${res.status}: ${body?.error ?? res.statusText}`);
    return body as Anthropic.Message;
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
