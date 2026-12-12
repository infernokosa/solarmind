export type PanelId = 'A' | 'B';

/** One telemetry sample published by the ESP32 (topic solarmind/<panel>/telemetry). */
export interface Telemetry {
  panel: PanelId;
  ts: number; // epoch ms, UTC
  voltage: number; // V
  current: number; // A
  irradiance: number; // plane-of-array W/m²
  moduleTemp: number; // °C, back-of-module sensor
  ambientTemp: number; // °C
  dust: number; // µg/m³: dust sensor, or the Open-Meteo site forecast when the rig has none (sends 0)
  dustSource?: 'sensor' | 'forecast' | 'simulated';
  tilt: number; // degrees
  source: 'measured' | 'simulated';
}

export interface ThermalFrame {
  panel: PanelId;
  ts: number;
  width: number; // MLX90640: 32
  height: number; // MLX90640: 24
  pixels: number[]; // °C, row-major
}

/** Simulated soiling pattern for the RGB camera view (real device sends a JPEG). */
export interface PhotoFrame {
  panel: PanelId;
  ts: number;
  uri?: string; // real camera image (data: URI or http URL)
  soiling: number; // 0..1, for the simulated render
  seed: number;
}

export type ActuatorState = 'idle' | 'cleaning' | 'tilting' | 'stopped' | 'fault';

export interface DeviceStatus {
  panel: PanelId;
  state: ActuatorState;
  progress: number; // 0..1
  endStopOk: boolean;
  windOk: boolean;
  estop: boolean;
  reason?: string; // why the controller refused a command (firmware sends it with state "fault")
}

export type ActionKind = 'clean' | 'tilt' | 'wait' | 'monitor' | 'inspect' | 'safe_stop';

export interface Command {
  id: string;
  panel: PanelId;
  action: 'clean' | 'tilt' | 'stop';
  targetTilt?: number;
  approvedAt: number;
  expiresAt: number;
  test?: boolean;
}

export interface Analysis {
  panel: PanelId;
  ts: number;
  powerMeasured: number; // W
  powerExpected: number; // W
  cellTemp: number;
  residualLoss: number | null; // 0..1, null when irradiance below threshold
  lossCause: 'none' | 'soiling' | 'clouds' | 'hotspot' | 'temperature' | 'tilt' | 'sensor_fault' | 'uncertain';
  hotspotDelta: number; // °C above panel median
  hotspotCount: number;
  dustLevel: 'low' | 'moderate' | 'high';
  health: number; // 0..100 score
  maintenance: 'none' | 'cleaning' | 'inspection' | 'urgent';
  notes: string[];
}

export interface Proposal {
  id: string;
  createdAt: number;
  expiresAt: number;
  panel: PanelId;
  action: ActionKind;
  targetTilt?: number;
  title: string;
  reason: string;
  alternatives: { action: ActionKind; netWh: number; note: string }[];
  expectedGainWh: number; // next 24 h
  interventionWh: number; // energy the action consumes
  netWh: number;
  netJodPer33kWp: number; // illustrative, scaled to the 33 kWp example plant
  confidence: number; // 0..1
  safety: { ok: boolean; reasons: string[] };
  status: 'pending' | 'approved' | 'rejected' | 'expired' | 'executing' | 'done' | 'failed';
  outcome?: string;
  origin?: 'rules' | 'planner' | 'manual';
}

export interface LogEntry {
  ts: number;
  kind: 'info' | 'decision' | 'approval' | 'command' | 'outcome' | 'safety' | 'tool';
  text: string;
}

export type Scenario = 'normal' | 'dusty' | 'cloudy' | 'hotspot' | 'sensor_fault' | 'link_loss';
