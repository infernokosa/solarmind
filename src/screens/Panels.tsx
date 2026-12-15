import React, { useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useEngine } from '../engine';
import { PANEL } from '../pv';
import { C, statusColor } from '../theme';
import { Card, HealthRing, Legend, LineChart, Pill, Stat, s } from '../components/ui';
import { PhotoView, ThermalView } from '../components/imaging';
import type { PanelId } from '../types';
import { Cols, usePad } from '../layout';

const causeLabel: Record<string, string> = {
  none: 'No loss detected', soiling: 'Soiling (dust)', clouds: 'Low light / clouds', hotspot: 'Hot spot', temperature: 'High temperature',
  tilt: 'Tilt', sensor_fault: 'Sensor fault', uncertain: 'Unexplained loss',
};

export function Panels() {
  const [id, setId] = useState<PanelId>('B');
  const st = useEngine((x) => x);
  const a = st.analysis[id];
  const t = st.telemetry[id];
  const h = st.history[id];
  const pad = usePad();
  return (
    <ScrollView contentContainerStyle={pad}>
      <View style={{ flexDirection: 'row', backgroundColor: C.card, borderRadius: 12, padding: 4, marginBottom: 12, borderWidth: 1, borderColor: C.line }}>
        {(['A', 'B'] as PanelId[]).map((p) => (
          <Pressable key={p} onPress={() => setId(p)} style={{ flex: 1, paddingVertical: 9, borderRadius: 9, backgroundColor: id === p ? C.cardHi : 'transparent', alignItems: 'center' }}>
            <Text style={{ color: id === p ? C.text : C.dim, fontWeight: '700' }}>Panel {p} · {p === 'A' ? 'baseline' : 'cleanable'}</Text>
          </Pressable>
        ))}
      </View>

      <Cols items={[
      [0, <Card title="AI diagnosis" right={a ? <Pill text={causeLabel[a.lossCause]} color={a.lossCause === 'none' ? C.good : a.lossCause === 'clouds' ? C.info : C.warn} /> : null}>
        {a ? (
          <View style={{ flexDirection: 'row', gap: 14, alignItems: 'center' }}>
            <HealthRing value={a.health} color={statusColor(a.health)} size={80} />
            <View style={{ flex: 1, gap: 4 }}>
              {a.notes.map((n, i) => (
                <Text key={i} style={s.body}>{n}</Text>
              ))}
            </View>
          </View>
        ) : (
          <Text style={s.dim}>Waiting for data…</Text>
        )}
      </Card>],

      [0, st.settings.mode === 'simulator' || st.photo[id] ? (
        <Card title="Camera" right={<Text style={s.dim}>ESP32-CAM</Text>}>
          <PhotoView photo={st.photo[id]} />
        </Card>
      ) : null],

      [0, st.settings.mode === 'simulator' || st.thermal[id] ? (
        <Card title="Thermal camera" right={<Text style={s.dim}>MLX90640 · 32×24</Text>}>
          <ThermalView frame={st.thermal[id]} />
        </Card>
      ) : (
        <Card><Text style={s.dim}>This rig has no camera or thermal sensor (optional add-ons). Hot-spot detection needs the MLX90640.</Text></Card>
      )],

      [1, <Card title="Sensors">
        <View style={s.grid}>
          <Stat label="Power" value={a ? a.powerMeasured.toFixed(2) : '–'} unit="W" sub={a ? `expected ${a.powerExpected.toFixed(2)} W` : undefined} />
          <Stat label="Cell temp" value={a ? a.cellTemp.toFixed(1) : '–'} unit="°C" sub={t ? `module ${t.moduleTemp} °C` : undefined} />
          <Stat label="Dust" value={t ? t.dust.toFixed(0) : '–'} unit="µg/m³" sub={t?.dustSource === 'forecast' ? 'Open-Meteo' : undefined} />
          <Stat label="Hot spot Δ" value={a ? a.hotspotDelta.toFixed(1) : '–'} unit="°C" color={a && a.hotspotDelta > 10 ? C.bad : undefined} />
        </View>
      </Card>],

      [1, <Card title="Residual loss trend">
        <LineChart unit="%" yMin={-5} yMax={40} series={[{ values: h.map((x) => (x.r === null ? null : x.r * 100)), color: C.warn }]} />
        <Text style={[s.dim, { marginTop: 4 }]}>Evaluated only above {PANEL.irradianceThreshold} W/m². Above 8% for a sustained period, the agent looks for a cause.</Text>
      </Card>],

      [1, <Card title="Temperature and dust">
        <LineChart unit="" series={[{ values: h.map((x) => x.temp), color: C.bad }, { values: h.map((x) => x.dust / 4), color: '#b49a6a' }]} />
        <Legend items={[{ label: 'Module °C', color: C.bad }, { label: 'Dust (µg/m³ ÷ 4)', color: '#b49a6a' }]} />
      </Card>],
      ]} />
    </ScrollView>
  );
}
