# SolarMind user guide

Team ROOTICE · RoboCraft 2.0.0 · Green Economy & Energy

> **بالعربي باختصار:** افتح الرابط، اكتب سؤالك بتبويب **Ask AI** واضغط **Ask / اسأل**. الوكيل بيعمل خطة، بيستخدم أدوات حقيقية (طقس NOAA GFS، تاريخ NASA POWER، نموذج الطاقة)، وبيوقف يستنى موافقتك قبل أي حركة. الألواح بالعرض محاكاة ومكتوب عليها هيك.

## 1. Links

| What | Link | Notes |
|---|---|---|
| **Judge link** | sent in our submission form | Opens the app with the access key already filled in, so the AI planner (Qwen 3) answers. |
| Open link | https://solarmind-planner.solarmind-planner.workers.dev | Same app; Qwen 3 within a small shared daily share, then the built-in planner. |
| Code | https://github.com/infernokosa/solarmind | README, technical description, data, evaluation. |

Works in any browser on a phone or a computer. Nothing to install.

## 2. Two-minute tour

1. The app opens on **Ask AI**. Tap an example (for example `هل لوح B بحاجة تنظيف اليوم؟` or `How much money will I save?`) or type your own question, then press **Ask / اسأل**.
2. The short answer appears in a card. Open **How it got there** to see the plan, every tool call (tap one to see the data it returned) and the decision.
3. When the agent proposes an action, a **Needs your approval** card appears with the reason, energy numbers and safety state. Press **Approve** or **Reject**. Requests expire after 2 minutes.
4. After an approved action the simulated rig moves and the agent reports the measured result (loss before → after).
5. **Settings → Demo scenarios**: try *Dust storm*, *Hot spot*, *Sensor fault*, *Link lost*, then ask again. **Settings → Weather**: *Live* (real forecast) or a labelled demo weather.
6. **Test** tab: type any situation (sun, dirt, dust, tilt, rain, wind, faults) and press **Decide**, or **Run all 30 cases** for the held-out test set.
7. **60 panels** tab: a simulated 33 kWp plant in 3 groups sharing one cleaning robot. Press **Ask the AI agent to plan the plant**, approve a job, and watch it re-evaluate.

## 3. What is live and what is simulated

| Live (real data, fetched on each call) | Simulated (labelled "simulated" in the app) |
|---|---|
| Qwen 3 planner (Cloudflare Workers AI) | Panel A / Panel B readings (built-in demo rig) |
| NOAA GFS forecast and dust via Open-Meteo | The 60-panel plant |
| NASA POWER site history (rain, sun) | Robot and motor movements |

No physical rig was built for this prototype. The ESP32 code is written and sits under **Settings → Data source → Future hardware link**; it is not used in the demo.

## 4. The model badge

The badge at the top of **Ask AI** says which planner answers:

- **Qwen 3**: the AI planner on Cloudflare Workers AI.
- **Built-in planner (Qwen 3 limit reached)**: Qwen 3's free daily allowance on Cloudflare is used up (it resets at 00:00 UTC, 3 AM Jordan time). The app's built-in planner then answers with the same tools, approval step and safety rules, and says so in the steps.

## 5. Streamlit dashboard (optional)

A second view on the same live server: status, NOAA GFS forecast with the weather safety rules, NASA POWER, expected power with pvlib, the 30-case evaluation, and the device hub's emergency stop.

```bash
git clone https://github.com/infernokosa/solarmind && cd solarmind
pip install -r dashboard/requirements.txt
streamlit run dashboard/app.py          # opens http://localhost:8501
```

The Approve / Emergency stop buttons need the app token and only reach the device hub; no device is online in this prototype.

## 6. Run Qwen 3 on your own computer (optional, Ollama)

```bash
ollama pull qwen3:8b                     # https://ollama.com
npm install && npx expo export --platform web
cd server && npm install && npm run local:ollama     # opens http://localhost:8787
```

The same app, tools and approval step, with Qwen 3 running locally. On a computer without a GPU each step takes minutes.

## 7. Check the numbers yourself

```bash
npm install
npm run eval                             # 30 held-out cases → docs/EVAL.md
cd server && npm install && npm test     # server tests (no network needed)
pip install pvlib && npx tsx scripts/pv-dump.ts > /tmp/pv.json && python scripts/pvlib_check.py /tmp/pv.json
```

## 8. If something looks wrong

| You see | Why | What to do |
|---|---|---|
| "Load failed" on an iPhone | the phone dropped the connection | The app retries by itself; press **Ask** again if needed. |
| "Built-in planner (Qwen 3 limit reached)" | Qwen's free daily allowance is used up | Expected; the built-in planner answers. Qwen is back after 3 AM Jordan time. |
| "This open link has used its small daily share of Qwen 3" | the open link (no access key) has a small shared daily share | The built-in planner answers; the judge link from the submission form keeps Qwen 3. |
| Weather says "Demo" | a demo weather is chosen | **Settings → Weather → Live**. |
| Hardware tab with simulated values | the demo rig is simulated | Expected; the physical rig was not built. |
| NASA history not available | NASA POWER did not answer | The agent carries on with the other tools and says so. |
