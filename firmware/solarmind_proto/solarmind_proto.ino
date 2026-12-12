/*
  SolarMind demo rig (RoboCraft 2.0.0, phase 2): one ESP32 drives a two-panel rig.
    Panel A = fixed clean baseline.  Panel B = servo tilt + servo wiper brush.
  Talks to the SolarMind app through a CLOUD MQTT broker (HiveMQ Cloud, TLS),
  so it works from any network, not only our laptop (RoboCraft rule).
  Uses the same topics and JSON as the app's MqttTransport (src/transport/mqtt.ts).

  Libraries (Arduino Library Manager):
    ESP32Servo, PubSubClient, ArduinoJson (v7), Adafruit INA219, BH1750,
    OneWire, DallasTemperature
  Board: "ESP32 Dev Module".

  Wiring summary (full table in the SolarMind plan doc):
    I2C SDA=21 SCL=22 : INA219 A (0x40), INA219 B (0x41, A0 bridged), BH1750 (0x23)
    GPIO4  : DS18B20 data (4.7k pull-up to 3.3V), taped to the back of Panel B
    GPIO18 : tilt servo signal (MG996R)
    GPIO19 : wiper servo signal (MG996R)
    GPIO27 : E-stop sense (button to GND, INPUT_PULLUP). The same latching button
             must ALSO cut the servos' 5V line in hardware.
    GPIO2  : status LED (on-board)
    Servos on a separate 5V 3A supply, 1000uF across it, grounds tied to ESP32 GND.
*/
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <PubSubClient.h>
#include <ArduinoJson.h>
#include <Wire.h>
#include <Adafruit_INA219.h>
#include <BH1750.h>
#include <OneWire.h>
#include <DallasTemperature.h>
#include <ESP32Servo.h>
#include <time.h>

// ---------- configuration ----------
const char* WIFI_SSID = "YOUR_WIFI";
const char* WIFI_PASS = "YOUR_PASSWORD";
// Option 1 (recommended): HiveMQ Cloud free cluster, TLS + password.
const char* MQTT_HOST = "xxxxxxxx.s1.eu.hivemq.cloud"; // your cluster URL
const char* MQTT_USER = "solarmind-rig";               // credentials created in the HiveMQ console
const char* MQTT_PASS = "CHANGE_ME";
// Option 2 (quick test only): public broker, no password, anyone can read it.
//   MQTT_HOST = "broker.hivemq.com"; MQTT_USER = ""; MQTT_PASS = "";
const int   MQTT_PORT = 8883;                          // TLS on both options
const char* PREFIX    = "solarmind";                   // must match Settings → Topic prefix in the app

const int PIN_DS18B20 = 4;
const int PIN_SERVO_TILT = 18;
const int PIN_SERVO_WIPER = 19;
const int PIN_ESTOP = 27;     // LOW = pressed
const int PIN_LED = 2;

// Tilt: panel angle (deg from horizontal) <-> servo angle. Calibrate on the rig.
const float TILT_MIN = 10, TILT_MAX = 45;
const int   SERVO_AT_TILT_MIN = 20, SERVO_AT_TILT_MAX = 110;
const float TILT_STEP_DEG = 1.0;            // move slowly: 1 deg per 40 ms
const unsigned long TILT_STEP_MS = 40;
const unsigned long TILT_MAX_MS = 8000;

// Wiper: sweeps between two servo angles; one pass = there and back.
const int WIPER_PARK = 5, WIPER_END = 170;
const int WIPER_PASSES = 3;
const unsigned long WIPER_STEP_MS = 8;      // per servo degree
const unsigned long CLEAN_MAX_MS = 15000;

const float IRR_PER_LUX = 1.0 / 120.0;      // BH1750 lux -> W/m2, rough; calibrate in sun

// ---------- globals ----------
WiFiClientSecure tls;
PubSubClient mqtt(tls);
Adafruit_INA219 inaA(0x40), inaB(0x41);
BH1750 lux;
OneWire ow(PIN_DS18B20);
DallasTemperature temp(&ow);
Servo tiltServo, wiperServo;

enum State { IDLE, CLEANING, TILTING, STOPPED };
State state = IDLE;
bool estop = false;          // remote (app) or local (button) stop
float tiltNow = 28, tiltTarget = 28;
int wiperPos = WIPER_PARK, wiperDir = 1, passesDone = 0;
unsigned long actionStart = 0, lastStep = 0;
char topicBuf[64];

const char* T(const char* panel, const char* kind) {
  snprintf(topicBuf, sizeof topicBuf, "%s/%s/%s", PREFIX, panel, kind);
  return topicBuf;
}
const char* stateName() {
  switch (state) { case CLEANING: return "cleaning"; case TILTING: return "tilting"; case STOPPED: return "stopped"; default: return "idle"; }
}
int servoForTilt(float tilt) {
  return SERVO_AT_TILT_MIN + (SERVO_AT_TILT_MAX - SERVO_AT_TILT_MIN) * (tilt - TILT_MIN) / (TILT_MAX - TILT_MIN);
}

String lastReason;

void publishStatus(float progress, bool fault = false) {
  JsonDocument d;
  d["state"] = fault ? "fault" : stateName();
  if (fault) d["reason"] = lastReason;
  d["progress"] = progress;
  d["endStopOk"] = !fault;
  d["windOk"] = true;            // the app also checks Open-Meteo wind
  d["estop"] = estop;
  char buf[256];
  size_t n = serializeJson(d, buf);
  mqtt.publish(T("B", "status"), (uint8_t*)buf, n, true);
}

void haltMotion(State s, bool fault = false, const char* why = "time limit exceeded") {
  if (fault) lastReason = why;
  // Servos hold position when the signal stops changing; park the wiper only if not e-stopped.
  if (state == CLEANING && !estop) { wiperServo.write(WIPER_PARK); wiperPos = WIPER_PARK; }
  state = s;
  publishStatus(0, fault);
}

void reject(const char* why) {
  Serial.printf("command rejected: %s\n", why);
  lastReason = why;
  publishStatus(0, true);
}

void onMessage(char* tp, byte* payload, unsigned int len) {
  String top(tp);
  if (top == String(PREFIX) + "/estop") {
    estop = len > 0 && payload[0] == '1';
    if (estop) haltMotion(STOPPED);
    else if (state == STOPPED && digitalRead(PIN_ESTOP) == HIGH) { state = IDLE; publishStatus(0); }
    return;
  }
  JsonDocument cmd;
  if (deserializeJson(cmd, payload, len)) return reject("bad json");
  const char* action = cmd["action"] | "";
  if (!strcmp(action, "stop")) { haltMotion(STOPPED); return; }

  // The app's approval is necessary but not sufficient: re-check everything here.
  if (estop || digitalRead(PIN_ESTOP) == LOW) return reject("e-stop active");
  if (state != IDLE) return reject("busy");
  long long approvedAt = cmd["approvedAt"] | 0LL;
  long long expiresAt = cmd["expiresAt"] | 0LL;
  time_t now = time(nullptr);
  if (now < 1700000000) return reject("no NTP time yet");
  long long nowMs = (long long)now * 1000;
  if (!approvedAt || nowMs > expiresAt) return reject("approval missing or expired");

  if (!strcmp(action, "clean")) {
    state = CLEANING; passesDone = 0; wiperDir = 1;
  } else if (!strcmp(action, "tilt")) {
    tiltTarget = constrain((float)(cmd["targetTilt"] | 28.0), TILT_MIN, TILT_MAX);
    state = TILTING;
  } else return reject("unknown action");
  actionStart = millis();
  publishStatus(0);
}

void connectAll() {
  while (WiFi.status() != WL_CONNECTED) {
    if (state == CLEANING || state == TILTING) haltMotion(IDLE);
    digitalWrite(PIN_LED, !digitalRead(PIN_LED));
    delay(300);
  }
  while (!mqtt.connected()) {
    if (state == CLEANING || state == TILTING) { state = IDLE; wiperServo.write(WIPER_PARK); } // link loss = stop, no new motion
    String id = String("solarmind-rig-") + String((uint32_t)ESP.getEfuseMac(), HEX);
    bool ok = strlen(MQTT_USER) ? mqtt.connect(id.c_str(), MQTT_USER, MQTT_PASS) : mqtt.connect(id.c_str());
    Serial.printf("MQTT %s:%d %s (state %d)\n", MQTT_HOST, MQTT_PORT, ok ? "connected" : "failed", mqtt.state());
    if (ok) {
      mqtt.subscribe(T("B", "cmd"));
      mqtt.subscribe((String(PREFIX) + "/estop").c_str());
      publishStatus(0);
    } else delay(2000);
  }
  digitalWrite(PIN_LED, HIGH);
}

void setup() {
  Serial.begin(115200);
  Serial.println("SolarMind rig starting");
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

  WiFi.begin(WIFI_SSID, WIFI_PASS);
  configTime(0, 0, "pool.ntp.org", "time.google.com");
  // Demo shortcut: encrypted but the server certificate is not verified.
  // Before any real deployment, load the broker's root CA with tls.setCACert(...).
  tls.setInsecure();
  mqtt.setServer(MQTT_HOST, MQTT_PORT);
  mqtt.setBufferSize(1024);
  mqtt.setCallback(onMessage);
}

void publishTelemetry(const char* panel, Adafruit_INA219& ina, float irr, float modT, float airT, float tilt) {
  JsonDocument d;
  time_t ts = time(nullptr);
  if (ts > 1700000000) d["ts"] = (long long)ts * 1000;
  d["voltage"] = ina.getBusVoltage_V() + ina.getShuntVoltage_mV() / 1000.0;
  d["current"] = max(0.0f, ina.getCurrent_mA() / 1000.0f);
  d["irradiance"] = irr;
  d["moduleTemp"] = modT;
  d["ambientTemp"] = airT;
  d["dust"] = 0;          // no dust sensor on the rig: the app uses Open-Meteo dust for the site
  d["tilt"] = tilt;
  char buf[256];
  size_t n = serializeJson(d, buf);
  mqtt.publish(T(panel, "telemetry"), (uint8_t*)buf, n);
}

unsigned long lastTel = 0;

void loop() {
  if (!mqtt.connected()) connectAll();
  mqtt.loop();
  unsigned long now = millis();

  // ---- local e-stop button ----
  if (digitalRead(PIN_ESTOP) == LOW && state != STOPPED) { estop = true; haltMotion(STOPPED); }

  // ---- motion supervision ----
  if (state == CLEANING && now - lastStep >= WIPER_STEP_MS) {
    lastStep = now;
    wiperPos += wiperDir;
    if (wiperPos >= WIPER_END) wiperDir = -1;
    if (wiperPos <= WIPER_PARK && wiperDir < 0) { passesDone++; wiperDir = 1; }
    wiperServo.write(wiperPos);
    if (passesDone >= WIPER_PASSES) { state = IDLE; wiperServo.write(WIPER_PARK); publishStatus(1); }
    else if (now - actionStart > CLEAN_MAX_MS) haltMotion(IDLE, true);
  } else if (state == TILTING && now - lastStep >= TILT_STEP_MS) {
    lastStep = now;
    float diff = tiltTarget - tiltNow;
    if (fabs(diff) <= TILT_STEP_DEG) { tiltNow = tiltTarget; tiltServo.write(servoForTilt(tiltNow)); state = IDLE; publishStatus(1); }
    else { tiltNow += diff > 0 ? TILT_STEP_DEG : -TILT_STEP_DEG; tiltServo.write(servoForTilt(tiltNow)); }
    if (state == TILTING && now - actionStart > TILT_MAX_MS) haltMotion(IDLE, true);
  }

  // ---- telemetry, 1 Hz ----
  if (now - lastTel >= 1000) {
    lastTel = now;
    temp.requestTemperatures();
    float modT = temp.getTempCByIndex(0);
    float airT = modT;  // add a second shaded DS18B20 on the same bus for true ambient
    float irr = lux.readLightLevel() * IRR_PER_LUX;
    publishTelemetry("A", inaA, irr, modT, airT, 28);   // Panel A fixed at 28 deg
    publishTelemetry("B", inaB, irr, modT, airT, tiltNow);
    if (state == CLEANING) publishStatus(min(1.0f, passesDone / (float)WIPER_PASSES));
    if (state == TILTING) publishStatus(min(1.0f, (now - actionStart) / (float)TILT_MAX_MS));
  }
}
