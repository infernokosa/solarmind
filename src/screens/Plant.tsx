import React, { useEffect, useRef } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { C } from '../theme';
import { Button, Card, Pill, s } from '../components/ui';
import { plant, usePlant, PLANT, PLANT_PRESETS, type Group, type PlantAction } from '../plant';
import { planner, usePlanner } from '../planner';
import { nav } from '../nav';
import { Cols, follow, toTop, useOnEnd, usePad, useWide } from '../layout';

const PLANT_GOAL = 'رتّب مجموعات المحطة الثلاث حسب الأولوية، واطلب موافقتي على أهم عمل.';

const actColor: Record<PlantAction, string> = { clean: C.info, tilt: C.sun, inspect: '#B48CFF', wait: C.dim, blocked: C.bad };

function dirtColor(p: number) {
  // clean blue → dusty brown
  const t = Math.min(1, p / 25);
  const mix = (a: number, b: number) => Math.round(a + (b - a) * t);
  return `rgb(${mix(40, 150)},${mix(90, 120)},${mix(170, 70)})`;
}

function GroupRow({ g }: { g: Group }) {
  const plan = usePlant((x) => x.plans.find((p) => p.group === g.id));
  const job = usePlant((x) => x.jobs.find((j) => j.group === g.id && (j.status === 'pending' || j.status === 'executing')));
  // While this group's job runs, keep it in view.
  const row = useRef<any>(null);
  const wide = useWide();
  useEffect(() => { if (job?.status === 'executing') follow(row, 'center'); }, [job?.status]);
  return (
    <View ref={row} style={{ marginBottom: 12 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
        <Text style={{ color: C.text, fontWeight: '700' }}>{g.name}</Text>
        <Text style={s.dim}>dirt {g.soilingPct}% · tilt {g.tiltDeg}°{g.hotPanels ? ` · ${g.hotPanels} hot` : ''}</Text>
      </View>
      <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 3 }}>
        {Array.from({ length: g.panels }, (_, i) => (
          <View key={i} style={{ width: '8.8%', aspectRatio: wide ? 1.15 : 0.7, backgroundColor: dirtColor(g.soilingPct), borderRadius: 2, borderWidth: i < g.hotPanels ? 2 : 0, borderColor: C.bad, opacity: job?.status === 'executing' ? 0.6 : 1 }} />
        ))}
      </View>
      {plan ? (
        <View style={{ flexDirection: 'row', gap: 6, marginTop: 5, alignItems: 'center', flexWrap: 'wrap' }}>
          <Pill text={`#${plan.rank} ${plan.action}`} color={actColor[plan.action]} />
          {plan.queued ? <Pill text="queued: resource busy" color={C.warn} /> : null}
          {job ? <Pill text={job.status === 'pending' ? 'needs approval' : 'working…'} color={job.status === 'pending' ? C.sun : C.info} /> : null}
          {plan.netJod7d > 0 ? <Text style={{ color: C.good, fontSize: 12, fontWeight: '700' }}>+{plan.netJod7d.toFixed(2)} JOD / week</Text> : null}
        </View>
      ) : null}
    </View>
  );
}

export function Plant() {
  const st = usePlant((x) => x);
  const pending = st.jobs.filter((j) => j.status === 'pending');
  const w = st.weather;
  const running = usePlanner((x) => x.running);
  // After approving a job the view follows the group being worked on (see GroupRow), then returns to the top.
  const scroller = useRef<any>(null);
  const pad = usePad();
  const approve = (id: string) => plant.approve(id);
  useOnEnd(st.jobs.some((j) => j.status === 'executing'), () => toTop(scroller));
  return (
    <ScrollView ref={scroller} contentContainerStyle={pad}>
      <Cols items={[
      [0, <Card title="Virtual plant: 60 panels, 3 groups" right={<Pill text="simulated" color={C.dim} />}>
        <Text style={[s.dim, { marginBottom: 8 }]}>
          3 groups × 20 × {PLANT.panelW} W = 33 kWp. One cleaning robot, one maintenance crew and one tilt drive are shared, so groups compete for them.
          The agent ranks the groups by money gained this week ({PLANT.jodPerKWh} JOD/kWh, after {PLANT.robotJod} JOD water and wear per group robot pass, so {PLANT.robotJod * 3} JOD for a pass over the whole plant), asks you to approve each job, then re-checks the plant.
        </Text>
        <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginBottom: 10 }}>
          {PLANT_PRESETS.map((p) => (
            <Pressable key={p.id} onPress={() => plant.load(p.id)} style={{ borderWidth: 1, borderColor: C.line, borderRadius: 14, paddingHorizontal: 10, paddingVertical: 4 }}>
              <Text style={{ color: C.dim, fontSize: 12 }}>{p.label}</Text>
            </Pressable>
          ))}
        </View>
        {st.groups.map((g) => <GroupRow key={g.id} g={g} />)}
        <Text style={s.dim}>
          Weather: gusts {w.gustKmh} km/h{w.rainInHours !== null ? `, rain in ~${w.rainInHours} h` : ', no rain soon'}{w.dustPeak !== null ? `, dust peak ${w.dustPeak} µg/m³ in ~${w.dustPeakInHours} h` : ''}.
        </Text>
        <View style={{ marginTop: 10 }}>
          <Button title="Ask the AI agent to plan the plant" color={C.good} disabled={running} onPress={() => { planner.run(PLANT_GOAL); nav.goTo('agent'); }} />
          <Text style={[s.dim, { marginTop: 4 }]}>The agent reads the plant, explains the order and asks you to approve the top job.</Text>
        </View>
        <View style={[s.row, { marginTop: 8, flexWrap: 'wrap' }]}>
          <Button title={w.rainInHours !== null ? 'Remove rain' : 'Rain in 4 h'} outline color={C.info} onPress={() => plant.setWeather({ rainInHours: w.rainInHours !== null ? null : 4 })} />
          <Button title={w.gustKmh > 45 ? 'Calm wind' : 'Strong wind'} outline color={C.warn} onPress={() => plant.setWeather({ gustKmh: w.gustKmh > 45 ? 18 : 58 })} />
        </View>
      </Card>],

      [1, <>
      <Text style={{ color: C.text, fontSize: 16, fontWeight: '800', marginVertical: 6 }}>Waiting for your approval</Text>
      {pending.length === 0 ? <Card><Text style={s.dim}>Nothing waiting. Jobs that lost a resource conflict show as queued above and come back after the current job.</Text></Card> : null}
      {pending.map((j) => (
        <Card key={j.id} style={{ borderColor: C.sun }} title={`${j.action === 'clean' ? 'Clean' : j.action === 'tilt' ? 'Tilt' : 'Inspect'} ${j.group}`} right={<Pill text={j.origin === 'planner' ? 'AI plan' : 'auto monitor'} color={C.dim} />}>
          <Text style={s.body}>{j.reason}</Text>
          <View style={[s.row, { marginTop: 10 }]}>
            <Button title="Approve" color={C.good} onPress={() => approve(j.id)} />
            <Button title="Reject" outline color={C.bad} onPress={() => plant.reject(j.id)} />
          </View>
        </Card>
      ))}
      </>],

      [1, <Card title="Ranking" right={<Button title="Re-evaluate" outline onPress={() => plant.evaluate()} />}>
        {st.plans.map((p) => (
          <View key={p.group} style={{ paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: C.line }}>
            <Text style={{ color: actColor[p.action], fontWeight: '800', fontSize: 13 }}>#{p.rank} {p.group}: {p.action}{p.resource ? ` (${p.resource})` : ''}</Text>
            <Text style={s.dim}>{p.reason}</Text>
          </View>
        ))}
        <Text style={[s.dim, { marginTop: 8 }]}>Value gained by approved jobs so far: {st.savedJod.toFixed(2)} JOD this week (estimate).</Text>
      </Card>],

      [1, <Card title="Plant log">
        {st.log.slice(0, 20).map((l, i) => (
          <Text key={i} style={[s.dim, { paddingVertical: 3 }]}>{new Date(l.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}  {l.text}</Text>
        ))}
      </Card>],
      ]} />
    </ScrollView>
  );
}
