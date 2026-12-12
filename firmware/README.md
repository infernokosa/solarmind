# SolarMind demo rig (ESP32)

Three sketches:

| Folder | Runs on | Talks to |
|---|---|---|
| `mokxi/` | app.mokxi.com (same circuit as the team's Mokxi project: 2 solar parts, 2 INA219, tilt servo, MOSFET + brush motor, wind pot; virtual dust on Panel B) | SolarMind server, `SOURCE = "mokxi"` |
| `wokwi/` | wokwi.com (simulated ESP32: knobs for sun and dust, DS18B20, 2 servos, e-stop) | SolarMind server, `SOURCE = "wokwi"` |
| `solarmind_http/` | the real ESP32 rig | SolarMind server, `SOURCE = "real"` (**recommended**) |
| `solarmind_proto/` | the real ESP32 rig | MQTT broker (older path) |

The Wokwi and HTTP sketches share the same protocol and safety logic, so what works on Wokwi works on the rig. For the HTTP sketch the libraries are `ArduinoJson` (v7), `ESP32Servo`, `Adafruit INA219`, `BH1750`, `OneWire`, `DallasTemperature`, and you set `SERVER_URL`, `WIFI_SSID`, `WIFI_PASS`. It needs no NTP clock: the server's time comes with each reply.

## Mokxi

1. Open the project, Sign in (free), Cloud panel → turn on **Real internet**.
2. Replace `sketch.ino` with `mokxi/sketch.ino` (the circuit stays as it is) and set `SERVER_URL`.
3. Turn the wind potentiometer below ~40 % (wind above 10 m/s blocks all motion), press Run.
4. App: Settings → Data source → **Mokxi ESP32 (simulated)**, or open `<server>/?source=mokxi`.

The sketch joins Mokxi's built-in network (`Mokxi-Lab` / `breadboard`). Tested in Mokxi: it compiles, joins WiFi and posts readings (against Mokxi's local echo host).

## Wokwi

1. wokwi.com → New project → ESP32.
2. Replace `sketch.ino` and `diagram.json` with the files in `wokwi/`, and add a file `libraries.txt` with the same content.
3. Set `SERVER_URL` to your server, press ▶. The Serial Monitor prints one line every 2 s.
4. In the app: Settings → Data source → **Wokwi ESP32 (simulated)** → Save (or open `<server>/?source=wokwi`).


One ESP32 drives two small panels: **Panel A** is fixed and kept clean (the baseline), **Panel B** has a servo tilt (10–45°) and a servo wiper brush. The sketch talks to the app through a cloud MQTT broker, so it works from any network.

## Parts

| Part | Qty | Job |
|---|---|---|
| ESP32 DevKit V1 | 1 | Controller, WiFi |
| 6 V solar panel, 1–2 W | 2 | A = baseline, B = cleaned + tilted |
| INA219 module | 2 | Voltage/current per panel (bridge A0 on Panel B's board → address 0x41) |
| 18 Ω 3 W resistor | 2 | Load for each panel so it makes real power |
| BH1750 | 1 | Light level → irradiance estimate |
| DS18B20 + 4.7 kΩ | 1 | Panel B back temperature |
| MG996R servo | 2 | Tilt, wiper |
| Light arm + brush strip or sponge | 1 | Wiper across Panel B |
| Small hinge + wood/acrylic base | 1 | Panel B tilts on the hinge |
| Latching emergency-stop button | 1 | Cuts servo 5 V **and** signals GPIO27 |
| 5 V 3 A adapter + 1000 µF capacitor | 1 | Servo power (not from the ESP32) |

## Wiring

| From | ESP32 | Note |
|---|---|---|
| SDA of INA219 A, INA219 B, BH1750 | GPIO21 | One I2C bus, 3.3 V |
| SCL of the same | GPIO22 | |
| DS18B20 data | GPIO4 | 4.7 kΩ from data to 3.3 V |
| Tilt servo signal | GPIO18 | |
| Wiper servo signal | GPIO19 | |
| E-stop contact to GND | GPIO27 | INPUT_PULLUP (do not use GPIO34–39: no pull-up) |
| Status LED | GPIO2 | On-board |
| 5 V adapter GND | GND | Common ground is required |

Each panel: **+ → INA219 VIN+ → VIN− → 18 Ω → panel − / GND**. Servos take 5 V straight from the adapter, through the e-stop contact; 1000 µF across the servo supply.

## Flash

1. Arduino IDE → Boards Manager → **esp32 by Espressif**. Board: *ESP32 Dev Module*.
2. Library Manager: `ESP32Servo`, `PubSubClient`, `ArduinoJson` (v7), `Adafruit INA219`, `BH1750`, `OneWire`, `DallasTemperature`.
3. Open `solarmind_proto/solarmind_proto.ino`, set `WIFI_SSID`, `WIFI_PASS`, `MQTT_HOST`, `MQTT_USER`, `MQTT_PASS`, `PREFIX`.
4. Upload, open Serial Monitor at 115200: you should see `MQTT … connected`.
5. Calibrate the servo limits on the rig (`SERVO_AT_TILT_MIN/MAX`, `WIPER_PARK/END`) before attaching the brush.

## What the ESP32 checks by itself

A command runs only if: an approval time is present and not expired (needs NTP time), the e-stop is released (button and app), and nothing else is moving. Motion stops on MQTT/WiFi loss or a time limit. A refusal is published as `state: "fault"` with a `reason`, which the app shows in the Hardware tab.

The TLS connection is encrypted but does not verify the broker certificate (`setInsecure()`), a shortcut for the demo. Load the broker's root CA with `setCACert` for anything beyond the competition.
