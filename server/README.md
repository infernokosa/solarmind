# SolarMind planner server

A tiny Cloudflare Worker between the app and Claude. It also serves the exported web app, so **one link** gives judges the app with the Claude planner and live Open-Meteo data working. It:

- keeps the Claude API key secret (the app never sees it),
- fixes the model (`claude-haiku-5-5`), the system prompt and the tool list (`src/spec.ts`), so the key can only be used for SolarMind planning,
- checks a shared app token (`X-SolarMind-Token`), limits request size and message count.

The app runs the agent loop and the tools itself; the server only makes one Claude call per step (`POST /v1/plan-step`).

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

```bash
cd server
npm install
npx wrangler login
npx wrangler secret put ANTHROPIC_API_KEY   # from console.anthropic.com → API keys (prepaid credits)
npx wrangler secret put APP_TOKEN           # optional: any long random string
npm run deploy                              # builds the web app (../dist) and deploys both
                                            # → https://solarmind-planner.<you>.workers.dev
```

Check it: open `https://solarmind-planner.<you>.workers.dev/health` → `{"ok":true,"keyConfigured":true}`.

Open `https://solarmind-planner.<you>.workers.dev`: the app finds the planner on the same server by itself (Agent tab shows "Claude Haiku").

- If you set `APP_TOKEN`, give judges `https://solarmind-planner.<you>.workers.dev/?planner=https://solarmind-planner.<you>.workers.dev&token=<APP_TOKEN>` so the token is filled in.
- On the phone app (Expo Go): **Settings → AI planner** → paste the URL (and token) → **Save**.
- If Claude is unreachable, the app says so and the built-in planner continues with the same tools.

Set a monthly spend limit in the Anthropic Console so a leaked token cannot cost more than you allow; rotate `APP_TOKEN` after the competition.

## Run locally

```bash
echo 'ANTHROPIC_API_KEY=sk-ant-...' > .dev.vars   # git-ignored
npm run dev                                       # http://localhost:8787
npm test                                          # handler tests with a fake Claude client
```
