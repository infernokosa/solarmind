# Data sources

SolarMind uses **no personal data**. Nothing about users is collected or sent anywhere.

| Data | Source | Type | Where it is used |
|---|---|---|---|
| Panel readings in the web demo (voltage, current, irradiance, temperatures, dust, tilt, thermal image, photo) | `src/transport/simulator.ts` | **Synthetic**, generated in the app from simple physics (irradiance, temperature coefficient, soiling build-up). Every sample is tagged `simulated`. | Demo and judging |
| Panel readings on the rig | Our ESP32 sensors (INA219, BH1750, DS18B20) | Measured on our own lab panels, tagged `measured` | Hardware demo |
| Weather forecast (temperature, cloud, rain probability, wind, irradiance) | NOAA GFS model through the [Open-Meteo GFS API](https://open-meteo.com/en/docs/gfs-api) (Open-Meteo default forecast if GFS has a gap) | Open data (NOAA), free for non-commercial use | Decision timing, wind safety |
| Surface dust and aerosol optical depth | [Open-Meteo Air Quality API](https://open-meteo.com/en/docs/air-quality-api) | Open data (CAMS model), free for non-commercial use | Dust level when the rig has no dust sensor; dust-peak timing |
| Site history: rain, max temperature and max wind over the last ~35 days; daily sun for the same season last year (NASA publishes sun weeks late) | [NASA POWER](https://power.larc.nasa.gov/) daily API, live tool `get_site_climate` (through our server, cached 6 h) | Open data (NASA), no key | Days since the last washing rain, measured sun behind the savings numbers |
| Historical hourly weather for Irbid, 2025 (sun on a flat surface, air temperature, wind; 8,760 hours) | [NASA POWER](https://power.larc.nasa.gov/) hourly API, via `scripts/nasa-power.mjs` | Open data (NASA), no key | Checks the 5 kWh/kWp/day yield assumption: [`NASA-POWER.md`](NASA-POWER.md) |
| Planning constants (5 kWh/kWp/day yield, 0.1 JOD/kWh, 0.607 kg CO₂/kWh, 33 kWp example plant) | Phase 1 report assumptions | Published assumptions, illustrative | Scaled savings shown in the app |

What leaves the device:

- Open-Meteo and NASA POWER receive only the site latitude and longitude.
- The planner server receives the operator's goal text and the tool results (panel numbers and forecast). It sends them to the Qwen 3 model on Cloudflare Workers AI (zero data retention), or to Qwen 3 on the team's own computer through Ollama, and stores nothing.
- The MQTT broker carries telemetry and commands for our rig only.

Weather data by [Open-Meteo.com](https://open-meteo.com/) (CC BY 4.0).
