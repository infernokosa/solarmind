import React from 'react';
import { Pressable, StyleSheet, Text, View, type ViewStyle } from 'react-native';
import Svg, { Circle, Path, Line } from 'react-native-svg';
import { C } from '../theme';

export function Card({ children, style, title, right }: { children: React.ReactNode; style?: ViewStyle; title?: string; right?: React.ReactNode }) {
  return (
    <View style={[s.card, style]}>
      {title ? (
        <View style={s.cardHead}>
          <Text style={s.cardTitle}>{title}</Text>
          {right}
        </View>
      ) : null}
      {children}
    </View>
  );
}

export function Stat({ label, value, unit, color, sub }: { label: string; value: string; unit?: string; color?: string; sub?: string }) {
  return (
    <View style={s.stat}>
      <Text style={s.statLabel}>{label}</Text>
      <Text style={[s.statValue, color ? { color } : null]}>
        {value}
        {unit ? <Text style={s.statUnit}> {unit}</Text> : null}
      </Text>
      {sub ? <Text style={s.statSub}>{sub}</Text> : null}
    </View>
  );
}

export function Pill({ text, color }: { text: string; color: string }) {
  return (
    <View style={[s.pill, { borderColor: color, backgroundColor: color + '22' }]}>
      <Text style={[s.pillText, { color }]}>{text}</Text>
    </View>
  );
}

export function Button({ title, onPress, color = C.sun, outline, disabled, big }: { title: string; onPress: () => void; color?: string; outline?: boolean; disabled?: boolean; big?: boolean }) {
  return (
    <Pressable
      onPress={disabled ? undefined : onPress}
      style={({ pressed }) => [
        s.btn,
        big && { paddingVertical: 16 },
        outline ? { borderColor: color, borderWidth: 1.5 } : { backgroundColor: color },
        (pressed || disabled) && { opacity: disabled ? 0.35 : 0.75 },
      ]}
    >
      <Text style={[s.btnText, { color: outline ? color : '#0B1220' }, big && { fontSize: 17 }]}>{title}</Text>
    </Pressable>
  );
}

export function HealthRing({ value, size = 92, color }: { value: number; size?: number; color: string }) {
  const r = size / 2 - 7;
  const circ = 2 * Math.PI * r;
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={size} height={size} style={{ position: 'absolute' }}>
        <Circle cx={size / 2} cy={size / 2} r={r} stroke={C.line} strokeWidth={7} fill="none" />
        <Circle
          cx={size / 2} cy={size / 2} r={r} stroke={color} strokeWidth={7} fill="none"
          strokeDasharray={`${(circ * value) / 100} ${circ}`} strokeLinecap="round"
          transform={`rotate(-90 ${size / 2} ${size / 2})`}
        />
      </Svg>
      <Text style={{ color: C.text, fontSize: size * 0.27, fontWeight: '800' }}>{value}</Text>
      <Text style={{ color: C.dim, fontSize: 10, marginTop: -2 }}>health</Text>
    </View>
  );
}

/** Multi-series line chart. Series share the y-axis. */
export function LineChart({ series, height = 120, width = 320, yMin, yMax, unit }: { series: { values: (number | null)[]; color: string; dashed?: boolean }[]; height?: number; width?: number; yMin?: number; yMax?: number; unit?: string }) {
  const all = series.flatMap((x) => x.values.filter((v): v is number => v !== null && Number.isFinite(v)));
  if (all.length < 2) return <View style={{ height }} />;
  const lo = yMin ?? Math.min(...all);
  const hi = yMax ?? Math.max(...all);
  const span = hi - lo || 1;
  const pad = 4;
  const n = Math.max(...series.map((x) => x.values.length));
  const toPath = (vals: (number | null)[]) => {
    let d = '';
    let pen = false;
    vals.forEach((v, i) => {
      if (v === null || !Number.isFinite(v)) {
        pen = false;
        return;
      }
      const x = (i / Math.max(1, n - 1)) * width;
      const y = pad + (1 - (Math.min(hi, Math.max(lo, v)) - lo) / span) * (height - pad * 2);
      d += `${pen ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)} `;
      pen = true;
    });
    return d;
  };
  return (
    <View>
      <Svg width="100%" height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none">
        {[0.25, 0.5, 0.75].map((f) => (
          <Line key={f} x1={0} x2={width} y1={height * f} y2={height * f} stroke={C.line} strokeWidth={1} />
        ))}
        {series.map((sr, i) => (
          <Path key={i} d={toPath(sr.values)} stroke={sr.color} strokeWidth={2} fill="none" strokeDasharray={sr.dashed ? '5 4' : undefined} />
        ))}
      </Svg>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
        <Text style={s.axis}>{lo.toFixed(1)}{unit}</Text>
        <Text style={s.axis}>{hi.toFixed(1)}{unit}</Text>
      </View>
    </View>
  );
}

export function Legend({ items }: { items: { label: string; color: string; dashed?: boolean }[] }) {
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginTop: 6 }}>
      {items.map((it) => (
        <View key={it.label} style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <View style={{ width: 14, height: 3, backgroundColor: it.color, opacity: it.dashed ? 0.6 : 1 }} />
          <Text style={{ color: C.dim, fontSize: 11 }}>{it.label}</Text>
        </View>
      ))}
    </View>
  );
}

export const s = StyleSheet.create({
  card: { backgroundColor: C.card, borderRadius: 16, padding: 14, marginBottom: 12, borderWidth: 1, borderColor: C.line },
  cardHead: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 },
  cardTitle: { color: C.text, fontSize: 15, fontWeight: '700' },
  stat: { flexBasis: '47%', flexGrow: 1, backgroundColor: C.cardHi, borderRadius: 12, padding: 10 },
  statLabel: { color: C.dim, fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.5 },
  statValue: { color: C.text, fontSize: 22, fontWeight: '800', marginTop: 2 },
  statUnit: { color: C.dim, fontSize: 13, fontWeight: '500' },
  statSub: { color: C.dim, fontSize: 11, marginTop: 2 },
  pill: { borderWidth: 1, borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3, alignSelf: 'flex-start' },
  pillText: { fontSize: 11, fontWeight: '700' },
  btn: { borderRadius: 12, paddingVertical: 12, paddingHorizontal: 16, alignItems: 'center', flexGrow: 1 },
  btnText: { fontWeight: '800', fontSize: 15 },
  axis: { color: C.dim, fontSize: 10 },
  body: { color: C.text, fontSize: 14, lineHeight: 20 },
  dim: { color: C.dim, fontSize: 12, lineHeight: 17 },
  row: { flexDirection: 'row', gap: 10 },
  grid: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
});
