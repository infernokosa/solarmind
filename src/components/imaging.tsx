import React, { useMemo } from 'react';
import { Image, Text, View } from 'react-native';
import Svg, { Rect, Circle, Defs, LinearGradient, Stop, G } from 'react-native-svg';
import type { PhotoFrame, ThermalFrame } from '../types';
import { median } from '../pv';
import { C } from '../theme';

// Ironbow-like palette stops.
const STOPS: [number, number, number][] = [
  [0, 0, 20], [40, 0, 110], [130, 0, 150], [200, 40, 90], [240, 100, 20], [255, 180, 0], [255, 245, 170],
];
function ironbow(t: number) {
  const x = Math.max(0, Math.min(0.999, t)) * (STOPS.length - 1);
  const i = Math.floor(x);
  const f = x - i;
  const a = STOPS[i], b = STOPS[i + 1];
  const c = a.map((v, k) => Math.round(v + (b[k] - v) * f));
  return `rgb(${c[0]},${c[1]},${c[2]})`;
}

export function ThermalView({ frame }: { frame?: ThermalFrame }) {
  const info = useMemo(() => {
    if (!frame) return null;
    const lo = Math.min(...frame.pixels);
    const hi = Math.max(...frame.pixels);
    const med = median(frame.pixels);
    const iMax = frame.pixels.indexOf(hi);
    return { lo, hi, med, mx: iMax % frame.width, my: Math.floor(iMax / frame.width) };
  }, [frame]);
  if (!frame || !info) return <Placeholder text="Waiting for thermal frame…" />;
  const { width: W, height: H, pixels } = frame;
  const span = Math.max(4, info.hi - info.lo);
  const hot = info.hi - info.med > 10;
  return (
    <View>
      <Svg width="100%" viewBox={`0 0 ${W} ${H}`} style={{ aspectRatio: W / H, borderRadius: 10 }}>
        {pixels.map((t, i) => (
          <Rect key={i} x={i % W} y={Math.floor(i / W)} width={1.02} height={1.02} fill={ironbow((t - info.lo) / span)} />
        ))}
        {hot ? <Circle cx={info.mx + 0.5} cy={info.my + 0.5} r={2.6} stroke="#fff" strokeWidth={0.25} fill="none" /> : null}
      </Svg>
      <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 6, gap: 6 }}>
        <Text style={{ color: C.dim, fontSize: 11 }}>{info.lo.toFixed(1)}°</Text>
        <Svg height={8} style={{ flex: 1 }}>
          <Defs>
            <LinearGradient id="ib" x1="0" x2="1" y1="0" y2="0">
              {STOPS.map((c, i) => (
                <Stop key={i} offset={i / (STOPS.length - 1)} stopColor={`rgb(${c.join(',')})`} />
              ))}
            </LinearGradient>
          </Defs>
          <Rect x={0} y={0} width="100%" height={8} rx={4} fill="url(#ib)" />
        </Svg>
        <Text style={{ color: C.dim, fontSize: 11 }}>{info.hi.toFixed(1)}°</Text>
      </View>
      <Text style={{ color: hot ? C.bad : C.dim, fontSize: 12, marginTop: 4 }}>
        Median {info.med.toFixed(1)} °C · max {info.hi.toFixed(1)} °C ({(info.hi - info.med).toFixed(1)} °C above median){hot ? ' · HOT SPOT' : ''}
      </Text>
    </View>
  );
}

function mulberry(seed: number) {
  return () => {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Real ESP32-CAM image when available; otherwise a rendered panel whose dust matches the simulated soiling. */
export function PhotoView({ photo }: { photo?: PhotoFrame }) {
  const dust = useMemo(() => {
    if (!photo || photo.uri) return [];
    const r = mulberry(photo.seed);
    const n = Math.round(photo.soiling * 900);
    return Array.from({ length: n }, () => ({ x: r() * 100, y: r() * 60, rad: 0.3 + r() * 1.4, o: 0.25 + r() * 0.45 }));
  }, [photo?.seed, photo?.uri, photo && Math.round(photo.soiling * 100)]);
  if (!photo) return <Placeholder text="Waiting for camera…" />;
  if (photo.uri) return <Image source={{ uri: photo.uri }} style={{ width: '100%', aspectRatio: 4 / 3, borderRadius: 10 }} resizeMode="cover" />;
  return (
    <View>
      <Svg width="100%" viewBox="0 0 100 60" style={{ aspectRatio: 100 / 60, borderRadius: 10 }}>
        <Defs>
          <LinearGradient id="glass" x1="0" y1="0" x2="1" y2="1">
            <Stop offset="0" stopColor="#1d3a78" />
            <Stop offset="0.5" stopColor="#13285a" />
            <Stop offset="1" stopColor="#0c1b40" />
          </LinearGradient>
        </Defs>
        <Rect x={0} y={0} width={100} height={60} fill="#c9ced6" />
        <Rect x={2} y={2} width={96} height={56} fill="url(#glass)" />
        <G>
          {Array.from({ length: 6 * 4 }, (_, i) => (
            <Rect key={i} x={3 + (i % 6) * 15.8} y={3 + Math.floor(i / 6) * 13.6} width={15} height={12.8} fill="none" stroke="#5e7fc4" strokeWidth={0.25} />
          ))}
        </G>
        <Rect x={2} y={2} width={96} height={20} fill="#ffffff" opacity={0.05} />
        {dust.map((d, i) => (
          <Circle key={i} cx={d.x} cy={d.y} r={d.rad} fill="#b49a6a" opacity={d.o} />
        ))}
      </Svg>
      <Text style={{ color: C.dim, fontSize: 11, marginTop: 4 }}>Simulated camera view · soiling {(photo.soiling * 100).toFixed(0)}%</Text>
    </View>
  );
}

function Placeholder({ text }: { text: string }) {
  return (
    <View style={{ aspectRatio: 4 / 3, backgroundColor: C.cardHi, borderRadius: 10, alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ color: C.dim }}>{text}</Text>
    </View>
  );
}
