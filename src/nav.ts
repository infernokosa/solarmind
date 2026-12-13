/** Tiny tab navigation store, so a screen can open another tab (e.g. 60 panels → Ask AI). */
type Tab = 'agent' | 'home' | 'panels' | 'test' | 'plant' | 'hw' | 'settings';
let listener: ((t: Tab) => void) | undefined;
export const nav = {
  onChange(fn: (t: Tab) => void) { listener = fn; return () => { if (listener === fn) listener = undefined; }; },
  goTo(t: Tab) { listener?.(t); },
};
