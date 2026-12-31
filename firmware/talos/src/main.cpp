#include <Preferences.h>
#include <esp_heap_caps.h>
#include <esp_sleep.h>
#include "persona.h"
#include "board.h"
#include "runtime.h"
#include "speaker.h"
#include "talos_features.h"

namespace talos {
Settings settings;
Battery battery;
Media media;
Dashboard dashboard;
Reply* reply;
std::atomic<Phase> phase{Phase::Idle};
std::atomic<Link> link{Link::Unconfigured};
std::atomic<uint32_t> generation{0};
std::atomic<bool> remoteSleep{false};
std::atomic<bool> finishRecording{false}, listening{false}, sleeping{false}, diagnostic{false}, waiting{false};
std::atomic<bool> networkTest{false}, radioOff{false}, closePortal{false};
std::atomic<int> networkCount{0}, networkIndex{0};
std::atomic<const char*> message{""};
SemaphoreHandle_t audioBus;
QueueHandle_t jobs, commands;
String apiUrl, apiToken, ca;
char portalCode[17], portalName[18];
std::atomic<bool> radioPaused{false};
unsigned page = 0;
bool details = false, pattern = false, lastPage = false, demo = false, displayReady = false;
uint32_t answerAt = 0;
namespace {
Preferences prefs;
bool menu;
unsigned selected = 0;
bool redraw = true, dark;
uint32_t lastAction, previous, lastTouch;
Button key;
float random01() { return (esp_random() >> 8) / 16777216.f; }
Motion motion(random01);
Playback playback;

void restore() {
  if (!prefs.begin("speaker", false)) return;
  if (prefs.getBytesLength("options") == sizeof(settings)) {
    Settings stored;
    if (prefs.getBytes("options", &stored, sizeof(stored)) && stored.version == 1 &&
        stored.volume > 0 && stored.volume <= 100 && stored.brightness >= 10 && stored.brightness <= 100) {
      settings = stored;
      return;
    }
  }
  settings.volume = constrain(int(prefs.getUChar("volume", 25)), 1, 100);
  settings.mute = prefs.getBool("mute", true);
}

void openMenu() {
  cancelTurn();
  menu = true;
  selected = 0;
  details = false;
  pattern = false;
  demo = false;
  redraw = true;
}

void choose() {
  if (waiting) return;
  menu = false;
  redraw = true;
  switch (selected) {
    case 0: settings.volume = settings.volume >= 100 ? 25 : settings.volume + 25; break;
    case 1: settings.mute = !settings.mute; stopSpeaker(); break;
    case 2: settings.brightness = settings.brightness >= 100 ? 20 : settings.brightness + 20;
      setBacklight(settings.brightness); break;
    case 3: settings.mic = !settings.mic; break;
    case 4: settings.camera = !settings.camera; break;
    case 5: closePortal = false; schedule(Job::Portal); return;
    case 6: schedule(Job::Switch); return;
    case 7: settings.offline = !settings.offline; break;
    case 8: settings.rest = !settings.rest; break;
    case 9: details = true; return;
    case 10: sleepDevice(false); return;
    case 11: sleepDevice(true); return;
    case 12: diagnostic = !diagnostic; networkTest = false; pattern = diagnostic;
      listening = !diagnostic && !settings.mute && !settings.rest;
      logMemory("DIAG"); message = ""; return;
    case 13: demo = true; return;
    default: return;
  }
  saveSettings();
  menu = true;
}

void beginTurn(bool camera) {
  if (waiting || sleeping || remoteSleep || settings.rest || (!diagnostic && link != Link::Online)) {
    if (!waiting) message = "OFFLINE / REST";
    return;
  }
  if (camera ? (!TALOS_CAMERA || !settings.camera) : (!TALOS_MIC || !settings.mic)) { message = camera ? "CAM OFF" : "MIC OFF"; return; }
  if (!displayReady && !diagnostic) { fail("LCD ERROR"); return; }
  if (!reply || !jobs) { fail("PSRAM LOW"); return; }
  if (speakerPlaying()) { message = "VOICE BUSY"; return; }
  if (camera || phase != Phase::Photo) media.photo = 0;
  media.diagnostic = diagnostic;
  media.started = millis();
  media.length = 0;
  finishRecording = false;
  if (camera) reply->change[0] = 0;
  phase = camera ? Phase::Capture : Phase::Record;
  message = "";
  if (!schedule(camera ? Job::Capture : Job::Record)) fail("CAPTURE BUSY");
}

void handleKey(Key press) {
  if (press == Key::None) return;
  if (diagnostic) Serial.printf("KEY %d\n", int(press));
  if (link == Link::Portal) { closePortal = true; return; }
  if (press == Key::Stop) {
    if (phase == Phase::Record) finishRecording = true;
    else cancelTurn();
    return;
  }
  if (press == Key::Long || press == Key::Menu) {
    demo = false;
    if (menu) menu = false;
    else if (diagnostic || press == Key::Menu) openMenu();
    else {
      cancelTurn();
      details = pattern = false;
      settings.rest = !settings.rest;
      saveSettings();
      motion.set(findPose(settings.rest ? "sleep" : "idle"));
    }
    return;
  }
  if (menu) {
    if (press == Key::Double) choose();
    else selected = (selected + 1) % 14;
    return;
  }
  if (demo || details || pattern) { demo = details = pattern = false; return; }
  if (reply && !waiting && reply->change[0] && press == Key::Double) { cancelTurn(); return; }
  if (diagnostic && phase == Phase::Photo) { cancelTurn(); return; }
  beginTurn(press == Key::Double);
}

void handleTouch(int x, int y, int gesture) {
  if (link == Link::Portal) { closePortal = true; return; }
  if (menu) {
    if (gesture == 1 || gesture == 2) selected = (selected + (gesture == 1 ? 13 : 1)) % 14;
    else if (y >= 34 && y < 230) { selected = (y - 34) / 14; choose(); }
    return;
  }
  if (demo || details || pattern) { demo = details = pattern = false; return; }
  if (phase == Phase::Record || phase == Phase::Capture || phase == Phase::Thinking || phase == Phase::Photo) {
    cancelTurn(); return;
  }
  if (phase == Phase::Speaking) { stopSpeaker(); phase = Phase::Idle; return; }
  if (reply && !waiting && reply->change[0] && y < 200) { ++page; return; }
  if (reply && !waiting && reply->change[0] && y >= 200 && millis() - answerAt < 120000) {
    if (x < 70) cancelTurn();
    else if (x < 150) { page = lastPage ? 0 : page + 1; lastPage = false; }
    else if (lastPage && link == Link::Online && !waiting) {
      phase = Phase::Thinking;
      if (!schedule(Job::Confirm)) fail("BUSY");
    }
    return;
  }
  if (gesture == 1 || gesture == 2) { openMenu(); return; }
  if (gesture == 3 || gesture == 4) { details = true; return; }
  if (diagnostic) {
    if (x < 80) tone();
    else if (x < 160) schedule(Job::Scan);
    else schedule(Job::Ble);
    return;
  }
  if (!TALOS_TOUCH || remoteSleep || settings.rest) return;
  if (!speakerPlaying()) motion.react(findPose("happy"), 1800);
  if (link == Link::Online) sendTouch();
  else message = "OFFLINE - WAITING";
}

void diagnosticInput() {
  // Commands are deliberately available only in a local diagnostic session.
  if (!diagnostic || !Serial.available()) return;
  const char cmd = Serial.peek();
  if (!strchr("!acmbwspdtl0123456789", cmd)) { Serial.read(); return; }
  Serial.read();
  if (cmd == '!') cancelTurn();
  if (waiting) return;
  menu = pattern = details = demo = false;
  if (cmd >= '0' && cmd <= '9') motion.set(&poses[cmd - '0']);
  switch (cmd) {
    case 'a': tone(); break;
    case 'c': beginTurn(true); break;
    case 'm': beginTurn(false); break;
    case 'b': schedule(Job::Ble); break;
    case 'w': networkTest = !networkTest; schedule(Job::Sync); break;
    case 's': schedule(Job::Scan); break;
    case 'p': pattern = true; break;
    case 'd': sleepDevice(true); break;
    case 'l': sleepDevice(false); break;
    case 't': logMemory("CHECK"); break;
  }
  redraw = true;
}
}

void logMemory(const char* tag) {
  Serial.printf("%s heap %u largest %u PSRAM %u largest %u\n", tag, ESP.getFreeHeap(), ESP.getMaxAllocHeap(),
    ESP.getFreePsram(), unsigned(heap_caps_get_largest_free_block(MALLOC_CAP_SPIRAM)));
}

void saveSettings() {
  listening = !settings.mute && !settings.rest && !diagnostic;
  radioPaused = settings.offline || settings.rest;
  if (prefs.putBytes("options", &settings, sizeof(settings)) != sizeof(settings)) message = "NVS ERROR";
}

bool schedule(Job job) {
  auto queue = job == Job::Record || job == Job::Capture ? jobs : commands;
  if (!queue || waiting.exchange(true)) return false;
  const Action action{job, generation.load()};
  if (xQueueSend(queue, &action, 0)) return true;
  waiting = false;
  return false;
}

void cancelTurn() {
  ++generation;
  stopSpeaker();
  if (phase == Phase::Capture) digitalWrite(board::cameraPower, HIGH);
  if (phase == Phase::Record) digitalWrite(board::speakerEnable, HIGH);
  if (!waiting) {
    if (media.photo && media.data) memset(media.data + 4 + maxWav, 0, media.photo);
    if (media.preview) memset(media.preview, 0, 240 * 180 * 2);
    media.photo = media.length = 0;
    if (reply) reply->change[0] = 0;
  }
  phase = Phase::Idle;
  motion.set(findPose("idle"));
  message = "";
}

void fail(const char* reason) { message = reason; phase = Phase::Error; }
}

void setup() {
  using namespace talos;
  Serial.begin(115200);
  pinMode(board::key, INPUT_PULLUP);
  pinMode(board::speakerEnable, OUTPUT); digitalWrite(board::speakerEnable, HIGH);
  pinMode(board::cameraPower, OUTPUT); digitalWrite(board::cameraPower, HIGH);
  if (!digitalRead(board::key) && esp_sleep_get_wakeup_cause() == ESP_SLEEP_WAKEUP_UNDEFINED) {
    delay(1000);
    diagnostic = !digitalRead(board::key);
    pattern = diagnostic;
  }
  restore();
  listening = !diagnostic && !settings.mute && !settings.rest;
  radioPaused = settings.offline || settings.rest;
  spiMutex = xSemaphoreCreateMutex();
  audioBus = xSemaphoreCreateMutex();
  reply = static_cast<Reply*>(ps_calloc(1, sizeof(Reply)));
  startDisplay();
  if (TALOS_SPEECH) startSpeaker();
  if (TALOS_MIC || TALOS_CAMERA) startCapture();
  if (TALOS_NETWORK) startNetwork();
  Serial.printf("GaaSify Talos V1.2 %s %s flash %u PSRAM %u\n", TALOS_VERSION,
    diagnostic ? "DIAG" : "NORMAL", ESP.getFlashChipSize(), ESP.getPsramSize());
  Serial.printf("Persona %s · %s\n", personaVersion, builtAt);
  logMemory("BOOT");
  lastAction = millis();
}

void loop() {
  using namespace talos;
  const auto now = millis();
  diagnosticInput();
  const auto active = phase.load();
  const bool urgent = active == Phase::Capture || active == Phase::Record || active == Phase::Thinking ||
    active == Phase::Speaking || speakerPlaying();
  const bool canRest = active == Phase::Idle || active == Phase::Speaking;
  const Key press = key.update(!digitalRead(board::key), now, urgent, canRest);
  int x, y, gesture;
  if (TALOS_TOUCH) readTouch(x, y, gesture);
  else x = y = gesture = -1;
  if (press != Key::None || (x >= 0 && now - lastTouch >= 250)) {
    lastAction = now;
    redraw = true;
    if (dark) {
      setBacklight(settings.brightness);
      dark = false;
      if (press == Key::Long || press == Key::Menu) handleKey(press);
    } else if (press != Key::None) handleKey(press);
    else { lastTouch = now; handleTouch(x, y, gesture); }
  }
  if (now - previous < 50) { delay(5); return; }
  const auto elapsed = now - previous;
  previous = now;
  checkPower(now);
  if (battery.low >= 3 && !diagnostic) {
    battery.low = 0;
    sleepDevice(true);
    return;
  }
  receiveState(motion, playback);
  static Phase last = Phase::Idle;
  auto current = phase.load();
  if (current != last) {
    if (current == Phase::Speaking) { answerAt = now; lastAction = now; page = 0; lastPage = false; }
    if (current != Phase::Idle) motion.set(current == Phase::Speaking && reply ? reply->pose : findPose(poseFor(current)));
    else motion.set(findPose("idle"));
    redraw = true;
    last = current;
  }
  if (current == Phase::Speaking && !speakerPlaying() && now - answerAt > 5000) phase = Phase::Idle;
  if (current == Phase::Photo && now - media.started > 60000) cancelTurn();
  if (current == Phase::Error && now - lastAction > 8000) cancelTurn();
  if (reply && !waiting && reply->change[0] && now - answerAt >= 120000) { reply->change[0] = 0; redraw = true; }
  if (!diagnostic && !demo && !menu && !details && !waiting && current == Phase::Idle && !speakerPlaying() &&
      talos::link != Link::Portal && now - lastAction > 120000 && !dark) { setBacklight(0); dark = true; }
  if (dark && speakerPlaying()) { dark = false; lastAction = now; setBacklight(settings.brightness); redraw = true; }
  if (dark) { delay(40); return; }
  if (remoteSleep) motion.set(findPose("sleep"));
  else if (demo) motion.set(&poses[(now / 4000) % 10]);
  else if (settings.rest && current == Phase::Idle) motion.set(findPose("sleep"));
  draw(motion.advance(elapsed, speechAmplitude()), menu, selected, redraw);
  redraw = false;
}
