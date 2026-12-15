# SolarMind: technical description

**Team:** ROOTICE · **Track:** Green Economy & Energy · **Problem (unchanged from phase 1):** dust and wrong tilt cut solar output in Jordan, and cleaning by schedule wastes water, labour and energy. SolarMind decides *when* a panel is worth cleaning or re-tilting, asks a human, acts, and checks the result.

## 1. System

| Part | Technology | Role |
|---|---|---|
| App | Expo / React Native (Android, iPhone, web) | Agent loop, tools, decisions, approvals, audit log |
| Planner | Qwen 3 (`@cf/qwen/qwen3.8-27b`) on Cloudflare Workers AI behind our Worker, or Qwen 3 locally through Ollama | Turns a goal into steps and tool calls |
| Weather tools | NOAA GFS forecast via Open-Meteo + air-quality API (next 24 h); NASA POWER daily history (rain last 35 days; sun same season last year) and 2025 hourly record (yield check) | Rain, wind, irradiance, surface dust for the site; NASA POWER gives 4.88 kWh/kWp/day vs the 5 assumed |
| Controller link (future rig) | Device hub on our server (HTTP), or MQTT | Telemetry up, commands down (not used: demo rig is simulated) |
| Rig (coded, not built) | ESP32, 2 × 6 V panels, INA219 × 2, BH1750, DS18B20, 2 servos, e-stop | Panel A baseline; Panel B brush + tilt |

## 2. Agent loop

1. **Goal**: the operator types a goal in Arabic or English (e.g. "keep Panel B at maximum output today").
2. **Plan**: Qwen 3 replies with a short numbered plan, then calls tools. The server fixes the model, prompt and tool list; the app runs the tools.
3. **Tools** (all return live data, none return fixed answers):
   - `get_panel_readings`: voltage, current, power, expected clean power, residual loss, temperatures, dust, tilt, diagnosis.
   - `get_weather_forecast`: NOAA GFS via Open-Meteo, fetched on each call.
   - `get_site_climate`: NASA POWER daily history, fetched on each call: rain over the last 35 days, sun and implied yield for the same season last year (NASA publishes sun weeks late), rain days, days since the last washing rain.
   - `compare_actions`: the engineering model below.
   - `get_controller_status`: link, data age, actuator state, e-stop, safety blocks.
   - `request_operator_approval`: queues one action; **the run pauses here**.
   - `evaluate_case`: runs the same diagnosis and decision on a situation the judge describes (any light, dirt, dust, tilt, forecast or fault), and says what a fixed schedule and a threshold would do.
   - `get_plant_status` / `request_plant_approval`: the 60-panel plant (section 5).
   - `plan_day` / `estimate_savings`: the best hour to clean or tilt in the next 24 h, and the energy, JOD and CO₂ a cleaning recovers.
4. **Approve**: the operator sees the reason, energy numbers and safety state, and approves or rejects within 2 minutes.
5. **Execute**: the app publishes `{action, approvedAt, expiresAt}`; the ESP32 re-checks approval, e-stop and busy state, then moves the servo.
6. **Evaluate**: the app compares residual loss before/after on matched conditions; the planner is told the outcome and reports it.

A background rule loop (every 2 s) runs the same model and safety checks, so the system still monitors and proposes without a goal, and a built-in planner replaces the model if the server is down.

## 3. Decision model

- Expected clean power (PVWatts-style): P_exp = P_rated × G/1000 × (1 − 0.004 × (T_cell − 25)) × k, with T_cell = T_module + 3·G/1000 and k a per-panel calibration factor learned on clean panels.
- Residual loss r = 1 − P_meas / P_exp, evaluated only above an irradiance threshold, averaged over recent samples. The clean baseline Panel A separates soiling from weather.
- Diagnosis: clouds (low light, no action), soiling (persistent deficit + dust or dirty baseline), hot spot (thermal pixel > median + 10 °C → inspect, never clean), high temperature, unexplained loss (check first), sensor fault.
- Options compared by net energy over 24 h: gain from cleaning (r minus 2 % model error), gain from tilting to the 28° optimum, minus the motor energy; "wait" is always an option.
- Weather rules: skip cleaning if rain ≥ 60 % within 6 h, or if a dust peak > 150 µg/m³ is coming; block all motion if gusts > 45 km/h.

**Phase 1 plan vs this build:** same problem, track and goal. Qwen 3 runs on Cloudflare Workers AI for the judge link (a system that runs only on our machine is not accepted) and through Ollama locally (`server/wrangler.ollama.toml`). The loop is written in `src/planner.ts` instead of LangGraph, so we control where it stops for a human; a Streamlit dashboard (`dashboard/app.py`) adds status and e-stop views, while the agent runs in the Expo app (phones too); the PVWatts equations match pvlib exactly (`docs/PVLIB-CHECK.md`). No other AI model: when Qwen's free daily allowance runs out, the built-in planner answers and says so.

## 4. Safety (deterministic, outside the model)

- The model cannot move hardware; it can only create an approval request.
- App: link loss, stale data (> 6 s), sensor fault, e-stop and high wind block motion and withdraw pending requests.
- ESP32: refuses commands with missing/expired approval, during e-stop, or while busy; stops on WiFi/MQTT loss and on time limits (clean 15 s, tilt 8 s); a hardware e-stop cuts servo power.

## 5. Evaluation and plant scale

- **30 held-out cases** (`src/eval/cases.ts`, results in `docs/EVAL.md`): soiling, clouds, rain coming, dust peak, tilt, hot spot, sensor fault, link loss, high wind, unexplained loss, heat, normal. Labels were written from fixed engineering rules before running the agent. Result: decision model 30/30, the AI planner end-to-end with Qwen 3 8/8 on an even spread of 8 cases typed in words (`docs/EVAL-LLM.md`; the free daily allowance limits a full run), the same model without the forecast 25/30, fixed weekly schedule 11/30, simple threshold 10/30; 0 unsafe moves for the agent in the 6 safety cases (schedule 4, threshold 6). With ±2 % random sensor error, 3 trials per case, the model stays at 88–90/90 (only the borderline 10 %-dirt case can flip).
- **Judge input:** the Test tab turns any typed situation into sensor readings with the rig's physics and runs the real `analyse()`/`plan()`; nothing is pre-stored.
- **60-panel plant** (`src/plant.ts`): 3 groups × 20 × 550 W = 33 kWp, one cleaning robot, one crew, one tilt drive. Each group's options are valued in JOD over a week (0.10 JOD/kWh, 2 JOD water and wear per robot pass); hot spots go first, then money. Groups that lose a resource conflict are queued, each job needs approval (the AI agent explains the order and asks), and the plant is re-evaluated after every job. Weather rules (rain, dust peak, wind) apply to all groups. All plant data is simulated.

## 6. Running it

- **Judges:** one Cloudflare Worker link serves the web app and the planner; it runs the full agent with simulated panel data (labelled) and the real Open-Meteo tool; the judge link and the open link both run the Qwen 3 planner (the open link within a small daily share; when Qwen's free allowance runs out, the built-in planner answers); demo scenarios inject dust, clouds, hot spots, faults and link loss.
- **Rig:** not built; the ESP32 firmware, server link and Hardware tab are coded but untested on real panels ("Future hardware link" in the app).

## 7. Limits

All demo panel data is simulated and labelled. The BH1750 is a rough irradiance proxy (calibration factor compensates); panels run on a fixed resistor, not at maximum power point; energy numbers for the 33 kWp plant are scaled illustrations, not measurements.
