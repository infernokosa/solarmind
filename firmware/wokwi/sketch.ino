/*
  SolarMind on Wokwi: the same ESP32 controller as the real rig, with the sensors simulated.
  Open https://wokwi.com, start a new ESP32 project, and paste this file, diagram.json and
  libraries.txt into it (see the guide). Press the green ▶ button.

  It sends readings to the SolarMind server every 2 s (POST /api/readings/wokwi), and the server's
  reply carries any command the operator approved in the app (clean or tilt).
  The real rig runs the same protocol with SOURCE = "real" (firmware/solarmind_http/).

  What you can play with while it runs:
    Potentiometer "SUN"   : sunlight on the panels (0..1100 W/m²)
    Potentiometer "DUST"  : how fast dust builds up on Panel B
    DS18B20 (click it)    : panel temperature
    Red button            : emergency stop (press again to release)
    Servo 1 = tilt of Panel B, Servo 2 = cleaning wiper on Panel B
*/
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>
#include <ArduinoJson.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <ESP32Servo.h>

// ---------- CHANGE THIS ONE LINE after you deploy the server ----------
const char* SERVER_URL = "https://solarmind-planner.YOUR-NAME.workers.dev";
// ----------------------------------------------------------------------
const char* SOURCE     = "wokwi";   // "wokwi" here, "real" on the physical rig
const char* DEVICE_KEY = "";        // only if you set DEVICE_KEY on the server
const char* WIFI_SSID  = "Wokwi-GUEST";
const char* WIFI_PASS  = "";

const int PIN_SUN = 34, PIN_DUST = 35, PIN_DS18B20 = 4;
const int PIN_SERVO_TILT = 18, PIN_SERVO_WIPER = 19, PIN_ESTOP = 27, PIN_LED = 2;

// Panel model: same numbers the app uses for simulated rigs (5 W panels, -0.4 %/°C).
const float RATED_W = 5.0, GAMMA = -0.004, VMP = 6.0, BEST_TILT = 28;
const float TILT_MIN = 10, TILT_MAX = 45;
const int WIPER_PARK = 5, WIPER_END = 170, WIPER_PASSES = 3;
const unsigned long POST_EVERY_MS = 2000, CLEAN_MAX_MS = 15000, TILT_MAX_MS = 10000;

OneWire ow(PIN_DS18B20);
DallasTemperature temp(&ow);
Servo tiltServo, wiperServo;

enum State { IDLE, CLEANING, TILTING, STOPPED };
State state = IDLE;
bool estopRemote = false, estopLocal = false;
float soilingB = 0.03;          // fraction of light blocked by dust on Panel B
float tiltNow = 18, tiltTarget = 18;
int wiperPos = WIPER_PARK, wiperDir = 1, passesDone = 0;
unsigned long actionStart = 0, lastStep = 0, lastPost = 0;
float progress = 0;
String lastReason = "";

const char* stateName() {
  switch (state) { case CLEANING: return "cleaning"; case TILTING: return "tilting"; case STOPPED: return "stopped"; default: return "idle"; }
}
int servoForTilt(float t) { return map((int)t, (int)TILT_MIN, (int)TILT_MAX, 20, 110); }

void halt(State s, const char* why = "") {
  if (state == CLEANING) { wiperServo.write(WIPER_PARK); wiperPos = WIPER_PARK; }
  state = s;
  lastReason = why;
  progress = 0;
}

// ---------- simulated panel physics ----------
void fillPanel(JsonObject p, float irr, float modT, float tilt, float soiling) {
  float cell = modT + irr / 1000.0 * 3;
  float tiltFactor = cos((tilt - BEST_TILT) * DEG_TO_RAD);
  float power = RATED_W * irr / 1000.0 * (1 + GAMMA * (cell - 25)) * (1 - soiling) * tiltFactor;
  power *= 1 + (random(-100, 100) / 10000.0);      // ±1 % sensor noise
  if (power < 0) power = 0;
  float v = irr > 5 ? VMP * (0.85 + 0.15 * min(1.0f, irr / 1000.0f)) : 0.1;
  p["voltage"] = v;
  p["current"] = power / v;
  p["irradiance"] = irr;
  p["moduleTemp"] = modT;
  p["ambientTemp"] = modT - irr / 1000.0 * 8;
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
  float sun = analogRead(PIN_SUN) / 4095.0;
  float irr = sun * 1100;
  temp.requestTemperatures();
  float modT = temp.getTempCByIndex(0);
  float dustRate = analogRead(PIN_DUST) / 4095.0;

  JsonDocument d;
  d["device"] = "wokwi-esp32";
  JsonObject panels = d["panels"].to<JsonObject>();
  JsonObject a = panels["A"].to<JsonObject>();
  fillPanel(a, irr, modT, BEST_TILT, 0.0);           // Panel A: clean baseline, fixed at 28°
  a["dust"] = 20 + dustRate * 800;
  JsonObject b = panels["B"].to<JsonObject>();
  fillPanel(b, irr, modT, tiltNow, soilingB);
  b["dust"] = 20 + dustRate * 800;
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
  Serial.printf("sun %.0f W/m2  temp %.1f C  dust on B %.0f %%  tilt %.0f  state %s\n", irr, modT, soilingB * 100, tiltNow, stateName());
}

void setup() {
  Serial.begin(115200);
  pinMode(PIN_ESTOP, INPUT_PULLUP);
  pinMode(PIN_LED, OUTPUT);
  temp.begin();
  ESP32PWM::allocateTimer(0);
  tiltServo.setPeriodHertz(50);  tiltServo.attach(PIN_SERVO_TILT, 500, 2400);
  wiperServo.setPeriodHertz(50); wiperServo.attach(PIN_SERVO_WIPER, 500, 2400);
  tiltServo.write(servoForTilt(tiltNow));
  wiperServo.write(WIPER_PARK);
  Serial.print("Connecting to WiFi");
  WiFi.begin(WIFI_SSID, WIFI_PASS, 6);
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

  // Dust slowly builds up on Panel B (speed set by the DUST knob).
  static unsigned long lastDust = 0;
  if (now - lastDust >= 1000) {
    lastDust = now;
    float rate = analogRead(PIN_DUST) / 4095.0;
    soilingB = min(0.6f, soilingB + rate * 0.002f);   // full knob ≈ +12 % per minute
  }

  // Wiper: three passes, then Panel B is clean.
  if (state == CLEANING && now - lastStep >= 8) {
    lastStep = now;
    wiperPos += wiperDir * 2;
    if (wiperPos >= WIPER_END) wiperDir = -1;
    if (wiperPos <= WIPER_PARK && wiperDir < 0) { passesDone++; wiperDir = 1; soilingB *= 0.3; }
    wiperServo.write(wiperPos);
    progress = min(1.0f, passesDone / (float)WIPER_PASSES);
    if (passesDone >= WIPER_PASSES) { soilingB = 0.01; halt(IDLE); Serial.println("Cleaning done"); }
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
