/**
 * Virtual 60-panel plant (Phase One report §6): 3 groups × 20 × 550 W = 33 kWp.
 * Shows what the same agent logic does at plant scale: rank groups by money gained,
 * share ONE cleaning robot and ONE maintenance crew (resource conflicts), ask for
 * approval per group, then re-evaluate after each job. All plant data is simulated.
 */
import { useSyncExternalStore } from 'react';
import { OPTIMAL_TILT } from './agent';
import { PANEL } from './pv';
import { WEATHER_LIMITS } from './tools/weather';

export type GroupId = 'G1' | 'G2' | 'G3';
export interface Group {
  id: GroupId;
  name: string;
  panels: number; // 20
  soilingPct: number;
  tiltDeg: number;
  hotPanels: number; // panels with a thermal hot spot
}
export interface PlantWeather { rainInHours: number | null; gustKmh: number; dustPeak: number | null; dustPeakInHours: number | null }

export type PlantAction = 'clean' | 'tilt' | 'inspect' | 'wait' | 'blocked';
export interface GroupPlan {
  group: GroupId;
  action: PlantAction;
  resource: 'robot' | 'crew' | 'tilt drive' | null;
  queued: boolean; // wanted the resource but another group got it first
  netKWh7d: number;
  netJod7d: number;
  reason: string;
  rank: number;
}
export interface PlantJob {
  id: string;
  group: GroupId;
  action: 'clean' | 'tilt' | 'inspect';
  status: 'pending' | 'executing' | 'done' | 'rejected';
  createdAt: number;
  reason: string;
  netJod7d: number;
  origin: 'rules' | 'planner';
}
export interface PlantState {
  groups: Group[];
  weather: PlantWeather;
  plans: GroupPlan[];
  jobs: PlantJob[];
  log: { ts: number; text: string }[];
  savedJod: number;
}

export const PLANT = {
  panelW: 550,
  kWhPerKWpDay: PANEL.dailyYieldKWhPerKWp,
  jodPerKWh: PANEL.energyValueJod,
  horizonDays: 7, // a clean group stays cleaner for days, so plant gains are counted over a week
  resoilFactor: 0.8, // average benefit over the week as dust returns
  robotKWh: 1.5, // robot energy per group pass
  robotJod: 2.0, // water + wear per group pass
  tiltKWh: 0.6,
  co2: PANEL.co2KgPerKWh,
};

const uid = () => Math.random().toString(36).slice(2, 9);
const tiltFactor = (t: number) => 1 - 0.0003 * (t - OPTIMAL_TILT) ** 2;

export const PLANT_PRESETS: { id: string; label: string; groups: Omit<Group, 'name' | 'panels'>[]; weather: PlantWeather }[] = [
  {
    id: 'storm', label: 'After a dust storm',
    groups: [{ id: 'G1', soilingPct: 18, tiltDeg: 28, hotPanels: 0 }, { id: 'G2', soilingPct: 11, tiltDeg: 28, hotPanels: 0 }, { id: 'G3', soilingPct: 6, tiltDeg: 28, hotPanels: 2 }],
    weather: { rainInHours: null, gustKmh: 20, dustPeak: 60, dustPeakInHours: 5 },
  },
  {
    id: 'mixed', label: 'Mixed problems',
    groups: [{ id: 'G1', soilingPct: 9, tiltDeg: 12, hotPanels: 0 }, { id: 'G2', soilingPct: 14, tiltDeg: 28, hotPanels: 0 }, { id: 'G3', soilingPct: 4, tiltDeg: 28, hotPanels: 1 }],
    weather: { rainInHours: null, gustKmh: 18, dustPeak: 70, dustPeakInHours: 3 },
  },
  {
    id: 'rain', label: 'Rain tonight',
    groups: [{ id: 'G1', soilingPct: 16, tiltDeg: 28, hotPanels: 0 }, { id: 'G2', soilingPct: 12, tiltDeg: 28, hotPanels: 0 }, { id: 'G3', soilingPct: 3, tiltDeg: 15, hotPanels: 0 }],
    weather: { rainInHours: 4, gustKmh: 22, dustPeak: 40, dustPeakInHours: 2 },
  },
  {
    id: 'wind', label: 'Windy',
    groups: [{ id: 'G1', soilingPct: 20, tiltDeg: 28, hotPanels: 0 }, { id: 'G2', soilingPct: 8, tiltDeg: 10, hotPanels: 0 }, { id: 'G3', soilingPct: 5, tiltDeg: 28, hotPanels: 3 }],
    weather: { rainInHours: null, gustKmh: 58, dustPeak: 90, dustPeakInHours: 6 },
  },
];

const NAMES: Record<GroupId, string> = { G1: 'Group 1 (row A)', G2: 'Group 2 (row B)', G3: 'Group 3 (row C)' };

/** Pure planning step: options per group, ranked by net JOD over a week, with shared resources. */
export function planPlant(groups: Group[], w: PlantWeather, busy: { robot: boolean; crew: boolean; tilt: boolean }, holders: Partial<Record<'robot' | 'crew' | 'tilt drive', string>> = {}): GroupPlan[] {
  const windBlocked = w.gustKmh > WEATHER_LIMITS.maxGustKmhForMotion;
  const rainSoon = w.rainInHours !== null && w.rainInHours <= WEATHER_LIMITS.rainSkipCleanHours;
  const stormSoon = w.dustPeak !== null && w.dustPeak > WEATHER_LIMITS.dustStormUgm3 && (w.dustPeakInHours ?? 0) > 0;
  const cand = groups.map((g) => {
    const kWp = (g.panels * PLANT.panelW) / 1000;
    const daily = kWp * PLANT.kWhPerKWpDay * tiltFactor(g.tiltDeg);
    const cleanKWh = (g.soilingPct / 100) * daily * PLANT.horizonDays * PLANT.resoilFactor - PLANT.robotKWh;
    const cleanJod = cleanKWh * PLANT.jodPerKWh - PLANT.robotJod;
    const tiltKWh = Math.abs(g.tiltDeg - OPTIMAL_TILT) > 4 ? kWp * PLANT.kWhPerKWpDay * (1 - tiltFactor(g.tiltDeg)) * PLANT.horizonDays - PLANT.tiltKWh : -PLANT.tiltKWh;
    const tiltJod = tiltKWh * PLANT.jodPerKWh;
    let action: PlantAction = 'wait', resource: GroupPlan['resource'] = null, net = 0, netKWh = 0, reason = 'No option gains more than it costs this week.';
    if (g.hotPanels > 0) {
      action = 'inspect'; resource = 'crew';
      reason = `${g.hotPanels} panel(s) with a hot spot: send the crew first (fire and damage risk; cleaning will not fix it).`;
      net = 0;
    } else if (cleanJod > 0.3 && cleanJod >= tiltJod) {
      if (rainSoon) reason = `Dirty (${g.soilingPct}% loss) but rain is due in ~${w.rainInHours} h and will wash it for free.`;
      else if (stormSoon) reason = `Dirty (${g.soilingPct}% loss) but a dust peak of ${w.dustPeak} µg/m³ is coming in ~${w.dustPeakInHours} h: clean after it.`;
      else { action = 'clean'; resource = 'robot'; net = cleanJod; netKWh = cleanKWh; reason = `${g.soilingPct}% dirt loss: a robot pass gains ~${cleanKWh.toFixed(0)} kWh (${cleanJod.toFixed(2)} JOD) this week after water, wear and robot energy.`; }
    } else if (tiltJod > 0.3) {
      action = 'tilt'; resource = 'tilt drive'; net = tiltJod; netKWh = tiltKWh;
      reason = `At ${g.tiltDeg}°: moving to ${OPTIMAL_TILT}° gains ~${tiltKWh.toFixed(0)} kWh (${tiltJod.toFixed(2)} JOD) this week.`;
    } else if (g.soilingPct > 0) {
      reason = `${g.soilingPct}% dirt is worth only ${cleanJod.toFixed(2)} JOD this week, less than a robot pass costs.`;
    }
    if (windBlocked && (action === 'clean' || action === 'tilt')) {
      reason = `Gusts ${w.gustKmh} km/h are above the ${WEATHER_LIMITS.maxGustKmhForMotion} km/h limit: robot and tilt drive stay parked. (${reason})`;
      action = 'blocked'; resource = null;
    }
    return { group: g.id, action, resource, queued: false, netKWh7d: netKWh, netJod7d: net, reason, rank: 0 };
  });
  // Safety jobs first, then money. One robot, one crew, one tilt drive.
  const order = [...cand].sort((a, b) => (b.action === 'inspect' ? 1 : 0) - (a.action === 'inspect' ? 1 : 0) || b.netJod7d - a.netJod7d);
  const taken = { robot: busy.robot, crew: busy.crew, 'tilt drive': busy.tilt } as Record<string, boolean>;
  order.forEach((p, i) => {
    p.rank = i + 1;
    if (p.resource) {
      if (holders[p.resource as 'robot'] === p.group) {
        taken[p.resource] = true; // this group already holds it (its own job is waiting or running)
      } else if (taken[p.resource]) {
        p.queued = true;
        p.reason += ` Queued: the ${p.resource} is ${busy[p.resource === 'robot' ? 'robot' : p.resource === 'crew' ? 'crew' : 'tilt'] ? 'busy with another job' : 'assigned to a higher-value group'}.`;
      } else taken[p.resource] = true;
    }
  });
  return order;
}

class PlantStore {
  private listeners = new Set<() => void>();
  state: PlantState;
  constructor() {
    this.state = { groups: [], weather: PLANT_PRESETS[0].weather, plans: [], jobs: [], log: [], savedJod: 0 };
    this.load(PLANT_PRESETS[0].id);
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  };
  private set(p: Partial<PlantState>) {
    this.state = { ...this.state, ...p };
    this.listeners.forEach((l) => l());
  }
  private log(text: string) {
    this.set({ log: [{ ts: Date.now(), text }, ...this.state.log].slice(0, 60) });
  }
  private busy() {
    const run = this.state.jobs.filter((j) => j.status === 'executing' || j.status === 'pending');
    return { robot: run.some((j) => j.action === 'clean'), crew: run.some((j) => j.action === 'inspect'), tilt: run.some((j) => j.action === 'tilt') };
  }

  load(presetId: string) {
    const p = PLANT_PRESETS.find((x) => x.id === presetId) ?? PLANT_PRESETS[0];
    this.set({ groups: p.groups.map((g) => ({ ...g, name: NAMES[g.id], panels: 20 })), weather: { ...p.weather }, jobs: [], log: [], savedJod: 0 });
    this.log(`Loaded scenario: ${p.label}.`);
    this.evaluate();
  }

  setWeather(w: Partial<PlantWeather>) {
    this.set({ weather: { ...this.state.weather, ...w } });
    this.evaluate();
  }

  /** Re-evaluate: rank groups and open approval requests for the jobs that got a free resource. */
  evaluate() {
    const run = this.state.jobs.filter((j) => j.status === 'executing' || j.status === 'pending');
    const holder = (a: string) => run.find((j) => j.action === a)?.group;
    const plans = planPlant(this.state.groups, this.state.weather, this.busy(), { robot: holder('clean'), crew: holder('inspect'), 'tilt drive': holder('tilt') });
    this.set({ plans });
    for (const p of plans) {
      if (p.queued || (p.action !== 'clean' && p.action !== 'tilt' && p.action !== 'inspect')) continue;
      if (this.state.jobs.some((j) => j.group === p.group && (j.status === 'pending' || j.status === 'executing'))) continue;
      this.request(p.group, p.action, p.reason, 'rules');
    }
  }

  request(group: GroupId, action: 'clean' | 'tilt' | 'inspect', reason: string, origin: PlantJob['origin']): PlantJob | string {
    const plan = this.state.plans.find((p) => p.group === group);
    const open = this.state.jobs.find((j) => j.group === group && (j.status === 'pending' || j.status === 'executing'));
    if (open && open.status === 'pending' && open.action === action && open.origin === 'rules' && origin === 'planner') {
      // the agent takes over the automatic request for the same job, with its own reason
      const taken = { ...open, origin, reason: reason || open.reason };
      this.set({ jobs: this.state.jobs.map((j) => (j.id === open.id ? taken : j)) });
      this.log(`The AI agent took over the request: ${action} ${group}. ${reason}`);
      return taken;
    }
    if (open) return `${group} already has a job waiting or running.`;
    const resBusy = this.busy();
    if (action === 'clean' && resBusy.robot) return 'The cleaning robot is already booked for another group.';
    if (action === 'inspect' && resBusy.crew) return 'The maintenance crew is already booked.';
    if (action === 'tilt' && resBusy.tilt) return 'The tilt drive is already booked.';
    if ((action === 'clean' || action === 'tilt') && this.state.weather.gustKmh > WEATHER_LIMITS.maxGustKmhForMotion) return `Wind gusts ${this.state.weather.gustKmh} km/h: motion is blocked.`;
    const job: PlantJob = { id: uid(), group, action, status: 'pending', createdAt: Date.now(), reason, netJod7d: plan?.netJod7d ?? 0, origin };
    this.set({ jobs: [job, ...this.state.jobs] });
    this.log(`Approval requested: ${action} ${group}. ${reason}`);
    return job;
  }

  approve(id: string) {
    const job = this.state.jobs.find((j) => j.id === id);
    if (!job || job.status !== 'pending') return;
    this.updateJob(id, { status: 'executing' });
    this.log(`Operator approved: ${job.action} ${job.group}.`);
    setTimeout(() => this.finish(id), 3500); // virtual robot / crew time
  }

  reject(id: string) {
    const job = this.state.jobs.find((j) => j.id === id);
    if (!job || job.status !== 'pending') return;
    this.updateJob(id, { status: 'rejected' });
    this.log(`Operator rejected: ${job.action} ${job.group}.`);
  }

  private finish(id: string) {
    const job = this.state.jobs.find((j) => j.id === id);
    if (!job || job.status !== 'executing') return;
    const groups = this.state.groups.map((g) => {
      if (g.id !== job.group) return g;
      if (job.action === 'clean') return { ...g, soilingPct: 1 };
      if (job.action === 'tilt') return { ...g, tiltDeg: OPTIMAL_TILT };
      return { ...g, hotPanels: 0 }; // crew replaced or bypassed the faulty panels
    });
    this.set({ groups, savedJod: this.state.savedJod + Math.max(0, job.netJod7d) });
    this.updateJob(id, { status: 'done' });
    this.log(`Done: ${job.action} ${job.group}. Re-evaluating the plant…`);
    this.evaluate();
  }

  private updateJob(id: string, p: Partial<PlantJob>) {
    this.set({ jobs: this.state.jobs.map((j) => (j.id === id ? { ...j, ...p } : j)) });
  }

  /** Compact status for the planner tool. */
  snapshot() {
    const s = this.state;
    return {
      data: 'simulated virtual plant (3 groups × 20 × 550 W = 33 kWp)',
      weather: s.weather,
      groups: s.groups.map((g) => ({ group: g.id, soilingLossPct: g.soilingPct, tiltDeg: g.tiltDeg, hotSpotPanels: g.hotPanels })),
      ranking: s.plans.map((p) => ({ rank: p.rank, group: p.group, recommended: p.action, resource: p.resource, queuedBehindAnotherGroup: p.queued, netJodThisWeek: +p.netJod7d.toFixed(2), reason: p.reason })),
      jobs: s.jobs.slice(0, 6).map((j) => ({ id: j.id, group: j.group, action: j.action, status: j.status })),
      sharedResources: 'one cleaning robot, one maintenance crew, one tilt drive',
    };
  }
}

export const plant = new PlantStore();
export function usePlant<T>(sel: (s: PlantState) => T): T {
  return useSyncExternalStore(plant.subscribe, () => sel(plant.state));
}
