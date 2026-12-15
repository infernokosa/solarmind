import React, { useEffect, useRef } from 'react';
import { Platform, useWindowDimensions, View } from 'react-native';

/** Screens at least this wide get the desktop layout (side menu, two columns). Phones keep the one-column layout. */
export const WIDE_MIN = 900;
export function useWide() {
  return useWindowDimensions().width >= WIDE_MIN;
}
/** Padding around a screen's content. */
export const usePad = () => (useWide() ? { padding: 22, paddingBottom: 40 } : { padding: 14, paddingBottom: 30 });

type Item = [col: 0 | 1, node: React.ReactNode];
/**
 * Two columns on a wide screen. On a phone every item stays in one column, in the order given,
 * so the phone layout does not change.
 */
export function Cols({ items }: { items: Item[] }) {
  const wide = useWide();
  const shown = items.filter(([, n]) => n !== null && n !== undefined && n !== false);
  if (!wide) return <>{shown.map(([, n], i) => <React.Fragment key={i}>{n}</React.Fragment>)}</>;
  return (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 18 }}>
      {[0, 1].map((c) => (
        <View key={c} style={{ flex: c === 0 ? 1.15 : 1, minWidth: 0 }}>
          {shown.filter(([col]) => col === c).map(([, n], i) => <React.Fragment key={i}>{n}</React.Fragment>)}
        </View>
      ))}
    </View>
  );
}

/**
 * Keep an element in view while an action runs (web). Scrolls only when it is not already fully visible.
 * On the phone app this does nothing; the screens still scroll to the top when an action ends.
 */
export function follow(ref: React.RefObject<any>, block: 'nearest' | 'start' | 'center' = 'nearest') {
  if (Platform.OS !== 'web') return;
  const el = ref.current;
  if (!el || typeof el.scrollIntoView !== 'function') return;
  requestAnimationFrame(() => {
    try { el.scrollIntoView({ behavior: 'smooth', block }); } catch { /* old browser */ }
  });
}

export function toTop(scroller: React.RefObject<any>) {
  scroller.current?.scrollTo?.({ y: 0, animated: true });
}

/** Runs `onEnd` once when `running` goes from true back to false (an action finished). */
export function useOnEnd(running: boolean, onEnd: () => void) {
  const was = useRef(false);
  const cb = useRef(onEnd);
  cb.current = onEnd;
  useEffect(() => {
    if (running) was.current = true;
    else if (was.current) {
      was.current = false;
      // A short pause so the person sees the finished state before the page moves.
      const t = setTimeout(() => cb.current(), 700);
      return () => clearTimeout(t);
    }
  }, [running]);
}
