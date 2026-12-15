import React, { useEffect, useState } from 'react';
import { Platform, Pressable, ScrollView, Text, View } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import Svg, { Circle, Path } from 'react-native-svg';
import { engine, useEngine } from './src/engine';
import { C } from './src/theme';
import { Pill } from './src/components/ui';
import { Overview } from './src/screens/Overview';
import { Panels } from './src/screens/Panels';
import { Agent } from './src/screens/Agent';
import { Settings } from './src/screens/Settings';

// Web on phones: size the app to the part of the screen that is really visible (100dvh), so the
// browser's own address/tool bars (Safari, Chrome, in-app browsers) never cover the bottom tab bar.
if (Platform.OS === 'web' && typeof document !== 'undefined') {
  const st = document.createElement('style');
  st.textContent = 'html,body,#root{height:100%;height:100dvh;}body{position:fixed;inset:0;width:100%;overscroll-behavior:none;}';
  document.head.appendChild(st);
  document.querySelector('meta[name=viewport]')?.setAttribute('content', 'width=device-width, initial-scale=1, viewport-fit=cover');
}
import { Hardware } from './src/screens/Hardware';
import { Test } from './src/screens/Test';
import { Plant } from './src/screens/Plant';
import { nav } from './src/nav';
import { useWide } from './src/layout';

const TABS = [
  { id: 'agent', label: 'Ask AI', C: Agent },
  { id: 'home', label: 'Overview', C: Overview },
  { id: 'panels', label: 'Panels', C: Panels },
  { id: 'test', label: 'Test', C: Test },
  { id: 'plant', label: '60 panels', C: Plant },
  { id: 'hw', label: 'Hardware', C: Hardware },
  { id: 'settings', label: 'Settings', C: Settings },
] as const;

function Logo() {
  return (
    <Svg width={30} height={30} viewBox="0 0 30 30">
      <Circle cx={15} cy={15} r={6} fill={C.sun} />
      {Array.from({ length: 8 }, (_, i) => {
        const a = (i * Math.PI) / 4;
        return <Path key={i} d={`M${15 + Math.cos(a) * 9},${15 + Math.sin(a) * 9} L${15 + Math.cos(a) * 13},${15 + Math.sin(a) * 13}`} stroke={C.sun} strokeWidth={2.2} strokeLinecap="round" />;
      })}
    </Svg>
  );
}

function Shell() {
  const [tab, setTab] = useState<(typeof TABS)[number]['id']>('agent');
  const link = useEngine((s) => s.link);
  const mode = useEngine((s) => s.settings.mode);
  const cloudSource = useEngine((s) => s.settings.cloudSource);
  const pending = useEngine((s) => s.proposals.filter((p) => p.status === 'pending').length);
  useEffect(() => nav.onChange((t) => setTab(t as any)), []);
  useEffect(() => {
    engine.boot();
    return () => engine.stop();
  }, []);
  const loaded = useEngine((s) => s.settingsLoaded);
  const Screen = TABS.find((t) => t.id === tab)!.C;
  const wide = useWide();
  const label = (t: (typeof TABS)[number]) => `${t.label}${t.id === 'agent' && pending ? ` (${pending})` : ''}`;
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: C.bg }} edges={['top', 'bottom']}>
      <StatusBar style="light" />
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: wide ? 22 : 16, paddingVertical: 10, gap: 10, borderBottomWidth: 1, borderBottomColor: C.line, backgroundColor: wide ? C.card : undefined }}>
        <Logo />
        <Text style={{ color: C.text, fontSize: 21, fontWeight: '800', flex: 1 }}>
          Solar<Text style={{ color: C.sun }}>Mind</Text>
        </Text>
        <Pill text={`${link === 'online' ? '●' : '○'} ${mode === 'simulator' ? 'Demo' : mode === 'cloud' ? (cloudSource === 'real' ? 'Real rig' : 'Mokxi (sim)') : 'MQTT'}${link === 'online' ? '' : link === 'connecting' ? ' · connecting' : ' · offline'}`} color={link === 'online' ? C.good : link === 'connecting' ? C.warn : C.bad} />
      </View>
      {wide ? (
        // Desktop: menu on the left, wide content area.
        <View style={{ flex: 1, flexDirection: 'row' }}>
          <View style={{ width: 200, borderRightWidth: 1, borderRightColor: C.line, backgroundColor: C.card, paddingVertical: 12, paddingHorizontal: 10, gap: 4 }}>
            {TABS.map((t) => (
              <Pressable key={t.id} onPress={() => setTab(t.id)}
                style={({ hovered }: any) => ({ paddingVertical: 11, paddingHorizontal: 12, borderRadius: 10, borderLeftWidth: 3, borderLeftColor: tab === t.id ? C.sun : 'transparent', backgroundColor: tab === t.id ? C.cardHi : hovered ? C.cardHi + '99' : 'transparent' })}>
                <Text numberOfLines={1} style={{ color: tab === t.id ? C.sun : C.text, fontWeight: '700', fontSize: 14 }}>{label(t)}</Text>
              </Pressable>
            ))}
          </View>
          <View style={{ flex: 1, alignItems: 'center' }}>
            <View style={{ flex: 1, width: '100%', maxWidth: 1240 }}>
              {loaded ? <Screen key={tab} /> : null}
            </View>
          </View>
        </View>
      ) : (
        <>
          <View style={{ flex: 1, width: '100%', maxWidth: 560, alignSelf: 'center' }}>
            {loaded ? <Screen key={tab} /> : null}
          </View>
          <View style={{ borderTopWidth: 1, borderTopColor: C.line, backgroundColor: C.card }}>
            <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ flexGrow: 1 }}>
              {TABS.map((t) => (
                <Pressable key={t.id} onPress={() => setTab(t.id)} style={{ flexGrow: 1, minWidth: 48, alignItems: 'center', paddingVertical: 12, paddingHorizontal: 3 }}>
                  <Text numberOfLines={1} style={{ color: tab === t.id ? C.sun : C.dim, fontWeight: '700', fontSize: 11 }}>
                    {label(t)}
                  </Text>
                </Pressable>
              ))}
            </ScrollView>
          </View>
        </>
      )}
    </SafeAreaView>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Shell />
    </SafeAreaProvider>
  );
}
