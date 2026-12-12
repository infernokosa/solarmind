import type { Command, DeviceStatus, PhotoFrame, Telemetry, ThermalFrame, Scenario } from '../types';

export type LinkState = 'connecting' | 'online' | 'offline';

export interface TransportHandlers {
  onTelemetry(t: Telemetry): void;
  onThermal(f: ThermalFrame): void;
  onPhoto(p: PhotoFrame): void;
  onStatus(s: DeviceStatus): void;
  onLink(state: LinkState, detail?: string): void;
  /** Every raw message, for the Hardware tab's diagnostics. */
  onRaw?(topic: string, payload: string): void;
}

/** Anything that can talk to the SolarMind controller: the simulator or a real MQTT broker. */
export interface Transport {
  readonly kind: 'simulator' | 'mqtt' | 'cloud';
  start(h: TransportHandlers): void;
  stop(): void;
  send(cmd: Command): void;
  /** Simulator only: switch the demo scenario. */
  setScenario?(s: Scenario): void;
}
