import type { CaseInput } from './case';

export function describeCase(c: CaseInput) {
  const parts = [
    `sunlight ${c.irradiance} W/m²`, `air ${c.ambientTemp} °C`, `dust ${c.dust} µg/m³`,
    `dirt A ${c.soilingA}% / B ${c.soilingB}%`, `Panel B tilt ${c.tiltB}°`,
  ];
  if (c.hotspotDeltaC) parts.push(`hot spot +${c.hotspotDeltaC} °C`);
  if (c.extraLossB) parts.push(`other loss on B ${c.extraLossB}%`);
  if (c.rainProbPct !== undefined) parts.push(`rain chance ${c.rainProbPct}%${c.rainInHours != null ? ` in ${c.rainInHours} h` : ''}`);
  if (c.gustKmh !== undefined) parts.push(`gusts ${c.gustKmh} km/h`);
  if (c.dustPeak != null) parts.push(`dust peak ${c.dustPeak} µg/m³ in ${c.dustPeakInHours ?? '?'} h`);
  if (c.powerB !== undefined) parts.push(`measured B power ${c.powerB} W`);
  if (c.voltageB !== undefined) parts.push(`B voltage ${c.voltageB} V`);
  if (c.moduleTempB !== undefined) parts.push(`B module temp ${c.moduleTempB} °C`);
  if (c.linkOnline === false) parts.push('controller offline');
  if (c.estop) parts.push('emergency stop pressed');
  if ((c.dataAgeSec ?? 5) >= 6) parts.push(`last reading ${c.dataAgeSec} s old`);
  return parts.join(', ');
}

