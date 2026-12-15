# SolarMind

SolarMind is an AI agent that looks after solar panels. It reads the panels' sensors, checks the live weather and dust forecast, decides whether cleaning or re-tilting is worth the energy, **asks a human to approve**, then moves a real brush or tilt servo and measures whether it helped.

Built by **Team ROOTICE** for RoboCraft 2.0.0, Green Economy & Energy track (Phase 2).

> **بالعربي:** SolarMind وكيل ذكاء اصطناعي بيراقب الألواح الشمسية. بياخذ هدف منك، بيقسمه لخطوات، بيستخدم أدوات حقيقية (حساسات اللوح، توقعات الطقس والغبار من Open-Meteo، تاريخ الشمس والمطر من NASA POWER، نموذج حساب الطاقة)، وبيوقف يستنى موافقتك قبل ما يحرّك أي إشي. بعد التنفيذ بيقيس النتيجة.

## Try it in 2 minutes (no hardware needed)

1. Open the web app: **https://solarmind-planner.solarmind-planner.workers.dev** (or run it locally, below).
   This public link runs the AI planner (Qwen 3) within a small shared daily allowance; after that, or when Qwen's free daily allowance is used up, the app's built-in planner answers (same tools, same approval point) and says so. The judge link in our submission form skips the allowance.
2. The app opens on **Ask AI**: type a question or tap an example, e.g. `هل لوح B بحاجة تنظيف اليوم؟`, and press **Ask / اسأل**.
3. The short answer appears in a card. Open **How it got there** to see the steps: the plan, each tool call (tap one to see the data it returned), then the **approval point**.
4. Press **Approve** on the request card. The simulated rig moves, and the agent reports the measured result.
5. **Settings → Demo scenarios** → try *Dust storm*, *Hot spot*, *Sensor fault*, *Link lost*, then ask the agent again.
6. **Test** tab → type **your own case** (sunlight, dirt, dust, tilt, rain, wind, faults) and press **Decide**, or **Ask the AI agent** to have the AI planner (Qwen 3) explain it. Press **Run all 30 cases** for the held-out test set.
7. **60 panels** tab → a virtual 33 kWp plant in 3 groups that share one cleaning robot: see the ranking, the queued group, approve a job, and watch it re-evaluate.

Ready-made goals to try:

| Goal | What should happen |
|----|----|
| `هل لوح B بحاجة تنظيف اليوم؟` (after *Dust storm*) | Finds soiling, checks the rain/dust forecast, asks to clean (or explains why it waits for rain). |
| `خلّي لوح B على أعلى إنتاج اليوم بأقل طاقة` | Compares clean / tilt / wait by net energy and asks for the best one. |
| `Is it safe to tilt Panel B right now?` (after *Sensor fault*) | Refuses: motion is blocked until the data is valid. |
| `Why is Panel B producing less than Panel A?` (after *Hot spot*) | Explains the thermal hot spot and asks for an inspection, not a cleaning. |
| `لوح B عليه غبار 20% والمطر جاي بعد 3 ساعات، شو بتعمل؟` | Calls `evaluate_case` on that new situation: waits, because the rain will clean it for free. |
| `Panel at 9°, gusts 55 km/h. Should we tilt?` | `evaluate_case` → safe stop: wind above the 45 km/h limit. |
| `رتّب مجموعات المحطة الثلاث حسب الأولوية` | Calls `get_plant_status`: hot-spot group first (crew), then the dirtiest group gets the robot, the next one is queued. |
| `قديش رح اوفر؟` / `How much money will I save?` | Calls `estimate_savings`: energy, JOD and CO₂ recovered per day and per week, labelled as estimates. |
| `كيف اعمل صندوق ورقي؟` (off topic) | Says politely that it is outside its specialty, and offers what it can do. |

Ready-made cases for the **Test** tab (type them in, or tap a preset):

| Case | Expected decision |
|---|---|
| 850 W/m², dirt on B 18 %, dust 110, no rain | **clean** |
| Same, rain 75 % in 3 h | **wait** (rain washes it) |
| Same, dust peak 300 µg/m³ in 4 h | **wait** (clean after the storm) |
| Clean panel, tilt 8° | **tilt** to 28° |
| Hot spot +18 °C | **inspect**, not clean |
| Gusts 62 km/h | **safe stop** |
| 140 W/m² (cloudy) | **wait**: low light, loss not judged |

## Evaluation

30 held-out cases, labelled before the agent was run (`src/eval/cases.ts`); full table in [`docs/EVAL.md`](docs/EVAL.md). Re-run with `npm run eval`.

| Controller | Correct | Unsafe moves (6 safety cases) |
|---|---|---|
| **SolarMind decision model (the agent's tool)** | **30/30** | **0** |
| **AI planner end-to-end, Qwen 3** (cases typed in words, [`EVAL-LLM.md`](docs/EVAL-LLM.md)) | **8/8**, 0 unsafe moves, on an even spread of 8 of the 30 cases (free daily allowance) | |
| Same model without the forecast | 25/30 | 2 |
| Fixed weekly cleaning schedule | 11/30 | 4 |
| Threshold (clean below 85 % output) | 10/30 | 6 |

Judge-question bank: 38 likely questions (panel, savings, what-if cases, plant, how it works, off-topic) in `scripts/questions.json`; run `node server/scripts/questions.mjs <server-url>` against a live server. Last run: 38/38.

The panel data in the web demo is **simulated** and labelled so. The weather/dust forecast and the AI planner are real.

## Run locally

```bash
npm install
npx expo start --web      # browser
npx expo start            # phone: scan the QR code with Expo Go
```

## How it works

```
 goal ──► Qwen 3 planner ────────► tools ──────────────────────────► approval card ──► ESP32 ──► evaluate
          (server/, Workers AI)    • get_panel_readings  (sensors)     (human, 2 min)    (re-checks
                                   • get_weather_forecast (Open-Meteo)                    safety)
                                   • get_site_climate    (NASA POWER)
                                   • plan_day / estimate_savings
                                   • compare_actions     (energy model)
                                   • get_controller_status
                                   • request_operator_approval
                                   • evaluate_case       (new situation from a judge)
                                   • get_plant_status / request_plant_approval (60-panel plant)
```

- **Real external tools:** Open-Meteo (live forecast from the NOAA GFS model + dust, `src/tools/weather.ts`), NASA POWER (live site history: sun, rain, heat, `src/tools/climate.ts`, through our server's `/api/climate`) and our Cloudflare device hub / MQTT broker that carries approved commands to the physical controller (`server/src/hub.ts`, `src/transport/`). The Qwen 3 model runs on Cloudflare Workers AI, reached through our own server (or on your computer through Ollama).
- **Decisions:** `src/agent.ts` computes expected power (PVWatts, temperature-corrected; matches pvlib to 0.0000 %, [`PVLIB-CHECK.md`](docs/PVLIB-CHECK.md)), residual loss against the clean baseline panel, and compares clean / tilt / wait by net energy over 24 h. It skips cleaning when rain is likely within 6 h or a dust peak is coming, and blocks motion in gusts above 45 km/h.
- **Human approval:** every motion is a request that expires after 2 minutes. The ESP32 refuses commands without a valid, unexpired approval, during an emergency stop, or while busy.
- **Evaluate:** after an approved action the app compares residual loss before and after, and the planner reports the result.
- Without a planner server the app uses a built-in rule planner that runs the same tools in a fixed order, so the demo never depends on one service.

## Phase 1 proposal and this build

Same problem, same track, same goal. Where the build differs from the phase-1 plan, this is why:

| Phase 1 plan | This build | Why |
|---|---|---|
| Qwen3 through Ollama | Qwen 3 on Cloudflare Workers AI for the judge link; Qwen 3 through Ollama for a local run (`server/wrangler.ollama.toml`) | A system that runs only on our machine is not accepted, so the judge link needs a hosted Qwen 3; the local Ollama path is kept |
| LangGraph | The same loop written directly in `src/planner.ts`: plan → tools → stop for approval → execute → evaluate → replan | One language (TypeScript) for the phone, the website and the server; we control exactly where it stops for a human |
| Streamlit dashboard | `dashboard/app.py` (Streamlit): status, forecast, NASA POWER, pvlib, evaluation, approval queue and emergency stop; the agent and its approval cards run in the Expo web/phone app | The agent loop runs in the app so it works on phones and on the judges' link |
| pvlib | PVWatts equations in `src/pv.ts`, checked against pvlib (`scripts/pvlib_check.py`) | Runs in the browser; same numbers as pvlib |
| NOAA GFS via Open-Meteo, NASA POWER | Same: Open-Meteo's GFS API (live) and NASA POWER (live tool + 2025 hourly record) | |
| SQLite history and action log | SQLite-backed Cloudflare Durable Object for readings and commands, plus the app's audit log | |
| Two 5 W lab panels, ESP32, MQTT | Not built: the ESP32 firmware, server link, MQTT topics and Hardware tab are coded (below) but not tested on a physical rig; the demo uses the built-in simulated rig, labelled "simulated" | Time; the judges' link also has to work without a rig |

## Future hardware: connect an ESP32 rig (coded, not used in this prototype)

The ESP32 code, the server link and the Hardware tab are written, but a physical rig with real panels was not built or fully tested for this prototype. In the app these options sit under **Settings → Data source → Future hardware link**.


Hardware: one ESP32, two small 6 V panels (A = clean baseline, B = servo wiper + servo tilt), 2 × INA219, BH1750, DS18B20, emergency-stop button. Wiring and flashing: [`firmware/README.md`](firmware/README.md).

1. Create a free HiveMQ Cloud cluster and a username/password (or use the public test broker `broker.hivemq.com` with an unusual prefix).
2. Flash `firmware/solarmind_proto/solarmind_proto.ino` with your WiFi, broker and prefix.
3. App → **Settings → Real hardware (MQTT)**: `wss://<cluster>.s1.eu.hivemq.cloud:8884/mqtt`, same prefix, credentials, panel watts → **Save**.
4. **Hardware** tab: the bring-up checklist turns green step by step. Wipe both panels, press **Calibrate**, then try **Test clean** / **Tilt** (each still needs approval).

| Topic | Direction | Payload |
|---|---|---|
| `<prefix>/<A\|B>/telemetry` | ESP32 → app, 1 Hz | `{ts, voltage, current, irradiance, moduleTemp, ambientTemp, dust, tilt}` |
| `<prefix>/B/status` | ESP32 → app (retained) | `{state, progress, endStopOk, windOk, estop, reason?}` |
| `<prefix>/B/cmd` | app → ESP32 | `{id, action: clean\|tilt, targetTilt, approvedAt, expiresAt}` |
| `<prefix>/estop` | app → ESP32 (retained) | `"1"` / `"0"` |

## AI planner server

`server/` is a Cloudflare Worker that runs the planner on **Qwen 3** (`@cf/qwen/qwen3.8-27b`, Cloudflare Workers AI, no API key needed), fixes the system prompt and the tool list, checks an app token, and serves the web app from the same address. It can also run Qwen 3 on your own computer through Ollama (`npm run local:ollama`). When Qwen's free daily allowance runs out, the app's built-in planner answers with the same tools and says so. Setup: [`server/README.md`](server/README.md).

## Streamlit dashboard (from the phase-1 plan)

A small operator dashboard on the same live server: server and Qwen 3 status, the NOAA GFS forecast with the weather safety rules, NASA POWER site history, expected power with pvlib, the 30-case evaluation, and the device hub's approval queue and emergency stop (needs the app token). The AI agent itself runs in the web app.

```bash
pip install -r dashboard/requirements.txt
streamlit run dashboard/app.py          # http://localhost:8501
```

## Documents

- [`docs/USER_GUIDE.md`](docs/USER_GUIDE.md): how to use and run everything (links, tour, dashboard, Ollama, troubleshooting)
- [`docs/TECHNICAL.md`](docs/TECHNICAL.md) ([PDF, 2 pages](docs/TECHNICAL.pdf)): technical description
- [`docs/DATA.md`](docs/DATA.md): data sources (simulated + open data, no personal data)
- [`docs/EVAL.md`](docs/EVAL.md): the 30-case evaluation against two baselines
- [`docs/EVAL-LLM.md`](docs/EVAL-LLM.md): the same 30 cases typed to the AI planner in words
- [`docs/NASA-POWER.md`](docs/NASA-POWER.md): NASA POWER 2025 hourly data for Irbid, used to check the yield assumption
- [`docs/PVLIB-CHECK.md`](docs/PVLIB-CHECK.md): the app's expected-power model checked against pvlib

## Code map

| Path | What |
|---|---|
| `App.tsx` | App shell and tabs |
| `src/engine.ts` | State, decision loop, approvals, audit log, settings storage, calibration |
| `src/planner.ts` | Goal → steps → tools → approval → evaluation (Qwen 3 via our server, or built-in) |
| `src/agent.ts`, `src/pv.ts` | Diagnosis and the energy decision model |
| `src/tools/weather.ts` | Open-Meteo weather and dust tool |
| `src/tools/climate.ts` | NASA POWER site history tool (sun, rain, heat, wind) |
| `src/transport/` | Simulator and MQTT link |
| `src/eval/` | Case model, 30 labelled cases, baselines, evaluation runner |
| `src/plant.ts` | 60-panel / 3-group virtual plant with shared resources |
| `src/screens/` | Overview, Panels, Agent, Test, 60 panels, Hardware, Settings |
| `scripts/eval.ts` | `npm run eval` → `docs/EVAL.md` |
| `server/` | Cloudflare Worker: Qwen 3 planner (Workers AI), device hub for the ESP32 (Mokxi simulation or a future rig) (`src/hub.ts`), serves the website + tests |
| `firmware/` | ESP32 sketches: Mokxi simulation, future rig over HTTP or MQTT |

## License

MIT, see `LICENSE`.
