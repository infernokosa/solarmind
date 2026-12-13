import React, { useEffect, useState } from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { useEngine } from '../engine';
import { planner, usePlanner, type Step } from '../planner';
import { C } from '../theme';
import { Button, Card, Pill, s } from '../components/ui';
import { ProposalCard } from '../components/ProposalCard';
import { DayPlanCard } from '../components/DayPlanCard';

const logColor = { info: C.dim, decision: C.sun, approval: C.good, command: C.info, outcome: C.good, safety: C.bad, tool: '#B48CFF' } as const;

const EXAMPLES = [
  'هل لوح B بحاجة تنظيف اليوم؟',
  'خلّي لوح B على أعلى إنتاج اليوم بأقل طاقة',
  'إمتى أحسن وقت أنظف لوح B اليوم؟',
  'Is it safe to tilt Panel B right now?',
  'Why is Panel B producing less than Panel A?',
];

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
  const [goal, setGoal] = useState(EXAMPLES[0]);
  const claude = !!st.settings.plannerUrl;
  useEffect(() => { planner.refreshModel(); }, [st.settings.plannerUrl]);

  return (
    <ScrollView contentContainerStyle={{ padding: 14, paddingBottom: 30 }}>
      <Card title="Give SolarMind a goal" right={<Pill text={claude ? pl.model ?? 'AI agent' : 'Built-in planner'} color={claude ? C.good : C.dim} />}>
        <TextInput value={goal} onChangeText={setGoal} placeholder="مثلاً: هل اللوح بحاجة تنظيف؟" placeholderTextColor={C.dim} multiline
          style={{ color: C.text, backgroundColor: C.cardHi, borderRadius: 10, padding: 10, minHeight: 48, fontSize: 15, writingDirection: rtl(goal) }} />
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
          {EXAMPLES.map((e) => (
            <Pressable key={e} onPress={() => setGoal(e)} style={{ borderWidth: 1, borderColor: C.line, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 4 }}>
              <Text style={{ color: C.dim, fontSize: 12 }}>{e}</Text>
            </Pressable>
          ))}
        </View>
        <View style={[s.row, { marginTop: 10 }]}>
          <Button title={pl.running ? 'Working…' : 'Run'} onPress={() => planner.run(goal)} disabled={pl.running} />
          <Button title="Clear" outline color={C.dim} onPress={() => planner.clear()} disabled={pl.running || !pl.steps.length} />
        </View>
        <Text style={[s.dim, { marginTop: 8 }]}>
          {claude
            ? `${pl.model ?? 'The AI model'} splits the goal into steps, calls the tools (panel sensors, Open-Meteo, the engineering model) and stops at your approval before anything moves.`
            : 'The AI planner is off on this device: open the app from the full judge link (it includes the access key). Until then the built-in planner answers with the same tools.'}
        </Text>
      </Card>

      {pl.steps.length ? (
        <Card title="Steps" right={pl.running ? <ActivityIndicator color={C.sun} /> : pl.waitingOn ? <Pill text="waiting for your approval" color={C.sun} /> : null}>
          {pl.steps.map((x, i) => <StepRow key={i} st={x} />)}
          <Text style={[s.dim, { marginTop: 6 }]}>Tap a tool step to see the exact data it returned.</Text>
        </Card>
      ) : null}

      <DayPlanCard />

      <Text style={{ color: C.text, fontSize: 16, fontWeight: '800', marginVertical: 6 }}>Requests and recommendations</Text>
      {st.proposals.length === 0 ? <Card><Text style={s.dim}>No action needed yet. The agent keeps monitoring.</Text></Card> : null}
      {st.proposals.slice(0, 12).map((p) => (
        <ProposalCard key={p.id} p={p} />
      ))}

      <Card title="Audit log">
        {st.log.slice(0, 50).map((l, i) => (
          <View key={i} style={{ flexDirection: 'row', gap: 8, paddingVertical: 4, borderBottomWidth: i < 49 ? 1 : 0, borderBottomColor: C.line }}>
            <Text style={{ color: C.dim, fontSize: 11, width: 58 }}>{new Date(l.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</Text>
            <Text style={{ color: logColor[l.kind], fontSize: 12, flex: 1, writingDirection: rtl(l.text) }}>{l.text}</Text>
          </View>
        ))}
      </Card>
    </ScrollView>
  );
}
