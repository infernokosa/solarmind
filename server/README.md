# SolarMind planner server

A tiny Cloudflare Worker between the app and the language model. It also serves the exported web app, so **one link** gives judges the app with the AI planner and live Open-Meteo data working. It:

- runs the planner on **Qwen 3** (`@cf/qwen/qwen3.8-27b`) through Cloudflare Workers AI (`src/qwen.ts`): no API key, free daily allowance; or on Claude Haiku when `LLM` is not `qwen` (key kept secret on the server),
- fixes the system prompt and the tool list (`src/spec.ts`), so the model can only be used for SolarMind planning,
- checks a shared app token (`X-SolarMind-Token`), limits request size and message count.

The app runs the agent loop and the tools itself; the server only makes one model call per step (`POST /v1/plan-step`). For Qwen it translates the app's messages to the Workers AI chat format and back, drops unknown tool names and strips the model's hidden reasoning.

## Device hub (Wokwi and the real ESP32)

The same Worker is also the link to the ESP32, so no MQTT broker is needed. A Durable Object (`src/hub.ts`, SQLite-backed, free plan) keeps the latest readings and ~20 min of history per source, and queues approved commands.

| Route | Who | What |
|---|---|---|
| `POST /api/readings/<wokwi\|real>` | ESP32, every 2 s | `{device, panels:{A:{voltage,current,irradiance,moduleTemp,ambientTemp,dust,tilt}, B:{…}}, status:{state,progress,estop,reason?}}` → reply `{now, estop, cmd}` (cmd delivered once) |
| `GET /api/live/<source>` | app, every 1.5 s | latest sample, online flag, e-stop |
| `GET /api/history/<source>?limit=N` | anyone | last N samples |
| `GET /api/devices` | anyone | which sources are online |
| `POST /api/command/<source>` | app (APP_TOKEN) | approved `{action: clean\|tilt, approvedAt, expiresAt}` or `{action:"stop"}` |
| `POST /api/estop/<source>` | app (APP_TOKEN) | `{on:false}` releases the stop |

`wokwi` data is shown in the app as **simulated**, `real` as **measured**. Optional secret `DEVICE_KEY`: the ESP32 must then send it as `X-Device-Key`.

Free-plan budget: one ESP32 posting every 2 s plus one open app is roughly 100k requests per day if left running 24 h, which is the daily free limit. Stop the Wokwi simulation when you are not using it.

## Deploy (free Cloudflare account)

Qwen 3 version (main):

```bash
cd server
npm install
npx wrangler login
npx wrangler secret put APP_TOKEN -c wrangler.qwen.toml   # any long random string
npm run deploy:qwen                                       # builds the web app and deploys
                                                          # → https://solarmind-qwen.<you>.workers.dev
node scripts/smoke.mjs https://solarmind-qwen.<you>.workers.dev   # quick live check (SOLARMIND_TOKEN env)
node scripts/loop.mjs  https://solarmind-qwen.<you>.workers.dev   # 5 full agent runs
```

Claude version (`wrangler.toml`, worker `solarmind-planner`): `npx wrangler secret put ANTHROPIC_API_KEY`, `npx wrangler secret put APP_TOKEN`, `npm run deploy`. Set a monthly spend limit in the Anthropic Console.

Check: `/health` → `{"ok":true,"model":"@cf/qwen/qwen3.8-27b","keyConfigured":true}`.

Open the server URL: the app finds the planner on the same server by itself (the Ask AI tab shows "Qwen 3", or "Claude Haiku (backup)" when Qwen's daily limit is used up), once the device has the app token.

- Give judges `https://<server>/?planner=https://<server>&token=<APP_TOKEN>` so the token is filled in.
- On the phone app (Expo Go): **Settings → SolarMind server** → paste the URL (and token) → **Save**.
- If Qwen fails or its daily allowance is used up, the Qwen worker passes the step to the Claude worker through the `CLAUDE` service binding (same app token) until the next UTC midnight; the app shows "Claude Haiku (backup)". Without the binding, or if both fail, the built-in planner continues with the same tools.

Rotate `APP_TOKEN` after the competition.

## Run locally

```bash
npx wrangler dev -c wrangler.qwen.toml            # Qwen (Workers AI runs remotely), http://localhost:8787
# Claude: echo 'ANTHROPIC_API_KEY=sk-ant-...' > .dev.vars && npm run dev
npm test                                          # handler tests with fake Claude and Qwen clients
```
