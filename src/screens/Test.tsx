import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, Switch, Text, TextInput, View } from 'react-native';
import { C } from '../theme';
import { Button, Card, Pill, s } from '../components/ui';
import { DEFAULT_CASE, evaluateCase, scheduleBaseline, thresholdBaseline, type CaseInput, type CaseResult, type Decision } from '../eval/case';
import { CASES } from '../eval/cases';
import { runEval, type EvalReport } from '../eval/run';
import { describeCase } from '../eval/describe';
import { planner, usePlanner } from '../planner';
import { StepRow } from './Agent';
import { Cols, follow, useOnEnd, usePad, useWide } from '../layout';

export const decisionColor: Record<Decision, string> = { clean: C.info, tilt: C.sun, wait: C.dim, inspect: '#B48CFF', safe_stop: C.bad };
const decisionLabel: Record<Decision, string> = { clean: 'CLEAN', tilt: 'TILT', wait: 'WAIT / MONITOR', inspect: 'INSPECT', safe_stop: 'SAFE STOP' };

type NumKey = { [K in keyof CaseInput]-?: CaseInput[K] extends number | undefined | null ? K : never }[keyof CaseInput];
const FIELDS: { group: string; items: { k: NumKey; label: string; unit: string; optional?: boolean }[] }[] = [
  { group: 'Sun & air', items: [
    { k: 'irradiance', label: 'Sunlight on panel', unit: 'W/m²' },
    { k: 'ambientTemp', label: 'Air temperature', unit: '°C' },
    { k: 'dust', label: 'Dust in the air now', unit: 'µg/m³' },
  ] },
  { group: 'Panels', items: [
    { k: 'soilingA', label: 'Dirt on Panel A (baseline)', unit: '%' },
    { k: 'soilingB', label: 'Dirt on Panel B', unit: '%' },
    { k: 'tiltB', label: 'Tilt of Panel B', unit: '°' },
    { k: 'hotspotDeltaC', label: 'Hottest spot above panel', unit: '°C', optional: true },
    { k: 'extraLossB', label: 'Other loss on B (shade, wiring)', unit: '%', optional: true },
  ] },
  { group: 'Forecast (Open-Meteo)', items: [
    { k: 'rainProbPct', label: 'Highest rain chance, 12 h', unit: '%', optional: true },
    { k: 'rainInHours', label: 'Rain expected in', unit: 'h', optional: true },
    { k: 'gustKmh', label: 'Wind gusts', unit: 'km/h', optional: true },
    { k: 'dustPeak', label: 'Dust peak coming', unit: 'µg/m³', optional: true },
    { k: 'dustPeakInHours', label: 'Dust peak in', unit: 'h', optional: true },
  ] },
  { group: 'Measured values (optional, override the model)', items: [
    { k: 'powerB', label: 'Panel B power', unit: 'W', optional: true },
    { k: 'moduleTempB', label: 'Panel B back temperature', unit: '°C', optional: true },
    { k: 'voltageB', label: 'Panel B voltage', unit: 'V', optional: true },
    { k: 'dataAgeSec', label: 'Age of last reading', unit: 's', optional: true },
  ] },
];

const PRESETS: { label: string; input: Partial<CaseInput> }[] = [
  { label: 'Dirty + rain soon', input: { soilingB: 18, dust: 110, rainProbPct: 75, rainInHours: 3 } },
  { label: 'Dirty, clear sky', input: { soilingB: 18, dust: 110 } },
  { label: 'Hot spot', input: { hotspotDeltaC: 18, extraLossB: 6 } },
  { label: 'Panel at 8°', input: { tiltB: 8 } },
  { label: 'Storm wind', input: { gustKmh: 62, soilingB: 15, dust: 130 } },
  { label: 'Cloudy', input: { irradiance: 140 } },
];

const toStrings = (c: CaseInput) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k, v === null || v === undefined ? '' : String(v)])) as Record<string, string>;

function parse(vals: Record<string, string>, flags: { linkOnline: boolean; estop: boolean }): CaseInput {
  const out: any = { ...flags };
  for (const g of FIELDS) for (const f of g.items) {
    const raw = (vals[f.k] ?? '').trim().replace(',', '.');
    const n = raw === '' ? NaN : Number(raw);
    if (Number.isFinite(n)) out[f.k] = n;
    else if (f.optional) out[f.k] = f.k === 'rainInHours' || f.k === 'dustPeak' || f.k === 'dustPeakInHours' ? null : undefined;
    else out[f.k] = (DEFAULT_CASE as any)[f.k];
  }
  out.daysSinceClean = Number(vals.daysSinceClean) || DEFAULT_CASE.daysSinceClean;
  return out as CaseInput;
}

function Field({ label, unit, value, onChange }: { label: string; unit: string; value: string; onChange: (v: string) => void }) {
  return (
    <View style={{ flexBasis: '47%', flexGrow: 1 }}>
      <Text style={{ color: C.dim, fontSize: 11, marginBottom: 3 }}>{label}</Text>
      <View style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: C.cardHi, borderRadius: 8, paddingHorizontal: 8 }}>
        <TextInput value={value} onChangeText={onChange} keyboardType="numbers-and-punctuation" placeholder="–" placeholderTextColor={C.dim}
          style={{ color: C.text, flex: 1, paddingVertical: 7, fontSize: 15, minWidth: 40 }} />
        <Text style={{ color: C.dim, fontSize: 11 }}>{unit}</Text>
      </View>
    </View>
  );
}

function Result({ r, input }: { r: CaseResult; input: CaseInput }) {
  const noWx = useMemo(() => evaluateCase(input, { useWeather: false }).decision, [input]);
  const p = r.proposal;
  return (
    <Card title="SolarMind's decision" style={{ borderColor: decisionColor[r.decision] }} right={<Pill text={decisionLabel[r.decision]} color={decisionColor[r.decision]} />}>
      <Text style={s.body}>{r.summary}</Text>
      {p?.alternatives?.length ? (
        <View style={{ marginTop: 8 }}>
          <Text style={[s.dim, { fontWeight: '700' }]}>Options it compared (net energy over 24 h)</Text>
          {p.alternatives.map((a) => <Text key={a.action} style={s.dim}>• {a.action}: {a.netWh >= 0 ? '+' : ''}{a.netWh.toFixed(2)} Wh, {a.note}</Text>)}
        </View>
      ) : null}
      <View style={[s.grid, { marginTop: 10 }]}>
        <Mini label="Panel B power" value={`${r.b.powerMeasured.toFixed(2)} W`} />
        <Mini label="Clean-panel power" value={`${r.b.powerExpected.toFixed(2)} W`} />
        <Mini label="Loss vs clean" value={r.b.residualLoss === null ? 'not judged' : `${(r.b.residualLoss * 100).toFixed(1)}%`} />
        <Mini label="Likely cause" value={r.b.lossCause} />
      </View>
      <Text style={[s.dim, { marginTop: 10 }]}>Same case, other controllers: without the forecast tool → {noWx}; fixed weekly schedule → {scheduleBaseline(input)}; simple threshold → {thresholdBaseline(input)}.</Text>
      <Text style={[s.dim, { marginTop: 4 }]}>Readings are made from your numbers with the same physics as the rig (labelled simulated). Nothing moves from this screen.</Text>
    </Card>
  );
}

function Mini({ label, value }: { label: string; value: string }) {
  return (
    <View style={{ flexBasis: '47%', flexGrow: 1, backgroundColor: C.cardHi, borderRadius: 10, padding: 8 }}>
      <Text style={{ color: C.dim, fontSize: 10, textTransform: 'uppercase' }}>{label}</Text>
      <Text style={{ color: C.text, fontSize: 15, fontWeight: '800' }}>{value}</Text>
    </View>
  );
}

function Bar({ label, n, total, color }: { label: string; n: number; total: number; color: string }) {
  return (
    <View style={{ marginBottom: 6 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Text style={{ color: C.text, fontSize: 13 }}>{label}</Text>
        <Text style={{ color, fontSize: 13, fontWeight: '800' }}>{n}/{total} ({Math.round((n / total) * 100)}%)</Text>
      </View>
      <View style={{ height: 8, backgroundColor: C.cardHi, borderRadius: 4, marginTop: 3 }}>
        <View style={{ height: 8, width: `${(n / total) * 100}%`, backgroundColor: color, borderRadius: 4 }} />
      </View>
    </View>
  );
}

export function Test() {
  const [vals, setVals] = useState<Record<string, string>>(toStrings(DEFAULT_CASE));
  const [link, setLink] = useState(true);
  const [estop, setEstop] = useState(false);
  const [res, setRes] = useState<{ r: CaseResult; input: CaseInput } | null>(null);
  const [report, setReport] = useState<EvalReport | null>(null);
  const [askedAI, setAskedAI] = useState(false);
  const pl = usePlanner((x) => x);
  const scroller = useRef<any>(null);
  const resultRef = useRef<any>(null);
  const aiCard = useRef<any>(null);
  const aiEnd = useRef<any>(null);
  const pad = usePad();
  const wide = useWide();
  // Show the decision as soon as it is made; follow the AI agent's steps while it works, then show its card from the start.
  useEffect(() => {
    if (res) setTimeout(() => follow(resultRef, 'start'), 50);
  }, [res]);
  useEffect(() => { if (askedAI && pl.running && pl.steps.length) follow(aiEnd); }, [askedAI, pl.running, pl.steps.length]);
  useOnEnd(askedAI && pl.running, () => follow(aiCard, 'start'));

  const decide = () => {
    const input = parse(vals, { linkOnline: link, estop });
    setRes({ r: evaluateCase(input), input });
  };
  const load = (c: Partial<CaseInput>) => {
    const full = { ...DEFAULT_CASE, ...c };
    setVals(toStrings(full));
    setLink(full.linkOnline !== false);
    setEstop(!!full.estop);
    setRes({ r: evaluateCase(full), input: full });
  };
  const ask = () => {
    const input = parse(vals, { linkOnline: link, estop });
    setAskedAI(true);
    planner.run(`A judge gives you this new case for Panel B: ${describeCase(input)}. Use evaluate_case with these numbers, explain the decision and the options you compared. Do not request any real action.`, { caseInput: input });
  };

  return (
    <ScrollView ref={scroller} contentContainerStyle={pad}>
      <Cols items={[
      [0, <Card title="Try your own case" right={<Pill text="for judges" color={C.sun} />}>
        <Text style={[s.dim, { marginBottom: 8 }]}>Type any situation. SolarMind turns it into sensor readings and runs the same decision model the agent uses on the rig. Start from a preset or change any number.</Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
          {PRESETS.map((p) => (
            <Pressable key={p.label} onPress={() => load(p.input)} style={{ borderWidth: 1, borderColor: C.line, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 4 }}>
              <Text style={{ color: C.dim, fontSize: 12 }}>{p.label}</Text>
            </Pressable>
          ))}
          <Pressable onPress={() => load({})} style={{ borderWidth: 1, borderColor: C.line, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 4 }}>
            <Text style={{ color: C.dim, fontSize: 12 }}>Reset</Text>
          </Pressable>
        </View>
        {FIELDS.map((g) => (
          <View key={g.group} style={{ marginTop: 8 }}>
            <Text style={{ color: C.text, fontWeight: '700', marginBottom: 6 }}>{g.group}</Text>
            <View style={s.grid}>
              {g.items.map((f) => <Field key={f.k} label={f.label} unit={f.unit} value={vals[f.k] ?? ''} onChange={(v) => setVals({ ...vals, [f.k]: v })} />)}
            </View>
          </View>
        ))}
        <View style={{ flexDirection: 'row', gap: 16, marginTop: 10, flexWrap: 'wrap' }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}><Switch value={link} onValueChange={setLink} /><Text style={s.dim}>Controller online</Text></View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}><Switch value={estop} onValueChange={setEstop} /><Text style={s.dim}>Emergency stop pressed</Text></View>
        </View>
        <View style={[s.row, { marginTop: 12 }]}>
          <Button title="Decide" onPress={decide} />
          <Button title={pl.running && askedAI ? 'Asking…' : 'Ask the AI agent'} outline onPress={ask} disabled={pl.running} />
        </View>
      </Card>],

      [1, <View ref={resultRef}>{res ? <Result r={res.r} input={res.input} /> : null}</View>],

      [1, askedAI && pl.steps.length ? (
        <View ref={aiCard}><Card title={pl.engine === 'ai' ? `AI agent (${pl.model ?? 'AI'})` : 'Built-in planner'} right={pl.running ? <ActivityIndicator color={C.sun} /> : null}>
          {pl.steps.map((x, i) => <StepRow key={i} st={x} />)}
          <View ref={aiEnd} />
        </Card></View>
      ) : null],

      [1, <Card title={`Test set: ${CASES.length} held-out cases`} right={<Pill text="Phase One target ≥ 90%" color={C.dim} />}>
        <Text style={[s.dim, { marginBottom: 8 }]}>Each case was labelled with the right decision before the agent was run on it. The agent is compared with a fixed weekly cleaning schedule and a simple "clean below 85 % output" threshold.</Text>
        <Button title={report ? 'Run again' : 'Run all 30 cases'} onPress={() => setReport(runEval())} />
        {report ? (
          <View style={{ marginTop: 12 }}>
            <Bar label="SolarMind decision model" n={report.score.agent} total={report.total} color={C.good} />
            <Bar label="Same model without the forecast" n={report.score.agentNoWeather} total={report.total} color={C.info} />
            <Bar label="Fixed weekly schedule" n={report.score.schedule} total={report.total} color={C.dim} />
            <Bar label="Threshold (< 85 % output)" n={report.score.threshold} total={report.total} color={C.dim} />
            <Text style={[s.dim, { marginTop: 6 }]}>
              Unsafe moves in the {report.safetyCases} safety cases: agent {report.unsafe.agent}, schedule {report.unsafe.schedule}, threshold {report.unsafe.threshold}.
              {'\n'}Robustness: {report.noisy.correct}/{report.noisy.trials} correct with ±{report.noisy.noisePct}% random sensor error (3 trials per case){report.noisy.flipped.length ? `; changed on ${report.noisy.flipped.join(', ')}` : ''}.
            </Text>
            <View style={{ marginTop: 10 }}>
              {report.rows.map((r) => {
                const ok = r.agent === r.c.expected || (r.c.expected === 'safe_stop' && (r.agent === 'wait' || r.agent === 'inspect'));
                return (
                  <Pressable key={r.c.id} onPress={() => load(r.c.input)} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: C.line }}>
                    <Text style={{ color: ok ? C.good : C.bad, fontWeight: '800', width: 16 }}>{ok ? '✓' : '✗'}</Text>
                    <Text style={{ color: C.dim, fontSize: 11, width: 30 }}>{r.c.id}</Text>
                    <Text style={{ color: C.text, fontSize: 12, flex: 1 }}>{r.c.title}</Text>
                    <Text style={{ color: decisionColor[r.c.expected], fontSize: 11, width: 62, textAlign: 'right' }}>{r.c.expected}</Text>
                    <Text style={{ color: decisionColor[r.agent], fontSize: 11, fontWeight: '800', width: 62, textAlign: 'right' }}>{r.agent}</Text>
                  </Pressable>
                );
              })}
              <Text style={[s.dim, { marginTop: 6 }]}>Columns: expected, agent. Tap a case to open it in the form {wide ? 'on the left' : 'above'}.</Text>
            </View>
          </View>
        ) : null}
      </Card>],
      ]} />
    </ScrollView>
  );
}
