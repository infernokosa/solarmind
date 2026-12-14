"""SolarMind operator dashboard (Streamlit), as planned in the phase-1 proposal.

A small second view on the same live system as the web app:
  - Status: the SolarMind server (Qwen 3 planner, device hub) and the NOAA GFS forecast with the weather safety rules
  - Site history: NASA POWER through our server
  - Expected power: pvlib PVWatts, the same equations the agent uses
  - Evaluation: the 30 held-out cases (dashboard/eval.json, written by `npm run eval`)
  - Approval and emergency stop: the device hub that the ESP32 polls

The agent itself (goal → plan → tools → approval → evaluation) runs in the web app; this dashboard
does not move anything without the same app token, and no physical rig was built for this prototype.

    pip install -r dashboard/requirements.txt
    streamlit run dashboard/app.py
"""
from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pandas as pd
import pvlib
import requests
import streamlit as st

HERE = Path(__file__).parent
DEFAULT_SERVER = "https://solarmind-planner.solarmind-planner.workers.dev"
SITE = {"name": "Irbid, Jordan", "lat": 32.5556, "lon": 35.85}
RATED_W, GAMMA, IRR_MIN, LOSS_LOOK = 5.0, -0.004, 200, 8.0  # same constants as src/pv.ts

st.set_page_config(page_title="SolarMind dashboard", page_icon="☀️", layout="wide")
st.title("☀️ SolarMind operator dashboard")
st.caption(
    "Team ROOTICE · Green Economy & Energy. A Streamlit view on the same live server as the web app. "
    "Panel data in this prototype is simulated (no physical rig was built); the forecast, NASA POWER and the Qwen 3 planner are live."
)

with st.sidebar:
    server = st.text_input("SolarMind server", DEFAULT_SERVER).rstrip("/")
    token = st.text_input("App token (only for approval / emergency stop)", type="password")
    st.markdown("The AI agent itself runs in the web app: [open it](%s)" % server)


@st.cache_data(ttl=60, show_spinner=False)
def get_json(url: str, timeout: int = 20):
    r = requests.get(url, timeout=timeout)
    r.raise_for_status()
    return r.json()


def safe(fn, *a, **k):
    try:
        return fn(*a, **k), None
    except Exception as e:  # network errors are shown, never hidden
        return None, str(e)[:200]


tab_status, tab_climate, tab_pv, tab_eval, tab_hub = st.tabs(
    ["Status & forecast", "Site history (NASA POWER)", "Expected power (pvlib)", "Evaluation (30 cases)", "Approval & emergency stop"]
)

# ---------------------------------------------------------------- status + forecast
with tab_status:
    health, err = safe(get_json, f"{server}/health")
    c1, c2, c3, c4 = st.columns(4)
    if health:
        m = str(health.get("model", "?"))
        c1.metric("Planner model", "Qwen3 30B-A3B" if "30b-a3b" in m else "Qwen3.8 27B" if "3.8-27b" in m else m.split("/")[-1])
        c2.metric("Qwen 3 today", "paused (limit)" if health.get("qwenPaused") else "available")
        c3.metric("Device hub", "on" if health.get("hub") else "off")
        c4.metric("Open-link steps/day", health.get("publicSteps", 0))
        if health.get("qwenPaused"):
            st.info("Qwen 3 used its free daily allowance on Cloudflare (resets 00:00 UTC); the web app's built-in planner answers with the same tools until then.")
    else:
        st.error(f"Server not reachable: {err}")

    st.subheader(f"NOAA GFS forecast, next 24 h · {SITE['name']}")
    q = f"latitude={SITE['lat']}&longitude={SITE['lon']}&hourly=precipitation_probability,shortwave_radiation,wind_gusts_10m,temperature_2m&forecast_days=2&timezone=auto"
    wx, err = safe(get_json, f"https://api.open-meteo.com/v1/gfs?{q}")
    if wx:
        h = pd.DataFrame(wx["hourly"])
        h["time"] = pd.to_datetime(h["time"])
        now = pd.Timestamp.now(tz=wx.get("timezone", "UTC")).tz_localize(None).floor("h")
        h = h[h["time"] >= now].head(24).set_index("time")
        rain6 = h["precipitation_probability"].head(6).max()
        gust = h["wind_gusts_10m"].head(12).max()
        a, b, c = st.columns(3)
        a.metric("Max rain chance, next 6 h", f"{rain6:.0f} %")
        b.metric("Max gust, next 12 h", f"{gust:.0f} km/h")
        verdict = "blocked (gusts > 45 km/h)" if gust > 45 else "skip cleaning (rain ≥ 60 % within 6 h)" if rain6 >= 60 else "allowed"
        c.metric("Weather rules", verdict)
        st.line_chart(h[["shortwave_radiation"]].rename(columns={"shortwave_radiation": "Irradiance (W/m²)"}))
        st.line_chart(h[["precipitation_probability", "wind_gusts_10m"]].rename(columns={"precipitation_probability": "Rain chance (%)", "wind_gusts_10m": "Gusts (km/h)"}))
        st.caption("Weather data by Open-Meteo.com (CC BY 4.0), NOAA GFS model. Same rules as the agent: no cleaning if rain ≥ 60 % within 6 h, no motion if gusts > 45 km/h.")
    else:
        st.error(f"Open-Meteo not reachable: {err}")

# ---------------------------------------------------------------- NASA POWER
with tab_climate:
    cl, err = safe(get_json, f"{server}/api/climate?lat={SITE['lat']}&lon={SITE['lon']}", 30)
    if cl:
        p = cl["properties"]["parameter"]
        df = pd.DataFrame({"sun": p["ALLSKY_SFC_SW_DWN"], "rain": p["PRECTOTCORR"], "tmax": p["T2M_MAX"], "wind": p["WS10M_MAX"]})
        df.index = pd.to_datetime(df.index, format="%Y%m%d")
        df = df.where(df > -900)
        today = pd.Timestamp(datetime.now(timezone.utc).date())
        recent = df[df.index >= today - timedelta(days=35)]
        wet = recent[recent["rain"] >= 1]
        since = (today - wet.index.max()).days if len(wet) else None
        season = df[(df.index >= today - timedelta(days=380)) & (df.index < today - timedelta(days=350))]["sun"].dropna()
        sun = season if len(season) >= 20 else df["sun"].dropna().tail(30)
        a, b, c, d = st.columns(4)
        a.metric("Days since rain ≥ 1 mm", "none in 35 days" if since is None else since)
        b.metric("Rain days (35 d)", len(wet))
        c.metric("Mean sun (kWh/m²/day)", f"{sun.mean():.2f}")
        d.metric("Yield (kWh/kWp/day)", f"{sun.mean() * 1.1 * 0.8:.2f}", f"{sun.mean() * 1.1 * 0.8 - 5:+.2f} vs 5 assumed", delta_color="off")
        st.caption(f"Sun from {sun.index.min():%Y-%m-%d} to {sun.index.max():%Y-%m-%d} (same season last year: NASA publishes daily sun weeks late). Yield = sun × 1.10 tilt gain × 0.80 performance ratio.")
        st.bar_chart(recent["rain"].rename("Rain (mm/day), last 35 days"))
    else:
        st.error(f"NASA POWER not reachable through the server: {err}")

# ---------------------------------------------------------------- pvlib
with tab_pv:
    st.write("Expected clean-panel power with pvlib (PVWatts DC + Sandia cell temperature), then the residual loss the agent uses.")
    a, b, c = st.columns(3)
    g = a.slider("Irradiance (W/m²)", 0, 1200, 850, 10)
    tm = b.slider("Module temperature (°C)", -5, 75, 40)
    pm = c.number_input("Measured power, Panel B (W)", 0.0, 10.0, 3.40, 0.05)
    tc = float(pvlib.temperature.sapm_cell_from_module(tm, g, deltaT=3))
    pe = float(pvlib.pvsystem.pvwatts_dc(g, tc, pdc0=RATED_W, gamma_pdc=GAMMA, temp_ref=25.0))
    x, y, z = st.columns(3)
    x.metric("Cell temperature", f"{tc:.1f} °C")
    y.metric("Expected clean power", f"{pe:.2f} W")
    if g < IRR_MIN or pe <= 0:
        z.metric("Residual loss", "not judged", f"light below {IRR_MIN} W/m²")
    else:
        r = (1 - pm / pe) * 100
        z.metric("Residual loss", f"{r:.1f} %")
        st.info("Above 8 % for a sustained period, the agent looks for a cause (dust, tilt, hot spot, sensor) and compares clean / tilt / wait by net energy." if r > LOSS_LOOK else "Within normal range: the agent keeps monitoring.")
    st.caption("The app computes the same equations in TypeScript (src/pv.ts); docs/PVLIB-CHECK.md shows they match pvlib on 42 points.")

# ---------------------------------------------------------------- evaluation
with tab_eval:
    path = HERE / "eval.json"
    if path.exists():
        ev = json.loads(path.read_text())
        n = ev["total"]
        s = pd.DataFrame({
            "Correct": [ev["score"][k] for k in ("agent", "agentNoWeather", "schedule", "threshold")],
            "Unsafe moves": [ev["unsafe"][k] for k in ("agent", "agentNoWeather", "schedule", "threshold")],
        }, index=["SolarMind decision model", "Without the forecast", "Clean every 7 days", "Threshold (< 85 %)"])
        st.bar_chart(s[["Correct"]], horizontal=True, sort=False)
        st.dataframe(s.assign(Correct=s["Correct"].map(lambda v: f"{v}/{n}")), use_container_width=True)
        st.caption(f"{n} held-out cases labelled before the agent was run; {ev['safetyCases']} safety cases. With ±{ev['noisy']['noisePct']} % sensor noise: {ev['noisy']['correct']}/{ev['noisy']['trials']}. Generated {ev['ranAt'][:10]} by `npm run eval`. The AI planner's own score (Qwen 3, cases typed in words) is in docs/EVAL-LLM.md.")
        st.dataframe(pd.DataFrame(ev["rows"]).set_index("id"), use_container_width=True)
    else:
        st.warning("Run `npm run eval` in the project root to write dashboard/eval.json.")

# ---------------------------------------------------------------- hub: approval + e-stop
with tab_hub:
    st.write(
        "The device hub on our server is where approved commands wait for the ESP32 and where the emergency stop is held. "
        "No physical rig was built for this prototype, so no device is expected online; in the web demo the rig is simulated inside the app."
    )
    dev, err = safe(get_json, f"{server}/api/devices")
    if dev is not None:
        rows = []
        for src, v in (dev.items() if isinstance(dev, dict) else []):
            if isinstance(v, dict):
                seen = v.get("lastSeen") or 0
                rows.append({"source": src, "online": v.get("online", False), "last seen": datetime.fromtimestamp(seen / 1000, timezone.utc).strftime("%Y-%m-%d %H:%M UTC") if seen else "never", "e-stop": v.get("estop", False)})
        if rows:
            st.dataframe(pd.DataFrame(rows), use_container_width=True, hide_index=True)
        else:
            st.json(dev)
    else:
        st.error(f"Hub not reachable: {err}")

    src = st.selectbox("Device", ["mokxi", "real"], help="mokxi = the ESP32 simulated on Mokxi; real = a future physical rig")
    col1, col2, col3 = st.columns(3)
    hdr = {"Content-Type": "application/json", "X-SolarMind-Token": token}

    def post(path: str, body: dict):
        if not token:
            st.warning("Enter the app token in the sidebar first.")
            return
        r = requests.post(f"{server}{path}", headers=hdr, data=json.dumps(body), timeout=15)
        (st.success if r.ok else st.error)(f"{r.status_code}: {r.text[:200]}")

    if col1.button("Approve: clean Panel B", help="Queues one clean command that expires in 2 minutes; the ESP32 re-checks it before moving."):
        now = int(time.time() * 1000)
        post(f"/api/command/{src}", {"action": "clean", "approvedAt": now, "expiresAt": now + 120_000})
    if col2.button("🛑 Emergency stop", type="primary"):
        post(f"/api/command/{src}", {"action": "stop"})
    if col3.button("Release emergency stop"):
        post(f"/api/estop/{src}", {"on": False})
    st.caption("The proposals with their reasons, energy numbers and Approve / Reject come from the AI agent in the web app (Ask AI tab). Safety is enforced by the app and the ESP32, never by this dashboard.")
