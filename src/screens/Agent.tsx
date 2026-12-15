import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useEngine } from '../engine';
import { planner, usePlanner, type Step } from '../planner';
import { C } from '../theme';
import { Button, Card, Pill, s } from '../components/ui';
import { ProposalCard } from '../components/ProposalCard';
import { DayPlanCard } from '../components/DayPlanCard';
import { plant, usePlant } from '../plant';
import { nav } from '../nav';
import { Cols, follow, toTop, useOnEnd, usePad } from '../layout';

const logColor = { info: C.dim, decision: C.sun, approval: C.good, command: C.info, outcome: C.good, safety: C.bad, tool: '#B48CFF' } as const;

const EXAMPLES = [
  'هل لوح B بحاجة تنظيف اليوم؟',
  'قديش رح اوفر؟',
  'إمتى أحسن وقت أنظف اليوم؟',
  'Is it safe to tilt Panel B right now?',
  'Why is Panel B producing less than Panel A?',
];

/** A section that opens on tap, so the page stays short. */
function Fold({ title, open, onToggle, right, children }: { title: string; open: boolean; onToggle: () => void; right?: React.ReactNode; children: React.ReactNode }) {
  return (
    <Card>
      <Pressable onPress={onToggle} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={{ color: C.text, fontWeight: '800', fontSize: 14, flex: 1 }}>{title}</Text>
        {right}
        <Text style={{ color: C.dim, fontSize: 12 }}>{open ? '▲' : '▼'}</Text>
      </Pressable>
      {open ? <View style={{ marginTop: 8 }}>{children}</View> : null}
    </Card>
  );
}

const stepStyle: Record<Step['kind'], { label: string; color: string }> = {
  goal: { label: 'Goal', color: C.text },
  plan: { label: 'Plan', color: C.sun },
  tool: { label: 'Tool', color: '#B48CFF' },
  result: { label: 'Result', color: C.dim },
  approval: { label: 'Approval point', color: C.good },
  answer: { label: 'SolarMind', color: C.text },
  update: { label: 'Update', color: C.info },
  error: { label: 'Error', color: C.bad },
};
const rtl = (t: string) => (/[؀-ۿ]/.test(t) ? 'rtl' : 'ltr');

export function StepRow({ st }: { st: Step }) {
  const [open, setOpen] = useState(false);
  const k = stepStyle[st.kind];
  return (
    <Pressable onPress={() => st.detail && setOpen(!open)} style={{ paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: C.line }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
        <Text style={{ color: k.color, fontSize: 11, fontWeight: '800', width: 96, marginTop: 2 }}>{k.label.toUpperCase()}</Text>
        <Text style={{ color: ['answer', 'plan', 'goal'].includes(st.kind) ? C.text : k.color, fontSize: 13, flex: 1, writingDirection: rtl(st.text) }}>{st.text}</Text>
        {st.detail ? <Text style={{ color: C.dim, fontSize: 11 }}>{open ? '▲' : '▼'}</Text> : null}
      </View>
      {open && st.detail ? <Text style={{ color: C.dim, fontSize: 11, marginTop: 6, fontFamily: 'monospace' }}>{st.detail}</Text> : null}
    </Pressable>
  );
}

export function Agent() {
  const st = useEngine((x) => x);
  const pl = usePlanner((x) => x);
  const [goal, setGoal] = useState('');
  const [stepsOpen, setStepsOpen] = useState<boolean | null>(null); // null: open while it works, folded after
  const [more, setMore] = useState({ day: false, requests: false, log: false });
  const ai = !!st.settings.plannerUrl;
  useEffect(() => { planner.refreshModel(); }, [st.settings.plannerUrl]);
  useEffect(() => { if (pl.running) setStepsOpen(null); }, [pl.running]);

  const ask = (q: string) => { const t = q.trim(); if (!t || pl.running) return; setGoal(t); planner.run(t); };
  const answer = [...pl.steps].reverse().find((x) => x.kind === 'answer');
  const pendingIds = new Set(st.proposals.filter((p) => p.status === 'pending').map((p) => p.id));
  const pending = st.proposals.filter((p) => pendingIds.has(p.id));
  const others = st.proposals.filter((p) => !pendingIds.has(p.id));
  const plantJobs = usePlant((x) => x.jobs).filter((j) => j.status === 'pending' && j.origin === 'planner');
  const showSteps = stepsOpen ?? (pl.running || !answer);
  // While the agent works, the view follows its newest step; when it is done, back to the top for the answer.
  const pad = usePad();
  const scroller = useRef<any>(null);
  const stepsBox = useRef<any>(null);
  const stepsEnd = useRef<any>(null);
  useEffect(() => { if (pl.running && pl.steps.length) follow(stepsEnd.current ? stepsEnd : stepsBox); }, [pl.running, pl.steps.length]);
  useOnEnd(pl.running, () => toTop(scroller));

  return (
    <ScrollView ref={scroller} contentContainerStyle={pad} keyboardShouldPersistTaps="handled">
      <Cols items={[
      [0, <Card>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
          <Pill text={ai ? pl.model ?? 'AI agent' : 'Built-in planner'} color={ai && !/^Built-in/.test(pl.model ?? '') ? C.good : C.dim} />
          <Text style={{ color: C.text, fontSize: 19, fontWeight: '800', textAlign: 'right', writingDirection: 'rtl' }}>عندك أي سؤال؟ اسألني</Text>
        </View>
        <TextInput value={goal} onChangeText={setGoal} placeholder="اكتب سؤالك هون… / Type your question" placeholderTextColor={C.dim} multiline
          onSubmitEditing={() => ask(goal)} blurOnSubmit
          style={{ color: C.text, backgroundColor: C.cardHi, borderRadius: 10, padding: 12, minHeight: 50, fontSize: 16, writingDirection: rtl(goal || 'ا') }} />
        <View style={[s.row, { marginTop: 10 }]}>
          <Button title={pl.running ? 'Working…' : 'Ask / اسأل'} onPress={() => ask(goal)} disabled={pl.running || !goal.trim()} />
          <Button title="Clear" outline color={C.dim} onPress={() => { planner.clear(); setGoal(''); }} disabled={pl.running || !pl.steps.length} />
        </View>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ marginTop: 10 }} contentContainerStyle={{ gap: 6 }}>
          {EXAMPLES.map((e) => (
            <Pressable key={e} onPress={() => ask(e)} disabled={pl.running} style={{ borderWidth: 1, borderColor: C.line, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 5 }}>
              <Text style={{ color: C.dim, fontSize: 12 }}>{e}</Text>
            </Pressable>
          ))}
        </ScrollView>
      </Card>],

      [0, answer ? (
        <Card title="SolarMind" right={pl.running ? <ActivityIndicator color={C.sun} /> : null}>
          <Text style={{ color: C.text, fontSize: 16, lineHeight: 24, writingDirection: rtl(answer.text) }}>{answer.text}</Text>
        </Card>
      ) : null],

      [0, pending.length || plantJobs.length ? (
        <>
          <Text style={{ color: C.sun, fontSize: 15, fontWeight: '800', marginVertical: 6 }}>Needs your approval</Text>
          {pending.map((p) => <ProposalCard key={p.id} p={p} />)}
          {plantJobs.map((j) => (
            <Card key={j.id} style={{ borderColor: C.sun }} title={`${j.action === 'clean' ? 'Clean' : j.action === 'tilt' ? 'Tilt' : 'Inspect'} plant group ${j.group}`} right={<Pill text="AI plan · 60 panels" color={C.dim} />}>
              <Text style={s.body}>{j.reason}</Text>
              {j.netJod7d > 0 ? <Text style={{ color: C.good, fontWeight: '700', marginTop: 4 }}>+{j.netJod7d.toFixed(2)} JOD / week (estimate)</Text> : null}
              <View style={[s.row, { marginTop: 10 }]}>
                <Button title="Approve" color={C.good} onPress={() => { plant.approve(j.id); nav.goTo('plant'); }} />
                <Button title="Reject" outline color={C.bad} onPress={() => plant.reject(j.id)} />
              </View>
            </Card>
          ))}
        </>
      ) : null],

      [0, pl.steps.length ? (
        <View ref={stepsBox}><Fold title={`How it got there (${pl.steps.length} steps)`} open={showSteps} onToggle={() => setStepsOpen(!showSteps)}
          right={pl.running ? <ActivityIndicator color={C.sun} /> : pl.waitingOn ? <Pill text="waiting for your approval" color={C.sun} /> : null}>
          {pl.steps.map((x, i) => <StepRow key={i} st={x} />)}
          <Text ref={stepsEnd} style={[s.dim, { marginTop: 6 }]}>Tap a tool step to see the exact data it returned.</Text>
        </Fold></View>
      ) : null],

      [1, <Text style={[s.dim, { marginVertical: 6 }]}>
        {ai
          ? 'SolarMind plans, uses real tools (panel sensors, the NOAA GFS forecast via Open-Meteo, NASA POWER site history, the energy model) and never moves anything without your approval.'
          : 'The AI planner is off on this device: open the app from the full judge link. Until then the built-in planner answers with the same tools and the same approval step.'}
      </Text>],

      [1, <Fold title="Today's plan (next 24 h)" open={more.day} onToggle={() => setMore({ ...more, day: !more.day })}>
        <DayPlanCard />
      </Fold>],

      [1, <Fold title={`Earlier requests (${others.length})`} open={more.requests} onToggle={() => setMore({ ...more, requests: !more.requests })}>
        {others.length === 0 ? <Text style={s.dim}>No requests yet. The agent keeps monitoring.</Text> : null}
        {others.slice(0, 12).map((p) => <ProposalCard key={p.id} p={p} />)}
      </Fold>],

      [1, <Fold title="Audit log" open={more.log} onToggle={() => setMore({ ...more, log: !more.log })}>
        {st.log.slice(0, 50).map((l, i) => (
          <View key={i} style={{ flexDirection: 'row', gap: 8, paddingVertical: 4, borderBottomWidth: i < 49 ? 1 : 0, borderBottomColor: C.line }}>
            <Text style={{ color: C.dim, fontSize: 11, width: 58 }}>{new Date(l.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</Text>
            <Text style={{ color: logColor[l.kind], fontSize: 12, flex: 1, writingDirection: rtl(l.text) }}>{l.text}</Text>
          </View>
        ))}
      </Fold>],
      ]} />
    </ScrollView>
  );
}
