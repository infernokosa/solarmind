import React, { useEffect, useState } from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { WEATHER_MODES } from '../tools/weather';
import { engine, useEngine, type Settings as AppSettings } from '../engine';
import { C } from '../theme';
import { Button, Card, s } from '../components/ui';
import type { Scenario } from '../types';

const SCENARIOS: { id: Scenario; label: string; hint: string }[] = [
  { id: 'normal', label: 'Normal day', hint: 'Clear sky, light dust build-up' },
  { id: 'dusty', label: 'Dust storm', hint: 'High dust; agent should propose cleaning (unless rain is forecast)' },
  { id: 'cloudy', label: 'Clouds', hint: 'Output drops but no action is needed' },
  { id: 'hotspot', label: 'Hot spot', hint: 'Thermal camera finds a hot cell; inspect, not clean' },
  { id: 'sensor_fault', label: 'Sensor fault', hint: 'Invalid readings; motion blocked' },
  { id: 'link_loss', label: 'Link lost', hint: 'ESP32 goes silent; safe stop' },
];

function Field({ label, value, onChange, secure, numeric }: { label: string; value: string; onChange: (v: string) => void; secure?: boolean; numeric?: boolean }) {
  return (
    <View style={{ marginBottom: 10 }}>
      <Text style={[s.dim, { marginBottom: 4 }]}>{label}</Text>
      <TextInput value={value} onChangeText={onChange} secureTextEntry={secure} autoCapitalize="none" autoCorrect={false} keyboardType={numeric ? 'decimal-pad' : 'default'}
        style={{ color: C.text, backgroundColor: C.cardHi, borderRadius: 10, padding: 10, fontSize: 14 }} placeholderTextColor={C.dim} />
    </View>
  );
}

const num = (v: string, d: number) => {
  const n = parseFloat(v.replace(',', '.'));
  return Number.isFinite(n) ? n : d;
};

function Toggle({ value, onChange, label }: { value: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <Pressable onPress={() => onChange(!value)} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, marginBottom: 10 }}>
      <View style={{ width: 40, height: 22, borderRadius: 11, backgroundColor: value ? C.good : C.line, padding: 2, alignItems: value ? 'flex-end' : 'flex-start' }}>
        <View style={{ width: 18, height: 18, borderRadius: 9, backgroundColor: '#fff' }} />
      </View>
      <Text style={[s.body, { flex: 1 }]}>{label}</Text>
    </Pressable>
  );
}

const SOURCES: { mode: AppSettings['mode']; source?: 'mokxi' | 'wokwi' | 'real'; label: string; hint: string }[] = [
  { mode: 'simulator', label: 'Built-in demo', hint: 'Simulated rig inside the app, with demo scenarios. Works offline.' },
  { mode: 'cloud', source: 'mokxi', label: 'Mokxi ESP32 (simulated)', hint: 'Only works while the team runs the ESP32 sketch on app.mokxi.com; otherwise it shows offline.' },
  { mode: 'cloud', source: 'wokwi', label: 'Wokwi ESP32 (simulated)', hint: 'Only works while the ESP32 sketch runs on wokwi.com; otherwise it shows offline.' },
  { mode: 'cloud', source: 'real', label: 'Physical ESP32 rig (not built for this prototype)', hint: 'For a future rig with real panels (same code as Wokwi). There is no physical rig online.' },
  { mode: 'mqtt', label: 'MQTT broker (advanced, future rig)', hint: 'Older path through HiveMQ for a future physical rig.' },
];

function useDevices() {
  const [d, setD] = useState<any>(null);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const url = engine.serverUrl();
      if (!url) return;
      try {
        const r = await fetch(`${url.replace(/\/+$/, '')}/api/devices`);
        if (r.ok && alive) setD(await r.json());
      } catch {}
    };
    load();
    const t = setInterval(load, 5000);
    return () => { alive = false; clearInterval(t); };
  }, []);
  return d;
}

export function Settings() {
  const st = useEngine((x) => x);
  const devices = useDevices();
  const [draft, setDraft] = useState<AppSettings>(st.settings);
  const [showHw, setShowHw] = useState(st.settings.mode !== 'simulator');
  const [saved, setSaved] = useState('');
  // Number fields are kept as text while typing.
  const [nums, setNums] = useState({
    lat: String(st.settings.site.lat), lon: String(st.settings.site.lon),
    ratedW: String(st.settings.rig.ratedW), cleanWh: String(st.settings.rig.cleanEnergyWh), irr: String(st.settings.rig.irradianceThreshold),
  });
  const apply = () => {
    const next: AppSettings = {
      ...draft,
      weatherMode: engine.state.settings.weatherMode, // changed live by the Weather card
      plannerUrl: draft.plannerUrl.trim(),
      mqtt: { ...draft.mqtt, url: draft.mqtt.url.trim(), prefix: draft.mqtt.prefix.trim().replace(/\/+$/, '') || 'solarmind' },
      site: { ...draft.site, lat: num(nums.lat, draft.site.lat), lon: num(nums.lon, draft.site.lon) },
      rig: { ...draft.rig, ratedW: num(nums.ratedW, draft.rig.ratedW), cleanEnergyWh: num(nums.cleanWh, draft.rig.cleanEnergyWh), irradianceThreshold: num(nums.irr, draft.rig.irradianceThreshold) },
    };
    engine.updateSettings(next);
    setDraft(next);
    engine.start();
    setSaved('Saved on this device and reconnected.');
  };
  const wsOk = /^wss?:\/\//.test(draft.mqtt.url.trim());
  return (
    <ScrollView contentContainerStyle={{ padding: 14, paddingBottom: 30 }}>
      {st.settings.mode === 'simulator' ? (
        <Card title="Demo scenarios">
          <Text style={[s.dim, { marginBottom: 8 }]}>Inject conditions into the simulated rig to show how the agent reacts. Weather comes from the Weather card below (live or demo).</Text>
          {SCENARIOS.map((x) => (
            <Pressable key={x.id} onPress={() => engine.setScenario(x.id)}
              style={{ padding: 10, borderRadius: 10, marginBottom: 6, borderWidth: 1, borderColor: st.scenario === x.id ? C.sun : C.line, backgroundColor: st.scenario === x.id ? C.sun + '18' : 'transparent' }}>
              <Text style={{ color: st.scenario === x.id ? C.sun : C.text, fontWeight: '700' }}>{x.label}</Text>
              <Text style={s.dim}>{x.hint}</Text>
            </Pressable>
          ))}
        </Card>
      ) : null}

      <Card title="Weather">
        <Text style={[s.dim, { marginBottom: 8 }]}>Live uses the real Open-Meteo forecast. For a video or a demo you can pick a labelled demo weather, so real wind or rain does not block the flow you want to show. The agent and the planner are told when the weather is a demo.</Text>
        {WEATHER_MODES.map((x) => (
          <Pressable key={x.id} onPress={() => engine.updateSettings({ weatherMode: x.id })}
            style={{ padding: 10, borderRadius: 10, marginBottom: 6, borderWidth: 1, borderColor: st.settings.weatherMode === x.id ? C.sun : C.line, backgroundColor: st.settings.weatherMode === x.id ? C.sun + '18' : 'transparent' }}>
            <Text style={{ color: st.settings.weatherMode === x.id ? C.sun : C.text, fontWeight: '700' }}>{x.label}</Text>
            <Text style={s.dim}>{x.hint}</Text>
          </Pressable>
        ))}
      </Card>

      <Card title="Data source">
        <Text style={[s.dim, { marginBottom: 8 }]}>This prototype runs on the built-in demo rig (simulated, labelled so). The weather (NOAA GFS via Open-Meteo), NASA POWER and the Qwen 3 planner are live.</Text>
        {SOURCES.filter((o, i) => i === 0 || showHw).map((o, i) => {
          const on = draft.mode === o.mode && (o.mode !== 'cloud' || draft.cloudSource === o.source);
          return (
            <React.Fragment key={o.label}>
            {i === 1 ? <Text style={[s.cardTitle, { marginTop: 10, marginBottom: 6 }]}>Future hardware link (coded, not used in this prototype)</Text> : null}
            <Pressable key={o.label} onPress={() => setDraft({ ...draft, mode: o.mode, cloudSource: o.source ?? draft.cloudSource })}
              style={{ padding: 10, borderRadius: 10, marginBottom: 6, borderWidth: 1, borderColor: on ? C.sun : C.line, backgroundColor: on ? C.sun + '18' : 'transparent' }}>
              <Text style={{ color: on ? C.sun : C.text, fontWeight: '700' }}>{o.label}</Text>
              <Text style={s.dim}>{o.hint}</Text>
            </Pressable>
            </React.Fragment>
          );
        })}
        <Pressable onPress={() => setShowHw(!showHw)} style={{ paddingVertical: 8 }}>
          <Text style={[s.dim, { color: C.info }]}>{showHw ? 'Hide the future hardware link ▲' : 'Show the future hardware link (ESP32 code, not used in this prototype) ▼'}</Text>
        </Pressable>
        {draft.mode === 'cloud' ? (
          <Text style={[s.dim, { marginTop: 4 }]}>
            Uses the SolarMind server below{!draft.plannerUrl.trim() && engine.serverUrl() ? ` (now: ${engine.serverUrl()})` : ''}. The ESP32 sketch must have SOURCE = "{draft.cloudSource}" and the same server address.
          </Text>
        ) : null}
        {devices && showHw ? (
          <Text style={[s.dim, { marginTop: 6 }]}>
            Mokxi ESP32: {devices.mokxi?.online ? 'online' : devices.mokxi?.lastSeen ? `last seen ${Math.round((Date.now() - devices.mokxi.lastSeen) / 1000)} s ago` : 'never seen'} · Wokwi ESP32: {devices.wokwi?.online ? 'online' : devices.wokwi?.lastSeen ? `last seen ${Math.round((Date.now() - devices.wokwi.lastSeen) / 1000)} s ago` : 'never seen'} · Real ESP32: {devices.real?.online ? 'online' : devices.real?.lastSeen ? `last seen ${Math.round((Date.now() - devices.real.lastSeen) / 1000)} s ago` : 'never seen'}
          </Text>
        ) : null}
        {draft.mode === 'mqtt' || (draft.mode === 'cloud' && draft.cloudSource === 'real') ? (
          <>
            {draft.mode === 'mqtt' ? (<>
            <Field label="Broker WebSocket URL" value={draft.mqtt.url} onChange={(v) => setDraft({ ...draft, mqtt: { ...draft.mqtt, url: v } })} />
            {!wsOk ? <Text style={[s.dim, { color: C.bad, marginTop: -6, marginBottom: 8 }]}>Must start with wss:// (or ws:// on a local network).</Text> : null}
            <Field label="Topic prefix (same as PREFIX in the ESP32 sketch)" value={draft.mqtt.prefix} onChange={(v) => setDraft({ ...draft, mqtt: { ...draft.mqtt, prefix: v } })} />
            <Field label="Username (HiveMQ Cloud credentials; empty for the public test broker)" value={draft.mqtt.username ?? ''} onChange={(v) => setDraft({ ...draft, mqtt: { ...draft.mqtt, username: v } })} />
            <Field label="Password" secure value={draft.mqtt.password ?? ''} onChange={(v) => setDraft({ ...draft, mqtt: { ...draft.mqtt, password: v } })} />
            <Text style={s.dim}>HiveMQ Cloud: wss://&lt;cluster&gt;.s1.eu.hivemq.cloud:8884/mqtt. Public test broker: wss://broker.hivemq.com:8884/mqtt (anyone can read it, so use an unusual prefix).</Text>
            <View style={{ height: 1, backgroundColor: C.line, marginVertical: 12 }} />
            </>) : null}
            <Text style={[s.cardTitle, { marginBottom: 8 }]}>Hardware rig</Text>
            <Field numeric label="Panel rated power (W, from the label)" value={nums.ratedW} onChange={(v) => setNums({ ...nums, ratedW: v })} />
            <Field numeric label="Energy per cleaning pass (Wh; servo wiper ≈ 0.05)" value={nums.cleanWh} onChange={(v) => setNums({ ...nums, cleanWh: v })} />
            <Field numeric label="Minimum light to judge losses (W/m²; use ~100 under a lamp)" value={nums.irr} onChange={(v) => setNums({ ...nums, irr: v })} />
          </>
        ) : null}
      </Card>

      <Card title="Site (for the Open-Meteo forecast)">
        <Field label="Name" value={draft.site.name} onChange={(v) => setDraft({ ...draft, site: { ...draft.site, name: v } })} />
        <View style={s.row}>
          <View style={{ flex: 1 }}><Field numeric label="Latitude" value={nums.lat} onChange={(v) => setNums({ ...nums, lat: v })} /></View>
          <View style={{ flex: 1 }}><Field numeric label="Longitude" value={nums.lon} onChange={(v) => setNums({ ...nums, lon: v })} /></View>
        </View>
        <Toggle value={draft.useWeather} onChange={(v) => setDraft({ ...draft, useWeather: v })} label="Use the forecast in decisions (skip cleaning before rain, block motion in strong gusts)" />
      </Card>

      <Card title="SolarMind server (AI agent + ESP32 link)">
        <Field label="Server URL, e.g. https://solarmind-planner.<you>.workers.dev (empty on the website: it uses its own server)" value={draft.plannerUrl} onChange={(v) => setDraft({ ...draft, plannerUrl: v })} />
        <Field label="App token (APP_TOKEN on the server)" secure value={draft.plannerToken} onChange={(v) => setDraft({ ...draft, plannerToken: v })} />
        <Text style={s.dim}>The AI model key stays on the server (see server/README.md). Leave empty in the phone app to use the built-in planner (and the built-in simulator). Safety checks always run in the app and on the ESP32, never in the model.</Text>
      </Card>

      <Button big title="Save and reconnect" onPress={apply} />
      {saved ? <Text style={[s.dim, { textAlign: 'center', marginTop: 8, color: C.good }]}>{saved}</Text> : null}
      <Text style={[s.dim, { textAlign: 'center', marginTop: 16 }]}>SolarMind prototype · RoboCraft 2.0.0 Green Economy & Energy</Text>
    </ScrollView>
  );
}
