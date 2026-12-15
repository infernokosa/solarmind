import React, { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { engine } from '../engine';
import { nav } from '../nav';
import { C } from '../theme';
import type { Proposal } from '../types';
import { Button, Card, Pill, s } from './ui';

const wh = (v: number) => (Math.abs(v) < 1 ? v.toFixed(2) : v.toFixed(1));
const originLabel = { rules: 'auto monitor', planner: 'AI plan', manual: 'manual' } as const;

const statusColor: Record<Proposal['status'], string> = {
  pending: C.sun, approved: C.info, executing: C.info, done: C.good, rejected: C.dim, expired: C.dim, failed: C.bad,
};

export function ProposalCard({ p, compact }: { p: Proposal; compact?: boolean }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (p.status !== 'pending') return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [p.status]);
  const left = Math.max(0, Math.round((p.expiresAt - now) / 1000));
  return (
    <Card style={p.status === 'pending' ? { borderColor: C.sun } : undefined}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6 }}>
        <Text style={[s.cardTitle, { flex: 1 }]}>{p.title}</Text>
        <Pill text={p.status === 'pending' ? `needs approval · ${left}s` : p.status} color={statusColor[p.status]} />
      </View>
      {p.origin ? <Text style={[s.dim, { fontSize: 11, marginBottom: 4 }]}>Source: {originLabel[p.origin]}</Text> : null}
      <Text style={[s.body, { writingDirection: /[\u0600-\u06FF]/.test(p.reason) ? 'rtl' : 'ltr' }]}>{p.reason}</Text>
      {p.action === 'clean' || p.action === 'tilt' ? (
        <View style={[s.grid, { marginTop: 10 }]}>
          <Mini label="Expected gain (24 h)" value={`${wh(p.expectedGainWh)} Wh`} />
          <Mini label="Action uses" value={`${wh(p.interventionWh)} Wh`} />
          <Mini label="Net energy" value={`${p.netWh >= 0 ? '+' : ''}${wh(p.netWh)} Wh`} color={p.netWh >= 0 ? C.good : C.bad} />
          <Mini label="Confidence" value={`${Math.round(p.confidence * 100)}%`} />
        </View>
      ) : null}
      {p.netJodPer33kWp > 0 && !compact ? (
        <Text style={[s.dim, { marginTop: 8 }]}>Scaled to the 33 kWp example plant: about {p.netJodPer33kWp.toFixed(2)} JOD net per day (illustrative, not measured).</Text>
      ) : null}
      {!compact && p.alternatives.length ? (
        <View style={{ marginTop: 8 }}>
          <Text style={[s.dim, { fontWeight: '700' }]}>Alternatives considered</Text>
          {p.alternatives.map((a) => (
            <Text key={a.action} style={s.dim}>
              • {a.action}: {a.netWh >= 0 ? '+' : ''}{wh(a.netWh)} Wh net. {a.note}
            </Text>
          ))}
        </View>
      ) : null}
      <Text style={[s.dim, { marginTop: 8, color: p.safety.ok ? C.good : C.bad }]}>
        Safety: {p.safety.ok ? 'controller limits, wind and end stops OK' : p.safety.reasons.join(', ')}
      </Text>
      {p.outcome ? <Text style={[s.body, { marginTop: 8, color: p.status === 'failed' ? C.bad : p.status === 'done' ? C.good : C.dim }]}>{p.outcome}</Text> : null}
      {p.status === 'executing' ? <Text style={[s.dim, { marginTop: 6, color: C.info }]}>Executing, then measuring the result…</Text> : null}
      {p.status === 'pending' ? (
        <View style={[s.row, { marginTop: 12 }]}>
          <Button title={p.action === 'inspect' ? 'Log inspection' : 'Approve'} onPress={() => {
            engine.approve(p.id);
            // From the Ask AI tab, jump to Overview so the person watches the brush or tilt run.
            if (!compact && (p.action === 'clean' || p.action === 'tilt')) nav.goTo('home');
          }} color={C.good} />
          <Button title="Reject" outline color={C.dim} onPress={() => engine.reject(p.id)} />
        </View>
      ) : null}
    </Card>
  );
}

function Mini({ label, value, color }: { label: string; value: string; color?: string }) {
  return (
    <View style={{ flexBasis: '47%', flexGrow: 1, backgroundColor: C.cardHi, borderRadius: 10, padding: 8 }}>
      <Text style={{ color: C.dim, fontSize: 10 }}>{label}</Text>
      <Text style={{ color: color ?? C.text, fontSize: 16, fontWeight: '800' }}>{value}</Text>
    </View>
  );
}
