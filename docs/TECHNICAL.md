# SolarMind: technical description

**Track:** Green Economy & Energy · **Problem (unchanged from phase 1):** dust and wrong tilt cut solar output in Jordan, and cleaning by schedule wastes water, labour and energy. SolarMind decides *when* a panel is worth cleaning or re-tilting, asks a human, acts, and checks the result.

## 1. System

| Part | Technology | Role |
|---|---|---|
| App | Expo / React Native (Android, iPhone, web) | Agent loop, tools, decisions, approvals, audit log |
| Planner | Claude Haiku (`claude-haiku-5-5`) via our Cloudflare Worker | Turns a goal into steps and tool calls |
| Weather tool | Open-Meteo forecast + air-quality APIs | Rain, wind, irradiance, surface dust for the site |
| Controller link | MQTT over TLS (HiveMQ Cloud) | Telemetry up, approved commands down |
| Rig | ESP32, 2 × 6 V panels, INA219 × 2, BH1750, DS18B20, 2 servos, e-stop | Panel A baseline; Panel B brush + tilt |

## 2. Agent loop

1. **Goal**: the operator types a goal in Arabic or English (e.g. "keep Panel B at maximum output today").
2. **Plan**: Claude replies with a short numbered plan, then calls tools. The server fixes the model, prompt and tool list; the app runs the tools.
3. **Tools** (all return live data, none return fixed answers):
   - `get_panel_readings`: voltage, current, power, expected clean power, residual loss, temperatures, dust, tilt, diagnosis.
   - `get_weather_forecast`: Open-Meteo, fetched on each call.
   - `compare_actions`: the engineering model below.
   - `get_controller_status`: link, data age, actuator state, e-stop, safety blocks.
   - `request_operator_approval`: queues one action; **the run pauses here**.
4. **Approve**: the operator sees the reason, energy numbers and safety state, and approves or rejects within 2 minutes.
5. **Execute**: the app publishes `{action, approvedAt, expiresAt}`; the ESP32 re-checks approval, e-stop and busy state, then moves the servo.
6. **Evaluate**: the app compares residual loss before/after on matched conditions; the planner is told the outcome and reports it.

A background rule loop (every 2 s) runs the same model and safety checks, so the system still monitors and proposes without a goal, and a built-in planner replaces Claude if the server is down.

## 3. Decision model

- Expected clean power (PVWatts-style): P_exp = P_rated × G/1000 × (1 − 0.004 × (T_cell − 25)) × k, with T_cell = T_module + 3·G/1000 and k a per-panel calibration factor learned on clean panels.
- Residual loss r = 1 − P_meas / P_exp, evaluated only above an irradiance threshold, averaged over recent samples. The clean baseline Panel A separates soiling from weather.
- Diagnosis: clouds (low light, no action), soiling (persistent deficit + dust or dirty baseline), hot spot (thermal pixel > median + 10 °C → inspect, never clean), high temperature, unexplained loss (check first), sensor fault.
- Options compared by net energy over 24 h: gain from cleaning (r minus 2 % model error), gain from tilting to the 28° optimum, minus the motor energy; "wait" is always an option.
- Weather rules: skip cleaning if rain ≥ 60 % within 6 h, or if a dust peak > 150 µg/m³ is coming; block all motion if gusts > 45 km/h.

## 4. Safety (deterministic, outside the model)

- The model cannot move hardware; it can only create an approval request.
- App: link loss, stale data (> 6 s), sensor fault, e-stop and high wind block motion and withdraw pending requests.
- ESP32: refuses commands with missing/expired approval, during e-stop, or while busy; stops on WiFi/MQTT loss and on time limits (clean 15 s, tilt 8 s); a hardware e-stop cuts servo power.

## 5. Running it

- **Judges:** one Cloudflare Worker link serves the web app and the planner; it runs the full agent with simulated panel data (labelled) and the real Open-Meteo and Claude tools; demo scenarios inject dust, clouds, hot spots, faults and link loss.
- **Rig:** the same app in "Real hardware" mode; the Hardware tab shows a bring-up checklist, raw MQTT messages, calibration and motion tests.

## 6. Limits

The BH1750 is a rough irradiance proxy (calibration factor compensates); panels run on a fixed resistor, not at maximum power point; energy numbers for the 33 kWp plant are scaled illustrations, not measurements; the demo TLS link does not verify the broker certificate.
