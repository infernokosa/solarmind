// SolarMind - lab bench on an ESP32 (Mokxi simulation)
// Same circuit as before: Panel A = fixed clean reference, Panel B = cleaning motor + tilt servo,
// two INA219 measure each panel, the potentiometer is the wind sensor (0-25 m/s).
//
// NEW: the ESP32 now talks to the SolarMind server over the internet every 15 s.
// It sends its readings to SERVER_URL/api/readings/mokxi, and the server's reply carries any
// command you approved in the SolarMind app or website (clean or tilt). Nothing moves without
// your approval, and the ESP32 still re-checks every command itself (wind, busy, expiry, e-stop).
//
// To make it work in Mokxi:  Sign in  ->  Cloud panel  ->  turn on "Real internet"  ->  Run.
//
// Dust: Mokxi's solar panel has no dust, so this sketch adds "virtual dust" on Panel B that slowly
// builds up (DUST_PER_MIN) and lowers B's reading; cleaning removes it. You can also drag the
// sunlight sliders: lower both = clouds (no action needed), lower only B = shading.

#include <WiFi.h>
#include <HTTPClient.h>
#include <Wire.h>
#include <Adafruit_INA219.h>
#include <ESP32Servo.h>

// ---------- the only line to change ----------
const char* SERVER_URL = "http://solarmind-planner.solarmind-planner.workers.dev";   // keep http:// (Mokxi does not simulate TLS)
// ----------------------------------------------
const char* SOURCE = "mokxi";      // the app shows this data as simulated
const char* DEVICE_KEY = "";       // only if DEVICE_KEY is set on the server

Adafruit_INA219 inaA(0x40);
Adafruit_INA219 inaB(0x41);
Servo tiltB;

const int PIN_SERVO = 18;
const int PIN_CLEAN = 19;          // MOSFET gate -> cleaning motor
const int PIN_WIND = 34;           // potentiometer wiper
const float WIND_MAX = 10.0;       // m/s: no motion above this
const float PANEL_W = 1.0;         // Mokxi solar part: 1 W at 1000 W/m2
const float DUST_PER_MIN = 0.15;   // virtual dust on B: +15 % per minute, max 60 % (fast, for a short demo)
const int TILT_MIN = 10, TILT_MAX = 45;
const unsigned long CLEAN_MS = 6000;
// Mokxi Free allows about 50 internet requests per project per day, so post every 15 s
// (plus one extra post when a clean/tilt starts or ends) and stop after MAX_POSTS per Run.
const unsigned long POST_MS = 15000;
const int MAX_POSTS = 40;          // ~10 minutes per Run. Press Run again to continue.
int posts = 0;
bool postNow = false;

int tilt = 18, target = 18;
bool cleaning = false, estop = false;
float dustB = 0.05;
unsigned long cleanEnd = 0, lastStep = 0, lastPost = 0, lastDust = 0;
String reason = "";                // why the last command was refused (shown in the app)

float windMs() { return analogRead(PIN_WIND) / 4095.0 * 25.0; }
bool moving() { return cleaning || tilt != target; }

void stopAll(const char* why) {
  digitalWrite(PIN_CLEAN, LOW);
  cleaning = false;
  target = tilt;
  if (why[0]) Serial.printf("STOP: %s\n", why);
}

// ---- tiny JSON helpers (no extra library needed) ----
long long jsonNum(const String& s, const char* key, long long dflt) {
  int i = s.indexOf(String("\"") + key + "\":");
  if (i < 0) return dflt;
  i += strlen(key) + 3;
  if (s.substring(i, i + 4) == "null") return dflt;
  return atoll(s.c_str() + i);
}
bool jsonHas(const String& s, const char* frag) { return s.indexOf(frag) >= 0; }

void handleCommand(const String& r) {
  long long now = jsonNum(r, "now", 0);
  long long expiresAt = jsonNum(r, "expiresAt", 0);
  bool isClean = jsonHas(r, "\"action\":\"clean\"");
  bool isTilt = jsonHas(r, "\"action\":\"tilt\"");
  // The app's approval is necessary but not enough: check everything here too.
  if (estop) { reason = "e-stop active"; return; }
  if (windMs() > WIND_MAX) { reason = "wind too high"; return; }
  if (moving()) { reason = "busy"; return; }
  if (!expiresAt || now > expiresAt) { reason = "approval expired"; return; }
  if (isClean) {
    cleaning = true;
    cleanEnd = millis() + CLEAN_MS;
    digitalWrite(PIN_CLEAN, HIGH);
    Serial.println("Command accepted: clean B");
    postNow = true;
  } else if (isTilt) {
    int d = (int)jsonNum(r, "targetTilt", 28);
    target = constrain(d, TILT_MIN, TILT_MAX);
    Serial.printf("Command accepted: tilt B to %d\n", target);
    postNow = true;
  } else {
    reason = "unknown action";
  }
}

String panelJson(float v, float mA, float irr, int deg) {
  char buf[200];
  snprintf(buf, sizeof buf,
           "{\"voltage\":%.3f,\"current\":%.4f,\"irradiance\":%.0f,\"moduleTemp\":25,\"ambientTemp\":25,\"dust\":0,\"tilt\":%d}",
           v, max(0.0f, mA / 1000.0f), irr, deg);
  return String(buf);
}

void postReadings() {
  float vA = inaA.getBusVoltage_V(), iA = inaA.getCurrent_mA();
  float vB = inaB.getBusVoltage_V(), iB = inaB.getCurrent_mA();
  // Virtual dust: B's panel gets (1 - dust) of the light; at a fixed load power ~ light,
  // so voltage and current each scale by sqrt(1 - dust).
  float k = sqrt(1.0 - dustB);
  vB *= k; iB *= k;
  // Sunlight estimated from the clean reference panel A (1 W panel => W/m2).
  float irr = max(0.0f, vA * iA / 1000.0f) / PANEL_W * 1000.0;
  bool fault = reason.length() > 0 && !moving();
  const char* state = estop ? "stopped" : cleaning ? "cleaning" : tilt != target ? "tilting" : fault ? "fault" : "idle";
  float progress = cleaning ? 1.0 - (float)(cleanEnd - millis()) / CLEAN_MS : 0;

  String body = String("{\"device\":\"mokxi-esp32\",\"panels\":{\"A\":") + panelJson(vA, iA, irr, 28) +
                ",\"B\":" + panelJson(vB, iB, irr, tilt) + "},\"status\":{\"state\":\"" + state +
                "\",\"progress\":" + String(progress, 2) + ",\"estop\":" + (estop ? "true" : "false") +
                ",\"windOk\":" + (windMs() <= WIND_MAX ? "true" : "false") +
                (fault ? String(",\"reason\":\"") + reason + "\"" : String("")) + "}}";

  WiFiClient client;                               // Mokxi routes WiFiClient traffic through its gateway
  HTTPClient http;
  http.begin(client, String(SERVER_URL) + "/api/readings/" + SOURCE);
  http.addHeader("Content-Type", "application/json");
  if (strlen(DEVICE_KEY)) http.addHeader("X-Device-Key", DEVICE_KEY);
  http.setTimeout(5000);
  int code = http.POST(body);
  if (code != 200) {
    Serial.printf("Server answered %d. Check SERVER_URL and that Real internet is on (Cloud panel).\n", code);
    http.end();
    if (moving()) stopAll("server link lost");     // link loss = stop
    return;
  }
  String r = http.getString();
  http.end();
  if (fault) reason = "";                          // the app has seen the refusal now

  bool wasStopped = estop;
  estop = jsonHas(r, "\"estop\":true");
  if (estop && !wasStopped) stopAll("emergency stop from the app");
  if (jsonHas(r, "\"cmd\":{")) handleCommand(r);

  Serial.printf("[%d/%d] sun %.0f W/m2  A %.0f mW  B %.0f mW  dust on B %.0f%%  wind %.1f m/s  tilt %d  %s\n",
                posts, MAX_POSTS, irr, vA * iA, vB * iB, dustB * 100, windMs(), tilt, state);
}

void setup() {
  Serial.begin(115200);
  Wire.begin(21, 22);
  if (!inaA.begin()) Serial.println("INA219 A not found");
  if (!inaB.begin()) Serial.println("INA219 B not found");
  pinMode(PIN_CLEAN, OUTPUT);
  digitalWrite(PIN_CLEAN, LOW);
  tiltB.attach(PIN_SERVO);
  tiltB.write(tilt);
  Serial.print("Connecting to WiFi");
  WiFi.mode(WIFI_STA);
  WiFi.begin("Wokwi-GUEST", "breadboard");  // board prop wifiSsid must be "Wokwi-GUEST": that name turns on Real internet
  for (int i = 0; i < 60 && WiFi.status() != WL_CONNECTED; i++) { delay(200); Serial.print("."); }
  Serial.println(WiFi.status() == WL_CONNECTED ? " connected" : " no WiFi yet (will keep trying)");
  Serial.printf("Sending readings to %s/api/readings/%s\n", SERVER_URL, SOURCE);
  // One-time check: can the board reach our server at all?
  if (WiFi.status() == WL_CONNECTED) {
    WiFiClient c;
    HTTPClient h;
    h.begin(c, String(SERVER_URL) + "/health");
    int code = h.GET();
    Serial.printf("Server check: %d %s\n", code, code > 0 ? h.getString().substring(0, 80).c_str() : h.errorToString(code).c_str());
    h.end();
    posts++;
  }
}

void loop() {
  unsigned long now = millis();

  // Device-side safety, runs even if the server never says stop.
  if (moving() && windMs() > WIND_MAX) stopAll("wind too high");

  // Virtual dust builds up on Panel B.
  if (now - lastDust >= 1000) {
    lastDust = now;
    if (!cleaning) dustB = min(0.6f, dustB + DUST_PER_MIN / 60.0f);
  }
  if (cleaning) {
    dustB = max(0.01f, dustB * 0.995f);           // brush removes the dust while the motor runs
    if (now > cleanEnd) {
      digitalWrite(PIN_CLEAN, LOW);
      cleaning = false;
      dustB = 0.01;
      Serial.println("Cleaning done");
      postNow = true;
    }
  }
  if (tilt != target && now - lastStep > 60) {    // 1 degree per 60 ms
    lastStep = now;
    tilt += (target > tilt) ? 1 : -1;
    tiltB.write(tilt);
    if (tilt == target) { Serial.println("Tilt done"); postNow = true; }
  }
  if ((now - lastPost >= POST_MS || postNow || lastPost == 0) && posts < MAX_POSTS) {
    lastPost = now;
    postNow = false;
    if (WiFi.status() == WL_CONNECTED) {
      posts++;
      postReadings();
      if (posts == MAX_POSTS) Serial.println("Paused sending to save your Mokxi daily internet quota. Press Run again to continue.");
    }
    else {
      if (moving()) stopAll("WiFi lost");
      static unsigned long lastJoin = 0;            // re-join at most every 15 s (each begin restarts the join)
      if (now - lastJoin > 15000) { lastJoin = now; WiFi.begin("Wokwi-GUEST", "breadboard"); Serial.println("WiFi: trying again"); }
    }
  }
}
