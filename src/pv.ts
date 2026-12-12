/**
 * Physical models used by the agent's tools. Mirrors the Phase One brief:
 * PVWatts-style expected power, residual loss r = 1 − Pmeasured/Pexpected,
 * evaluated only above a calibrated irradiance threshold.
 */
export const PANEL = {
  ratedW: 5, // STC power of each lab panel
  gamma: -0.004, // power temperature coefficient (1/°C)
  irradianceThreshold: 200, // W/m², below this r is not evaluated
  dailyYieldKWhPerKWp: 5, // planning assumption from section 6.1
  energyValueJod: 0.1, // JOD/kWh, section 6.1
  cleanEnergyWh: 1.2, // brush motor energy per cleaning pass (estimate, meter it)
  tiltEnergyWh: 0.4,
  plantKWp: 33, // 60 × 550 W illustrative plant
  co2KgPerKWh: 0.607,
  minNetWh: 0.5, // smallest net gain worth proposing an action for
};

export interface RigConfig { ratedW: number; cleanEnergyWh: number; tiltEnergyWh: number; irradianceThreshold: number }
export const SIM_RIG: RigConfig = { ratedW: 5, cleanEnergyWh: 1.2, tiltEnergyWh: 0.4, irradianceThreshold: 200 };
/** Mokxi's solar part: 1 W at 1000 W/m²; a small DC brush motor for ~6 s per clean. */
export const MOKXI_RIG: RigConfig = { ratedW: 1, cleanEnergyWh: 0.025, tiltEnergyWh: 0.01, irradianceThreshold: 200 };

/** Apply the physical rig's numbers (Settings → Hardware rig). The simulator uses SIM_RIG. */
export function configureRig(c: RigConfig) {
  PANEL.ratedW = c.ratedW;
  PANEL.cleanEnergyWh = c.cleanEnergyWh;
  PANEL.tiltEnergyWh = c.tiltEnergyWh;
  PANEL.irradianceThreshold = c.irradianceThreshold;
  PANEL.minNetWh = Math.max(0.02, c.ratedW * 0.1); // scale with panel size
}

/** PVWatts-like DC model with temperature correction. */
export function expectedPower(irradiance: number, cellTemp: number, ratedW = PANEL.ratedW) {
  if (irradiance <= 0) return 0;
  return ratedW * (irradiance / 1000) * (1 + PANEL.gamma * (cellTemp - 25));
}

/** Cell temperature from module back temperature (Sandia: +3 °C at 1000 W/m²). */
export function cellTemperature(moduleTemp: number, irradiance: number) {
  return moduleTemp + (irradiance / 1000) * 3;
}

export function residualLoss(pMeasured: number, pExpected: number, irradiance: number) {
  if (irradiance < PANEL.irradianceThreshold || pExpected <= 0) return null;
  return Math.max(-0.2, Math.min(1, 1 - pMeasured / pExpected));
}

/** Energy a panel would make in the next 24 h at the planning yield. */
export function dailyEnergyWh(ratedW = PANEL.ratedW) {
  return ratedW * PANEL.dailyYieldKWhPerKWp; // W × h
}

export function median(values: number[]) {
  const s = [...values].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}
