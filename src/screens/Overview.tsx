import React, { useEffect, useRef } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { engine, useEngine } from '../engine';
import { C, statusColor } from '../theme';
import { Button, Card, HealthRing, Legend, LineChart, Pill, Stat, s } from '../components/ui';
import { ProposalCard } from '../components/ProposalCard';
import { OPTIMAL_TILT } from '../agent';
import { WEATHER_LIMITS } from '../tools/weather';
import { Cols, follow, toTop, useOnEnd, usePad } from '../layout';

const verdictText = {
  none: 'No maintenance needed',
  cleaning: 'Cleaning recommended',
  inspection: 'Inspection needed',
  urgent: 'Sensor fault: check hardware',
} as const;

export function Overview() {
  const st = useEngine((x) => x);
  const b = st.analysis.B;
  const a = st.analysis.A;
  const tB = st.telemetry.B;
  const statusB = st.status.B;
  const active = st.proposals.find((p) => p.status === 'pending' || p.status === 'executing');
  const hB = st.history.B;
  const hA = st.history.A;
  const busy = statusB?.state === 'cleaning' || statusB?.state === 'tilting';
  // The view follows an action: to the approval card after Clean now / Tilt, to the progress bar while the
  // brush or tilt runs, to the result while it is measured, then back to the top when it is finished.
  const scroller = useRef<any>(null);
  const cardRef = useRef<any>(null);
  const progressRef = useRef<any>(null);
  const asked = useRef(0);
  const pad = usePad();
  const request = (action: 'clean' | 'tilt', tilt?: number) => { asked.current = Date.now(); engine.requestManual(action, tilt); };
  useEffect(() => {
    if (!active) return;
    if (active.status === 'pending' && Date.now() - asked.current < 5000) follow(cardRef);
    if (active.status === 'executing') (busy ? follow(progressRef, 'center') : follow(cardRef));
  }, [active?.id, active?.status, busy]);
  useOnEnd(!!active && active.status === 'executing', () => toTop(scroller));

  return (
    <ScrollView ref={scroller} contentContainerStyle={pad}>
      <Cols items={[
      [0, st.safety.blocked && st.safety.reasons[0] !== 'Waiting for controller' ? (
        <Card style={{ borderColor: C.bad, backgroundColor: '#2a1218' }}>
          <Text style={[s.cardTitle, { color: C.bad }]}>Safe stop · motion blocked</Text>
          <Text style={s.body}>{st.safety.reasons.join(', ')}. The panel is held still until it is safe again.</Text>
          {st.safety.reasons.some((r) => r.startsWith('Wind gusts')) && st.weather?.source !== 'demo' ? (
            <Text style={[s.dim, { marginTop: 6 }]}>This is the real wind at {st.settings.site.name} right now, so the agent is right to block motion. To see the full clean / tilt flow anyway, choose Settings → Weather → Calm day (demo).</Text>
          ) : null}
          {statusB?.estop ? <View style={{ marginTop: 10 }}><Button title="Release emergency stop" color={C.bad} outline onPress={() => engine.resetEstop()} /></View> : null}
        </Card>
      ) : null],

      [0, <Card>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
          <HealthRing value={b?.health ?? 0} color={statusColor(b?.health ?? 0)} />
          <View style={{ flex: 1 }}>
            <Text style={s.dim}>Panel B · cleanable + tiltable</Text>
            <Text style={{ color: b && b.maintenance !== 'none' ? (b.maintenance === 'cleaning' ? C.warn : C.bad) : C.good, fontSize: 20, fontWeight: '800', marginVertical: 2 }}>
              {b ? verdictText[b.maintenance] : 'Waiting for data…'}
            </Text>
            {b ? <Text style={s.dim} numberOfLines={4}>{b.notes[0]}</Text> : null}
          </View>
        </View>
        {busy ? (
          <View ref={progressRef} style={{ marginTop: 12 }}>
            <Text style={{ color: C.info, fontWeight: '700' }}>{statusB!.state === 'cleaning' ? 'Brush cleaning in progress' : 'Tilting'} · {Math.round(statusB!.progress * 100)}%</Text>
            <View style={{ height: 6, backgroundColor: C.line, borderRadius: 3, marginTop: 6 }}>
              <View style={{ height: 6, width: `${statusB!.progress * 100}%`, backgroundColor: C.info, borderRadius: 3 }} />
            </View>
          </View>
        ) : null}
      </Card>],

      [0, active ? <View ref={cardRef}><ProposalCard p={active} compact /></View> : null],

      [1, <Card title="Live readings · Panel B" right={tB ? (Date.now() - tB.ts > 6000 ? <Pill text={`last seen ${Math.round((Date.now() - tB.ts) / 1000)}s ago`} color={C.bad} /> : <Pill text={tB.source} color={tB.source === 'measured' ? C.good : C.info} />) : null}>
        <View style={s.grid}>
          <Stat label="Power" value={b ? b.powerMeasured.toFixed(2) : '–'} unit="W" sub={b ? `expected ${b.powerExpected.toFixed(2)} W` : undefined} />
          <Stat label="Residual loss" value={b?.residualLoss != null ? (b.residualLoss * 100).toFixed(1) : '–'} unit="%" color={b?.residualLoss != null && b.residualLoss > 0.08 ? C.warn : undefined} sub="1 − P / P expected" />
          <Stat label="Voltage" value={tB ? tB.voltage.toFixed(2) : '–'} unit="V" />
          <Stat label="Current" value={tB ? tB.current.toFixed(3) : '–'} unit="A" />
          <Stat label="Panel temp" value={tB ? tB.moduleTemp.toFixed(1) : '–'} unit="°C" sub={tB ? `air ${tB.ambientTemp.toFixed(1)} °C` : undefined} />
          <Stat label="Dust" value={tB ? tB.dust.toFixed(0) : '–'} unit="µg/m³" color={b?.dustLevel === 'high' ? C.bad : b?.dustLevel === 'moderate' ? C.warn : undefined} sub={b ? `${b.dustLevel}${tB?.dustSource === 'forecast' ? ' · Open-Meteo' : ''}` : undefined} />
          <Stat label="Irradiance" value={tB ? tB.irradiance.toFixed(0) : '–'} unit="W/m²" sub={st.settings.mode === 'simulator' ? 'lab lamp (sim)' : undefined} />
          <Stat label="Tilt" value={tB ? tB.tilt.toFixed(0) : '–'} unit="°" sub={`optimum ${OPTIMAL_TILT}°`} />
        </View>
      </Card>],

      [1, <Card title={`Weather · ${st.settings.site.name}`} right={<Pill text={st.weather ? (st.weather.source === 'demo' ? 'Demo weather' : (st.weather.model === 'NOAA GFS' ? 'NOAA GFS · Open-Meteo' : 'Open-Meteo live')) : st.weatherError ? 'offline' : 'loading'} color={st.weather ? (st.weather.source === 'demo' ? C.warn : C.good) : st.weatherError ? C.bad : C.dim} />}>
        {st.weather ? (
          <>
            <View style={s.grid}>
              <Stat label="Air" value={st.weather.now.tempC.toFixed(0)} unit="°C" sub={`cloud ${st.weather.now.cloudPct.toFixed(0)} %`} />
              <Stat label="Gusts" value={st.weather.now.gustKmh.toFixed(0)} unit="km/h" color={st.weather.now.gustKmh > WEATHER_LIMITS.maxGustKmhForMotion ? C.bad : undefined} sub={`limit ${WEATHER_LIMITS.maxGustKmhForMotion}`} />
              <Stat label="Rain next 12 h" value={st.weather.next12h.maxRainProbPct.toFixed(0)} unit="%" sub={st.weather.next12h.rainHoursAhead !== null ? `likely in ~${st.weather.next12h.rainHoursAhead} h` : st.weather.next12h.maxRainProbPct >= 30 ? 'possible, below 60 %' : 'not expected'} />
              <Stat label="Dust (site)" value={st.weather.now.dustUgm3 !== null ? st.weather.now.dustUgm3.toFixed(0) : '–'} unit="µg/m³" sub={st.weather.next12h.maxDustUgm3 !== null ? `peak ${st.weather.next12h.maxDustUgm3.toFixed(0)} in ~${st.weather.next12h.dustPeakHoursAhead} h` : undefined} />
            </View>
            <Text style={[s.dim, { marginTop: 6 }]}>{st.settings.useWeather ? 'Used in decisions: no cleaning just before rain or a dust peak, no motion in strong gusts.' : 'Shown only: turned off in Settings.'} Updated {new Date(st.weather.fetchedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.</Text>
          </>
        ) : (
          <Text style={s.dim}>{st.weatherError ? `Could not reach Open-Meteo (${st.weatherError}). The agent decides without the forecast.` : 'Fetching the forecast…'}</Text>
        )}
        <View style={{ marginTop: 8 }}><Button title="Refresh forecast" outline onPress={() => engine.refreshWeather().catch(() => {})} /></View>
      </Card>],

      [0, <Card title="Power, last 2 minutes">
        <LineChart unit=" W" yMin={0} series={[
          { values: hA.map((x) => x.p), color: C.A },
          { values: hB.map((x) => x.p), color: C.B },
          { values: hB.map((x) => x.pExp), color: C.good, dashed: true },
        ]} />
        <Legend items={[{ label: 'Panel A (baseline)', color: C.A }, { label: 'Panel B', color: C.B }, { label: 'B expected if clean', color: C.good, dashed: true }]} />
        {a ? <Text style={[s.dim, { marginTop: 6 }]}>Baseline Panel A: health {a.health}/100, residual loss {a.residualLoss != null ? (a.residualLoss * 100).toFixed(1) + '%' : '–'}.</Text> : null}
      </Card>],

      [0, <Card title="Controls">
        <Text style={[s.dim, { marginBottom: 10 }]}>Manual actions still go through the agent's safety checks and need your approval.</Text>
        <View style={s.row}>
          <Button title="Clean now" onPress={() => request('clean')} disabled={st.safety.blocked || busy} />
          <Button title={`Tilt to ${OPTIMAL_TILT}°`} outline onPress={() => request('tilt', OPTIMAL_TILT)} disabled={st.safety.blocked || busy} />
        </View>
        <View style={{ marginTop: 10 }}>
          <Button big title="EMERGENCY STOP" color={C.bad} onPress={() => engine.emergencyStop()} />
        </View>
      </Card>],
      ]} />
    </ScrollView>
  );
}
