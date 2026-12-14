# SolarMind planner server

A tiny Cloudflare Worker between the app and Qwen 3. It also serves the exported web app, so **one link** gives judges the app with the AI planner and live Open-Meteo data working. It:

- runs the planner on **Qwen 3**: Qwen3 30B-A3B (`@cf/qwen/qwen3-30b-a3b-fp8`, set by `QWEN_MODEL` in `wrangler.toml`; `@cf/qwen/qwen3.8-27b` without it) on Cloudflare Workers AI for the hosted link (no API key, free daily allowance), or Qwen 3 on your own computer through **Ollama** (`wrangler.ollama.toml`), as in the phase-1 proposal. There is no other model: when Qwen's daily allowance is used up, the server says so and the app's built-in planner answers with the same tools and safety rules,
- fixes the system prompt and the tool list (`src/spec.ts`), so the model can only be used for SolarMind planning,
- checks a shared app token (`X-SolarMind-Token`), limits request size and message count.

The app runs the agent loop and the tools itself; the server only makes one model call per step (`POST /v1/plan-step`). For Qwen it translates the app's messages to the Workers AI chat format and back, drops unknown tool names and strips the model's hidden reasoning.

## Device hub (Mokxi simulation, future ESP32 rig)

The same Worker is also the link to the ESP32, so no MQTT broker is needed. A Durable Object (`src/hub.ts`, SQLite-backed, free plan) keeps the latest readings and ~20 min of history per source, and queues approved commands.

| Route | Who | What |
|---|---|---|
| `POST /api/readings/<mokxi\|real>` | ESP32, every 2 s | `{device, panels:{A:{voltage,current,irradiance,moduleTemp,ambientTemp,dust,tilt}, B:{…}}, status:{state,progress,estop,reason?}}` → reply `{now, estop, cmd}` (cmd delivered once) |
| `GET /api/live/<source>` | app, every 1.5 s | latest sample, online flag, e-stop |
| `GET /api/history/<source>?limit=N` | anyone | last N samples |
| `GET /api/devices` | anyone | which sources are online |
| `POST /api/command/<source>` | app (APP_TOKEN) | approved `{action: clean\|tilt, approvedAt, expiresAt}` or `{action:"stop"}` |
| `POST /api/estop/<source>` | app (APP_TOKEN) | `{on:false}` releases the stop |

`mokxi` data is shown in the app as **simulated**, `real` as **measured**. Optional secret `DEVICE_KEY`: the ESP32 must then send it as `X-Device-Key`.

Free-plan budget: one ESP32 posting every 2 s plus one open app is roughly 100k requests per day if left running 24 h, which is the daily free limit. Stop the Mokxi simulation when you are not using it.

## Deploy (free Cloudflare account)

```bash
cd server
npm install
npx wrangler login
npx wrangler secret put APP_TOKEN                          # any long random string (repeat with --name solarmind-planner)
npm run deploy                                             # builds the web app and deploys the same server twice:
                                                           # https://solarmind-qwen.<you>.workers.dev (judge link)
                                                           # https://solarmind-planner.<you>.workers.dev (open link, ESP32)
node scripts/smoke.mjs https://solarmind-qwen.<you>.workers.dev   # quick live check (SOLARMIND_TOKEN env)
node scripts/loop.mjs  https://solarmind-qwen.<you>.workers.dev   # 5 full agent runs
```

Check: `/health` → `{"ok":true,"model":"@cf/qwen/qwen3-30b-a3b-fp8","keyConfigured":true,...}`.

Open the server URL: the app finds the planner on the same server by itself (the Ask AI tab shows "Qwen 3"), once the device has the app token.

- Give judges `https://<server>/?planner=https://<server>&token=<APP_TOKEN>` so the token is filled in.
- On the phone app (Expo Go): **Settings → SolarMind server** → paste the URL (and token) → **Save**.
- Without the token, a small shared allowance (`PUBLIC_DAILY_STEPS` = 40 a day, 10 steps per visitor) uses Qwen 3 too.
- When Qwen's free daily allowance (10k neurons, resets 00:00 UTC) is used up, the server answers `429 {limit:"qwen-daily"}` until the next UTC midnight; the app says so and its built-in planner continues with the same tools, approval point and safety rules (the badge shows "Built-in planner").

Rotate `APP_TOKEN` after the competition.

## Run locally with Ollama (Qwen 3 on your own computer)

```bash
ollama pull qwen3:8b                              # https://ollama.com
cd .. && npx expo export --platform web && cd server
npm run local:ollama                              # http://localhost:8787 → app + planner on local Qwen 3
npx wrangler dev                                  # or: Qwen on Workers AI (runs remotely), http://localhost:8787
npm test                                          # handler tests with fake Workers AI and Ollama servers
```
