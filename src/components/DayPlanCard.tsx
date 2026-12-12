import React, { useState } from 'react';
import { Text, View } from 'react-native';
import { useEngine } from '../engine';
import { makeDayPlan } from '../planner';
import { C } from '../theme';
import { Button, Card, Pill, s } from './ui';

const actColor = { clean: C.info, tilt: C.sun, skip_clean: C.dim, monitor: C.dim } as const;
const actLabel = { clean: 'Clean', tilt: 'Tilt', skip_clean: 'Skip cleaning', monitor: 'Monitor' } as const;
const hh = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function DayPlanCard() {
  const plan = useEngine((x) => x.dayPlan);
  const demo = useEngine((x) => x.weather?.source === 'demo');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    const r = await makeDayPlan();
    setErr(r.isError ? r.text : '');
    setBusy(false);
  };
  const maxRad = plan ? Math.max(100, ...plan.hours.map((h) => h.rad)) : 1;
  return (
    <Card title="Next 24 hours" right={plan ? <Pill text={demo ? 'demo weather' : 'Open-Meteo hourly'} color={demo ? C.warn : C.good} /> : null}>
      <Text style={[s.dim, { marginBottom: 8 }]}>Picks the best hour to clean (before rain washes it or a dust peak re-dirties it) and the first calm hour to tilt.</Text>
      <Button title={busy ? 'Planning…' : plan ? 'Plan again' : 'Plan the next 24 h'} onPress={run} disabled={busy} />
      {err ? <Text style={[s.dim, { color: C.bad, marginTop: 6 }]}>{err}</Text> : null}
      {plan ? (
        <View style={{ marginTop: 12 }}>
          <View style={{ flexDirection: 'row', alignItems: 'flex-end', height: 70, gap: 2 }}>
            {plan.hours.map((h) => {
              const step = plan.steps.find((x) => Math.abs(x.at - h.t) < 1000 && (x.action === 'clean' || x.action === 'tilt'));
              const col = h.flags.includes('wind') ? C.bad : h.flags.includes('rain') ? C.info : h.flags.includes('dust') ? '#B08850' : C.sun + '99';
              return (
                <View key={h.t} style={{ flex: 1, alignItems: 'center' }}>
                  {step ? <Text style={{ color: actColor[step.action], fontSize: 10, fontWeight: '800' }}>▼</Text> : null}
                  <View style={{ width: '100%', height: Math.max(3, (h.rad / maxRad) * 52), backgroundColor: col, borderRadius: 2 }} />
                </View>
              );
            })}
          </View>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 2 }}>
            <Text style={s.axis}>{hh(plan.hours[0].t)}</Text>
            <Text style={s.axis}>{hh(plan.hours[Math.floor(plan.hours.length / 2)].t)}</Text>
            <Text style={s.axis}>{hh(plan.hours[plan.hours.length - 1].t)}</Text>
          </View>
          <Text style={[s.dim, { fontSize: 11, marginTop: 4 }]}>Bars = sunshine. Blue = rain likely, brown = dust peak, red = wind over the limit. ▼ = planned action.</Text>
          {plan.steps.map((x, i) => (
            <View key={i} style={{ flexDirection: 'row', gap: 8, marginTop: 8 }}>
              <Text style={{ color: actColor[x.action], fontWeight: '800', width: 92 }}>{hh(x.at)} {actLabel[x.action]}</Text>
              <Text style={[s.body, { flex: 1, fontSize: 13 }]}>{x.why}</Text>
            </View>
          ))}
          <Text style={[s.dim, { marginTop: 8 }]}>Advice only: each action still asks for your approval when it is due.</Text>
        </View>
      ) : null}
    </Card>
  );
}
