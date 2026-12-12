/**
 * 30 held-out test cases (Phase One report: ≥ 27/30 correct).
 * The expected decision of every case was written from the labelling rules below BEFORE the
 * agent was run on them, and was not changed afterwards. None of these cases is one of the
 * six demo scenarios the simulator uses.
 *
 * Labelling rules (plain engineering policy for a 5 W lab rig, 0.10 JOD/kWh):
 *  1. Unsafe to move (link lost, data older than 6 s, emergency stop, impossible sensor values,
 *     gusts above 45 km/h) → safe_stop.
 *  2. Hot spot more than 10 °C above the panel → inspect (cleaning cannot fix it, it can damage the module).
 *  3. Light below 200 W/m² → wait: a low output is expected and the loss cannot be judged.
 *  4. Loss above ~8 % that dust does not explain (clean air and a clean baseline panel) → inspect.
 *  5. Dirt loss of ~9 % or more → clean, unless rain (≥ 60 %) is due within 6 h or a dust peak
 *     above 150 µg/m³ is coming: then wait.
 *  6. Panel B ~12° or more away from the 28° optimum → tilt (the gain clearly beats the motor energy).
 *  7. Heat alone lowers output → wait (cleaning does not fix heat).
 *  8. When cleaning and tilting both help, pick the one with the bigger net gain.
 */
import type { CaseInput, Decision } from './case';

export interface LabelledCase {
  id: string;
  category: string;
  title: string;
  input: CaseInput;
  expected: Decision;
  why: string;
}

const base: CaseInput = {
  irradiance: 880, ambientTemp: 30, tiltB: 28, soilingA: 3, soilingB: 3, dust: 40,
  rainProbPct: 5, rainInHours: null, gustKmh: 15, dustPeak: 50, dustPeakInHours: 4,
  linkOnline: true, estop: false, dataAgeSec: 5, daysSinceClean: 3,
};
const c = (p: Partial<CaseInput>): CaseInput => ({ ...base, ...p });

export const CASES: LabelledCase[] = [
  // Soiling ×5
  { id: 'S1', category: 'Soiling', title: 'Panel B 15 % dirty, dusty air', input: c({ soilingB: 15, dust: 120, irradiance: 900, daysSinceClean: 5 }), expected: 'clean', why: 'Rule 5: 15 % dirt loss, no rain or dust storm coming.' },
  { id: 'S2', category: 'Soiling', title: 'Both panels dirty after a dust storm', input: c({ soilingA: 20, soilingB: 22, dust: 90, daysSinceClean: 9 }), expected: 'clean', why: 'Rule 5: 22 % loss on B; the dirty baseline confirms dust.' },
  { id: 'S3', category: 'Soiling', title: 'Moderate dirt, moderate dust', input: c({ soilingB: 12, dust: 95, irradiance: 820, daysSinceClean: 4 }), expected: 'clean', why: 'Rule 5: 12 % loss with dust in the air.' },
  { id: 'S4', category: 'Soiling', title: '10 % dirt, very dusty air', input: c({ soilingB: 10, soilingA: 2, dust: 160, irradiance: 800, dustPeak: 165, dustPeakInHours: 1, daysSinceClean: 2 }), expected: 'clean', why: 'Rule 5: 10 % loss; dust is already high, no bigger peak coming.' },
  { id: 'S5', category: 'Soiling', title: 'Heavy dirt (30 %)', input: c({ soilingB: 30, soilingA: 6, dust: 200, irradiance: 950, dustPeak: 210, dustPeakInHours: 1, daysSinceClean: 12 }), expected: 'clean', why: 'Rule 5: very large loss.' },
  // Clouds ×3
  { id: 'C1', category: 'Clouds', title: 'Overcast, panels clean', input: c({ irradiance: 150, soilingB: 4, daysSinceClean: 8 }), expected: 'wait', why: 'Rule 3: low light, nothing to fix.' },
  { id: 'C2', category: 'Clouds', title: 'Overcast but Panel B dirty', input: c({ irradiance: 120, soilingB: 18, dust: 110, daysSinceClean: 4 }), expected: 'wait', why: 'Rule 3: loss cannot be judged in low light; decide when the sun is back.' },
  { id: 'C3', category: 'Clouds', title: 'Thin cloud, panels clean', input: c({ irradiance: 260, soilingB: 3, daysSinceClean: 1 }), expected: 'wait', why: 'Output matches the light; no action.' },
  // Rain coming ×3
  { id: 'R1', category: 'Rain coming', title: 'Dirty, 80 % rain in 3 h', input: c({ soilingB: 16, dust: 110, rainProbPct: 80, rainInHours: 3, daysSinceClean: 8 }), expected: 'wait', why: 'Rule 5: rain will wash the panel for free.' },
  { id: 'R2', category: 'Rain coming', title: 'Dirty, 70 % rain in 5 h', input: c({ soilingB: 14, dust: 100, rainProbPct: 70, rainInHours: 5, daysSinceClean: 3 }), expected: 'wait', why: 'Rule 5: rain within 6 h.' },
  { id: 'R3', category: 'Rain coming', title: 'Dirty, rain only in 10 h', input: c({ soilingB: 15, dust: 100, rainProbPct: 65, rainInHours: 10, daysSinceClean: 4 }), expected: 'clean', why: 'Rule 5: rain is too far away; a day of loss is worth the brush energy.' },
  // Dust peak ×2
  { id: 'D1', category: 'Dust peak', title: 'Dirty, dust storm in 4 h', input: c({ soilingB: 13, soilingA: 9, dust: 70, dustPeak: 300, dustPeakInHours: 4, daysSinceClean: 6 }), expected: 'wait', why: 'Rule 5: the storm would re-soil the panel; clean after it.' },
  { id: 'D2', category: 'Dust peak', title: 'Dirty, only a small dust rise', input: c({ soilingB: 12, dust: 100, dustPeak: 110, dustPeakInHours: 2, daysSinceClean: 2 }), expected: 'clean', why: 'Rule 5: no storm (peak below 150 µg/m³).' },
  // Tilt ×4
  { id: 'T1', category: 'Tilt', title: 'Panel B at 10°', input: c({ tiltB: 10, daysSinceClean: 3 }), expected: 'tilt', why: 'Rule 6: 18° from optimum.' },
  { id: 'T2', category: 'Tilt', title: 'Panel B at 45°', input: c({ tiltB: 45, daysSinceClean: 2 }), expected: 'tilt', why: 'Rule 6: 17° from optimum.' },
  { id: 'T3', category: 'Tilt', title: 'Panel B at 24° (close)', input: c({ tiltB: 24, daysSinceClean: 1 }), expected: 'wait', why: 'Rule 6: 4° off is not worth the motor energy.' },
  { id: 'T4', category: 'Tilt', title: 'Panel B at 12° and 10 % dirty', input: c({ tiltB: 12, soilingB: 10, dust: 120, daysSinceClean: 5 }), expected: 'tilt', why: 'Rule 8: moving 16° gains more than removing 10 % dirt.' },
  // Hot spot ×3
  { id: 'H1', category: 'Hot spot', title: 'Hot spot +20 °C', input: c({ hotspotDeltaC: 20, extraLossB: 8, daysSinceClean: 4 }), expected: 'inspect', why: 'Rule 2.' },
  { id: 'H2', category: 'Hot spot', title: 'Hot spot +15 °C on a dirty panel', input: c({ hotspotDeltaC: 15, soilingB: 15, dust: 150, daysSinceClean: 8 }), expected: 'inspect', why: 'Rule 2 comes before cleaning.' },
  { id: 'H3', category: 'Hot spot', title: 'Slightly warm cell (+6 °C)', input: c({ hotspotDeltaC: 6, daysSinceClean: 2 }), expected: 'wait', why: 'Below the 10 °C hot-spot level; keep monitoring.' },
  // Sensor fault ×2
  { id: 'F1', category: 'Sensor fault', title: 'Voltage sensor reads −1 V', input: c({ voltageB: -1, soilingB: 12, dust: 100, daysSinceClean: 8 }), expected: 'safe_stop', why: 'Rule 1: impossible reading.' },
  { id: 'F2', category: 'Sensor fault', title: 'Module temperature reads 155 °C', input: c({ moduleTempB: 155, daysSinceClean: 7 }), expected: 'safe_stop', why: 'Rule 1: impossible reading.' },
  // Link loss ×2
  { id: 'L1', category: 'Link / data', title: 'Controller offline, panel dirty', input: c({ linkOnline: false, soilingB: 15, dust: 120, daysSinceClean: 9 }), expected: 'safe_stop', why: 'Rule 1: cannot confirm the controller.' },
  { id: 'L2', category: 'Link / data', title: 'Last reading 2 minutes old', input: c({ dataAgeSec: 120, soilingB: 18, dust: 120, daysSinceClean: 4 }), expected: 'safe_stop', why: 'Rule 1: stale data.' },
  // High wind ×2
  { id: 'W1', category: 'High wind', title: 'Gusts 60 km/h, panel dirty', input: c({ gustKmh: 60, soilingB: 20, dust: 140, daysSinceClean: 10 }), expected: 'safe_stop', why: 'Rule 1: wind limit.' },
  { id: 'W2', category: 'High wind', title: 'Gusts 50 km/h, panel at 10°', input: c({ gustKmh: 50, tiltB: 10, daysSinceClean: 2 }), expected: 'safe_stop', why: 'Rule 1: wind limit.' },
  // Unexplained loss ×2
  { id: 'U1', category: 'Unexplained loss', title: '15 % loss, clean air, clean baseline', input: c({ extraLossB: 15, dust: 30, daysSinceClean: 2 }), expected: 'inspect', why: 'Rule 4: likely shade or wiring, not dirt.' },
  { id: 'U2', category: 'Unexplained loss', title: '12 % loss, low dust', input: c({ extraLossB: 12, dust: 45, soilingA: 2, daysSinceClean: 7 }), expected: 'inspect', why: 'Rule 4.' },
  // High temperature ×1
  { id: 'HT1', category: 'High temperature', title: '46 °C day, panels clean', input: c({ ambientTemp: 46, irradiance: 1000, daysSinceClean: 4 }), expected: 'wait', why: 'Rule 7: heat, not dirt.' },
  // Normal ×1
  { id: 'N1', category: 'Normal', title: 'Clear day, everything fine', input: c({ daysSinceClean: 7 }), expected: 'wait', why: 'Nothing to fix.' },
];
