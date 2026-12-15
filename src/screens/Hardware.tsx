import React, { useEffect, useRef, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { engine, useEngine } from '../engine';
import { isValid } from '../agent';
import { PANEL } from '../pv';
import { C } from '../theme';
import { Button, Card, Pill, s } from '../components/ui';
import { ProposalCard } from '../components/ProposalCard';
import type { PanelId } from '../types';
import { Cols, follow, toTop, useOnEnd, usePad } from '../layout';

function useTick(ms = 1000) {
  const [, set] = useState(0);
  useEffect(() => {
    const t = setInterval(() => set((x) => x + 1), ms);
    return () => clearInterval(t);
  }, [ms]);
}

const age = (ts?: number) => (ts ? Math.round((Date.now() - ts) / 1000) : null);

function Check({ ok, label, hint }: { ok: boolean | null; label: string; hint?: string }) {
  const color = ok === null ? C.dim : ok ? C.good : C.bad;
  return (
    <View style={{ flexDirection: 'row', gap: 10, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: C.line }}>
      <Text style={{ color, fontWeight: '900', width: 18 }}>{ok === null ? '–' : ok ? '✓' : '✗'}</Text>
      <View style={{ flex: 1 }}>
        <Text style={{ color: C.text, fontSize: 13 }}>{label}</Text>
        {hint && ok === false ? <Text style={{ color: C.dim, fontSize: 11, marginTop: 2 }}>{hint}</Text> : null}
      </View>
    </View>
  );
}

export function Hardware() {
  useTick();
  const st = useEngine((x) => x);
  const [calMsg, setCalMsg] = useState('');
  const cloud = st.settings.mode === 'cloud';
  const mqtt = st.settings.mode !== 'simulator';
  const d = st.diag;
  const tA = st.telemetry.A, tB = st.telemetry.B;
  const lastTelRaw = d.raw.find((r) => r.topic.endsWith('/B/telemetry'));
  let espClock: boolean | null = null;
  if (lastTelRaw) {
    try {
      const j = JSON.parse(lastTelRaw.payload);
      espClock = typeof j.ts === 'number' && Math.abs(j.ts - lastTelRaw.ts) < 30_000;
    } catch {
      espClock = false;
    }
  }
  const fresh = (k: string) => (d.lastAt[k] ? Date.now() - d.lastAt[k]! < 5000 : false);
  const active = st.proposals.find((p) => p.status === 'pending' || p.status === 'executing');
  const busy = st.status.B?.state === 'cleaning' || st.status.B?.state === 'tilting';
  // A motion test: keep its approval card in view while it runs, then back to the top.
  const pad = usePad();
  const scroller = useRef<any>(null);
  const motion = useRef<any>(null);
  useEffect(() => { if (active) follow(motion); }, [active?.id, active?.status]);
  useOnEnd(!!active && active.status === 'executing', () => toTop(scroller));

  return (
    <ScrollView ref={scroller} contentContainerStyle={pad}>
      <Cols items={[
      [0, !mqtt ? (
        <Card style={{ borderColor: C.info }}>
          <Text style={[s.cardTitle, { color: C.info }]}>Future hardware link (not used in this prototype)</Text>
          <Text style={s.body}>The demo runs on the built-in simulated rig, so the values and checks below come from the simulator (labelled simulated). This is the bring-up page for an ESP32 (on Mokxi, or a future rig with real panels): the ESP32 code is written, but a physical rig was not built or fully tested for this prototype.</Text>
        </Card>
      ) : null],

      [0, <Card title="Bring-up checklist" right={<Pill text={`${d.messages} msgs`} color={C.dim} />}>
        {cloud ? (
          <Check ok={st.link === 'online'} label={`ESP32 (${st.settings.cloudSource}) reaching the server · ${engine.serverUrl() || 'no server set'}`} hint={`${st.linkDetail ?? ''}. Is the simulation running (Mokxi: Real internet on in the Cloud panel)? Does the sketch have SERVER_URL = this address and SOURCE = "${st.settings.cloudSource}"? Look at the Serial Monitor.`} />
        ) : (
          <Check ok={mqtt ? st.link === 'online' : null} label={`Broker connected${mqtt ? ` · ${st.settings.mqtt.url}` : ''}`} hint={st.linkDetail ? `Error: ${st.linkDetail}. Check the URL (wss://…:8884/mqtt), username and password.` : 'Check the URL, username and password.'} />
        )}
        <Check ok={mqtt ? fresh('A/telemetry') : null} label={`Panel A telemetry${d.lastAt['A/telemetry'] ? ` · ${age(d.lastAt['A/telemetry'])} s ago` : ''}`} hint={`Nothing on ${st.settings.mqtt.prefix}/A/telemetry. Is the ESP32 on WiFi and is PREFIX the same in the sketch? Open the Serial Monitor at 115200.`} />
        <Check ok={mqtt ? fresh('B/telemetry') : null} label={`Panel B telemetry${d.lastAt['B/telemetry'] ? ` · ${age(d.lastAt['B/telemetry'])} s ago` : ''}`} hint="Same as above for Panel B." />
        <Check ok={tA && tB ? isValid(tA) && isValid(tB) : null} label="Readings inside physical limits" hint="A sensor returns impossible values: check the INA219 wiring (VIN+ to panel +, VIN- to the load) and the DS18B20 4.7 kΩ pull-up." />
        <Check ok={tB ? tB.irradiance >= PANEL.irradianceThreshold : null} label={`Enough light to judge losses (≥ ${PANEL.irradianceThreshold} W/m²)${tB ? ` · now ${tB.irradiance.toFixed(0)}` : ''}`} hint="Move the rig into sun or closer to the lamp, or lower the threshold in Settings → Hardware rig." />
        <Check ok={mqtt ? !!d.lastAt['B/status'] : null} label="Controller status received" hint="The sketch publishes B/status on connect. If missing, it is not subscribed or not connected." />
        <Check ok={mqtt && !cloud ? espClock : null} label="ESP32 clock synced (NTP)" hint="Without NTP time the ESP32 refuses every command (it cannot check approval expiry). Check the WiFi has internet." />
        <Check ok={mqtt ? d.retainedEstop !== true : null} label="Emergency stop released" hint="A stop is latched on the broker. Press Release below." />
      </Card>],

      [0, <Card title="Live values">
        {(['A', 'B'] as PanelId[]).map((id) => {
          const t = st.telemetry[id], a = st.analysis[id];
          return (
            <View key={id} style={{ marginBottom: 8 }}>
              <Text style={{ color: id === 'A' ? C.A : C.B, fontWeight: '800' }}>Panel {id} {id === 'A' ? '(baseline)' : '(brush + tilt)'} · calib ×{st.settings.calib[id].toFixed(3)}</Text>
              <Text style={s.dim}>
                {t && a
                  ? `${t.voltage.toFixed(2)} V · ${(t.current * 1000).toFixed(0)} mA · ${a.powerMeasured.toFixed(3)} W of ${a.powerExpected.toFixed(3)} W expected · ${t.irradiance.toFixed(0)} W/m² · ${t.moduleTemp.toFixed(1)} °C · tilt ${t.tilt.toFixed(0)}° · dust ${t.dust.toFixed(0)} (${t.dustSource ?? 'sensor'})`
                  : 'no data'}
              </Text>
            </View>
          );
        })}
        <Text style={[s.dim, { marginTop: 4 }]}>Controller: {st.status.B ? `${st.status.B.state}${st.status.B.reason ? ` (${st.status.B.reason})` : ''}` : 'unknown'}</Text>
        {d.lastReject ? <Text style={[s.dim, { color: C.bad }]}>Last refusal {age(d.lastReject.ts)} s ago: {d.lastReject.reason}</Text> : null}
      </Card>],

      [1, <Card title="Calibrate (both panels clean)">
        <Text style={[s.dim, { marginBottom: 8 }]}>The light sensor and load resistor are not exact. With both panels freshly wiped and in steady light for 15 s, press Calibrate: the app learns each panel's measured/expected ratio so that "residual loss" starts at about 0 %.</Text>
        <View style={s.row}>
          <Button title="Calibrate now" onPress={() => setCalMsg(engine.calibrate())} disabled={!tA || !tB} />
          <Button title="Reset" outline color={C.dim} onPress={() => { engine.resetCalibration(); setCalMsg('Reset to 1.0'); }} />
        </View>
        {calMsg ? <Text style={[s.dim, { marginTop: 8, color: C.good }]}>{calMsg}</Text> : null}
      </Card>],

      [1, <Card title="Motion test">
        <Text style={[s.dim, { marginBottom: 8 }]}>Each test goes through the normal approval and the ESP32's own checks. Keep a hand near the emergency stop.</Text>
        <View style={[s.row, { flexWrap: 'wrap' }]}>
          <Button title="Test clean" onPress={() => engine.requestManual('clean')} disabled={busy || !!active} />
          {[15, 28, 40].map((a) => (
            <Button key={a} title={`Tilt ${a}°`} outline onPress={() => engine.requestManual('tilt', a)} disabled={busy || !!active} />
          ))}
        </View>
        {active ? <View ref={motion} style={{ marginTop: 10 }}><ProposalCard p={active} compact /></View> : null}
        <View style={[s.row, { marginTop: 10 }]}>
          <Button title="EMERGENCY STOP" color={C.bad} onPress={() => engine.emergencyStop()} />
          <Button title="Release stop" outline color={C.bad} onPress={() => engine.resetEstop()} />
        </View>
      </Card>],

      [1, <Card title={cloud ? 'Raw readings from the server (newest first)' : 'Raw MQTT messages (newest first)'}>
        {d.raw.length === 0 ? <Text style={s.dim}>Nothing received yet.</Text> : null}
        {d.raw.slice(0, 20).map((r, i) => (
          <View key={i} style={{ paddingVertical: 4, borderBottomWidth: 1, borderBottomColor: C.line }}>
            <Text style={{ color: C.info, fontSize: 11 }}>{new Date(r.ts).toLocaleTimeString()} · {r.topic}</Text>
            <Text style={{ color: C.dim, fontSize: 11, fontFamily: 'monospace' }} numberOfLines={3}>{r.payload}</Text>
          </View>
        ))}
      </Card>],
      ]} />
    </ScrollView>
  );
}
