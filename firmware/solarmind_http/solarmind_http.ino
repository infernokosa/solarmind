/*
  SolarMind real rig (ESP32): same protocol and same server as the Mokxi version, with real sensors.
  Panel A = fixed clean baseline. Panel B = servo tilt + servo wiper brush.
  Sends readings every 2 s to SERVER_URL/api/readings/real; the reply carries approved commands.

  Libraries (Arduino Library Manager): ArduinoJson (v7), ESP32Servo, Adafruit INA219, BH1750,
  OneWire, DallasTemperature.   Board: "ESP32 Dev Module".

  Wiring (full table in firmware/README.md):
    I2C SDA=21 SCL=22 : INA219 A (0x40), INA219 B (0x41, A0 bridged), BH1750 (0x23)
    GPIO4  : DS18B20 data (4.7k pull-up to 3.3V), taped to the back of Panel B
    GPIO18 : tilt servo signal      GPIO19 : wiper servo signal
    GPIO27 : E-stop sense (button to GND). The same latching button must ALSO cut the servos' 5V.
    GPIO2  : status LED. Servos on a separate 5V 3A supply, grounds tied to ESP32 GND.
*/
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_INA219.h>
#include <BH1750.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <ESP32Servo.h>

// ---------- CHANGE THESE ----------
const char* SERVER_URL = "https://solarmind-planner.YOUR-NAME.workers.dev";
const char* WIFI_SSID  = "YOUR_WIFI";
const char* WIFI_PASS  = "YOUR_PASSWORD";
// ----------------------------------
const char* SOURCE     = "real";
const char* DEVICE_KEY = "";        // only if you set DEVICE_KEY on the server

const int PIN_DS18B20 = 4, PIN_SERVO_TILT = 18, PIN_SERVO_WIPER = 19, PIN_ESTOP = 27, PIN_LED = 2;
const float IRR_PER_LUX = 1.0 / 120.0;      // BH1750 lux -> W/m2, rough; calibrate in sun
const float TILT_MIN = 10, TILT_MAX = 45, PANEL_A_TILT = 28;
const int SERVO_AT_TILT_MIN = 20, SERVO_AT_TILT_MAX = 110;   // calibrate on the rig
const int WIPER_PARK = 5, WIPER_END = 170, WIPER_PASSES = 3;
const unsigned long POST_EVERY_MS = 2000, CLEAN_MAX_MS = 15000, TILT_MAX_MS = 10000;

Adafruit_INA219 inaA(0x40), inaB(0x41);
BH1750 lux;
OneWire ow(PIN_DS18B20);
DallasTemperature temp(&ow);
Servo tiltServo, wiperServo;

enum State { IDLE, CLEANING, TILTING, STOPPED };
State state = IDLE;
bool estopRemote = false, estopLocal = false;
float tiltNow = 18, tiltTarget = 18;
int wiperPos = WIPER_PARK, wiperDir = 1, passesDone = 0;
unsigned long actionStart = 0, lastStep = 0, lastPost = 0;
float progress = 0;
String lastReason = "";

const char* stateName() {
  switch (state) { case CLEANING: return "cleaning"; case TILTING: return "tilting"; case STOPPED: return "stopped"; default: return "idle"; }
}
int servoForTilt(float t) { return SERVO_AT_TILT_MIN + (SERVO_AT_TILT_MAX - SERVO_AT_TILT_MIN) * (t - TILT_MIN) / (TILT_MAX - TILT_MIN); }

void halt(State s, const char* why = "") {
  if (state == CLEANING) { wiperServo.write(WIPER_PARK); wiperPos = WIPER_PARK; }
  state = s;
  lastReason = why;
  progress = 0;
}

// ---------- real sensors ----------
void fillPanel(JsonObject p, Adafruit_INA219& ina, float irr, float modT, float tilt) {
  p["voltage"] = ina.getBusVoltage_V() + ina.getShuntVoltage_mV() / 1000.0;
  p["current"] = max(0.0f, ina.getCurrent_mA() / 1000.0f);
  p["irradiance"] = irr;
  p["moduleTemp"] = modT;
  p["ambientTemp"] = modT;   // add a second, shaded DS18B20 for true ambient
  p["dust"] = 0;             // no dust sensor: the app uses the Open-Meteo dust forecast
  p["tilt"] = tilt;
}

// ---------- talk to the server ----------
void handleCommand(JsonObject cmd, long long serverNow) {
  const char* action = cmd["action"] | "";
  long long expiresAt = cmd["expiresAt"] | 0LL;
  // The app's approval is necessary but not enough: the controller re-checks everything itself.
  if (estopRemote || estopLocal) { lastReason = "e-stop active"; return; }
  if (state != IDLE) { lastReason = "busy"; return; }
  if (!expiresAt || serverNow > expiresAt) { lastReason = "approval expired"; return; }
  if (!strcmp(action, "clean")) { state = CLEANING; passesDone = 0; wiperDir = 1; }
  else if (!strcmp(action, "tilt")) { tiltTarget = constrain((float)(cmd["targetTilt"] | 28.0), TILT_MIN, TILT_MAX); state = TILTING; }
  else { lastReason = "unknown action"; return; }
  lastReason = "";
  actionStart = millis();
  Serial.printf("Command accepted: %s\n", action);
}

void postReadings() {
  float irr = lux.readLightLevel() * IRR_PER_LUX;
  temp.requestTemperatures();
  float modT = temp.getTempCByIndex(0);

  JsonDocument d;
  d["device"] = "rig-esp32";
  JsonObject panels = d["panels"].to<JsonObject>();
  fillPanel(panels["A"].to<JsonObject>(), inaA, irr, modT, PANEL_A_TILT);
  fillPanel(panels["B"].to<JsonObject>(), inaB, irr, modT, tiltNow);
  JsonObject st = d["status"].to<JsonObject>();
  bool fault = lastReason.length() > 0 && state == IDLE;
  st["state"] = fault ? "fault" : stateName();
  if (fault) st["reason"] = lastReason;
  st["progress"] = progress;
  st["estop"] = estopRemote || estopLocal;
  String body;
  serializeJson(d, body);

  WiFiClientSecure tls;
  tls.setInsecure();      // demo shortcut: encrypted, certificate not checked
  HTTPClient http;
  String url = String(SERVER_URL) + "/api/readings/" + SOURCE;
  http.begin(tls, url);
  http.addHeader("Content-Type", "application/json");
  if (strlen(DEVICE_KEY)) http.addHeader("X-Device-Key", DEVICE_KEY);
  http.setTimeout(5000);
  int code = http.POST(body);
  if (code != 200) {
    Serial.printf("Server answered %d (%s). Check SERVER_URL.\n", code, http.errorToString(code).c_str());
    http.end();
    if (state == CLEANING || state == TILTING) halt(IDLE, "server link lost");   // link loss = stop
    return;
  }
  JsonDocument r;
  DeserializationError err = deserializeJson(r, http.getString());
  http.end();
  if (err) return;
  if (fault) lastReason = "";   // the app has now seen the refusal
  bool wasStopped = estopRemote;
  estopRemote = r["estop"] | false;
  if (estopRemote && !wasStopped) { halt(STOPPED, ""); Serial.println("EMERGENCY STOP from the app"); }
  if (!estopRemote && !estopLocal && state == STOPPED) { state = IDLE; Serial.println("Emergency stop released"); }
  if (r["cmd"].is<JsonObject>()) handleCommand(r["cmd"].as<JsonObject>(), r["now"] | 0LL);
  Serial.printf("light %.0f W/m2  temp %.1f C  tilt %.0f  state %s\n", irr, modT, tiltNow, stateName());
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_ESTOP, INPUT_PULLUP);
  pinMode(PIN_LED, OUTPUT);
  Wire.begin(21, 22);
  if (!inaA.begin()) Serial.println("INA219 A (0x40) missing");
  if (!inaB.begin()) Serial.println("INA219 B (0x41) missing");
  lux.begin();
  temp.begin();
  ESP32PWM::allocateTimer(0);
  tiltServo.setPeriodHertz(50);  tiltServo.attach(PIN_SERVO_TILT, 500, 2400);
  wiperServo.setPeriodHertz(50); wiperServo.attach(PIN_SERVO_WIPER, 500, 2400);
  tiltServo.write(servoForTilt(tiltNow));
  wiperServo.write(WIPER_PARK);
  Serial.print("Connecting to WiFi");
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) { delay(200); Serial.print("."); }
  Serial.println(" connected");
  Serial.printf("Sending to %s/api/readings/%s\n", SERVER_URL, SOURCE);
}

bool lastBtn = HIGH;

void loop() {
  unsigned long now = millis();

  // Local emergency-stop button: press to stop, press again to release.
  bool btn = digitalRead(PIN_ESTOP);
  if (btn == LOW && lastBtn == HIGH) {
    estopLocal = !estopLocal;
    if (estopLocal) { halt(STOPPED); Serial.println("EMERGENCY STOP button"); }
    else if (!estopRemote) state = IDLE;
    delay(30);
  }
  lastBtn = btn;
  digitalWrite(PIN_LED, state == STOPPED ? (now / 150) % 2 : WiFi.status() == WL_CONNECTED);

  // Wiper: three passes, then Panel B is clean.
  if (state == CLEANING && now - lastStep >= 8) {
    lastStep = now;
    wiperPos += wiperDir * 2;
    if (wiperPos >= WIPER_END) wiperDir = -1;
    if (wiperPos <= WIPER_PARK && wiperDir < 0) { passesDone++; wiperDir = 1; }
    wiperServo.write(wiperPos);
    progress = min(1.0f, passesDone / (float)WIPER_PASSES);
    if (passesDone >= WIPER_PASSES) { halt(IDLE); Serial.println("Cleaning done"); }
    else if (now - actionStart > CLEAN_MAX_MS) halt(IDLE, "time limit exceeded");
  }
  // Tilt: move 1° every 40 ms.
  if (state == TILTING && now - lastStep >= 40) {
    lastStep = now;
    float diff = tiltTarget - tiltNow;
    if (fabs(diff) <= 1) { tiltNow = tiltTarget; halt(IDLE); Serial.println("Tilt done"); }
    else tiltNow += diff > 0 ? 1 : -1;
    tiltServo.write(servoForTilt(tiltNow));
    if (state == TILTING) progress = min(1.0f, (now - actionStart) / (float)TILT_MAX_MS);
    if (state == TILTING && now - actionStart > TILT_MAX_MS) halt(IDLE, "time limit exceeded");
  }

  if (now - lastPost >= POST_EVERY_MS && WiFi.status() == WL_CONNECTED) {
    lastPost = now;
    postReadings();
  }
}
