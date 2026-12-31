#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <sys/time.h>
#include "network.h"
#include "polling.h"
#include "speaker.h"

namespace {
struct Event { char id[37]; uint32_t created; char voice[33]; };
struct Update { bool online; talos::State state; char connection[33]; };
QueueHandle_t outgoing, incoming;


uint64_t epochMs() {
  timeval now;
  gettimeofday(&now, nullptr);
  return static_cast<uint64_t>(now.tv_sec) * 1000 + now.tv_usec / 1000;
}

Event event() {
  uint8_t bytes[16];
  esp_fill_random(bytes, sizeof(bytes));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  Event result{{}, millis(), {}};
  size_t pos = 0;
  for (int i = 0; i < 16; ++i) {
    if (i == 4 || i == 6 || i == 8 || i == 10) result.id[pos++] = '-';
    snprintf(result.id + pos, 3, "%02x", bytes[i]);
    pos += 2;
  }
  return result;
}

bool instruction(JsonObjectConst json, talos::Instruction& result, bool speech) {
  if (json.isNull()) return true;
  const char* id = json["id"] | "";
  if (strlen(id) != 36 || !json["expiresAt"].is<uint64_t>()) return false;
  strcpy(result.id, id);
  result.expiresAt = json["expiresAt"].as<uint64_t>();
  if (!speech) {
    result.pose = talos::findPose(json["pose"] | "");
    return result.pose != nullptr;
  }
  const char* text = json["text"] | "";
  if (!*text || strlen(text) >= sizeof(result.text)) return false;
  strcpy(result.text, text);
  return true;
}

bool parseState(const String& body, talos::State& state) {
  StaticJsonDocument<2048> data;
  if (deserializeJson(data, body) || !data["revision"].is<uint32_t>()) return false;
  state.remoteSleep = data["sleeping"] | false;
  state.revision = data["revision"].as<uint32_t>();
  state.pose = talos::findPose(data["pose"] | "");
  auto options = data["animation"];
  if (!options["blink"].is<bool>() || !options["breathe"].is<bool>() || !options["talk"].is<bool>()) return false;
  state.options.blink = options["blink"];
  state.options.breathe = options["breathe"];
  state.options.talk = options["talk"];
  state.options.speed = options["speed"] | 0.f;
  state.options.frequency = options["frequency"] | 0.f;
  return state.pose && state.revision && state.options.speed >= 0.5f && state.options.speed <= 2 &&
    state.options.frequency >= 0.5f && state.options.frequency <= 2 &&
    instruction(data["reaction"], state.reaction, false) && instruction(data["museSpeech"], state.museSpeech, false) &&
    instruction(data["museSpeech"], state.museSpeech, true);
}

bool validConfig(JsonObjectConst data) {
  const String url = data["url"] | "";
  const String token = data["token"] | "";
  const String ca = data["ca"] | "";
  return url.startsWith("https://") && url.length() > 8 && url.indexOf('/', 8) < 0 &&
    url.indexOf('@') < 0 && url.indexOf('?') < 0 && url.indexOf('#') < 0 &&
    token.length() == 81 && token[16] == '.' && token.indexOf('\n') < 0 && token.indexOf('\r') < 0 &&
    ca.startsWith("-----BEGIN CERTIFICATE-----") && strlen(data["ssid"] | "") > 0 &&
    strlen(data["ssid"] | "") <= 32 && strlen(data["password"] | "") >= 8 && strlen(data["password"] | "") <= 63;
}

void provision(Preferences& storage) {
  if (!Serial.available()) return;
  Serial.setTimeout(1500);
  String line = Serial.readStringUntil('\n');
  if (line == "CLEAR") {
    storage.remove("config");
    Serial.println("CLEARED");
    ESP.restart();
  }
  DynamicJsonDocument data(4096);
  if (line.length() <= 4096 && !deserializeJson(data, line) && validConfig(data.as<JsonObjectConst>()) &&
      storage.putString("config", line) == line.length()) {
    Serial.println("SAVED");
    ESP.restart();
  }
  Serial.println("INVALID");
}

int request(JsonObjectConst config, const Event* pending, talos::State& state, const char* connection) {
  WiFiClientSecure tls;
  tls.setCACert(config["ca"].as<const char*>());
  tls.setHandshakeTimeout(8);
  HTTPClient http;
  http.setConnectTimeout(5000);
  http.setTimeout(5000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  http.setReuse(false);
  String url = config["url"].as<String>() + "/api/v1/talos/" + (pending ? "events" : "state");
  if (!http.begin(tls, url)) return -1;
  http.addHeader("Authorization", String("Bearer ") + config["token"].as<String>());
  int code;
  if (pending) {
    StaticJsonDocument<128> data;
    data["eventId"] = pending->id;
    data["type"] = *pending->voice ? "spoke" : "touch";
    if (*pending->voice) http.addHeader("X-Talos-Voice", pending->voice);
    String body;
    serializeJson(data, body);
    http.addHeader("Content-Type", "application/json");
    code = http.POST(body);
  } else {
    if (*connection) http.addHeader("X-Talos-Voice", connection);
    http.addHeader("X-Talos-Muse", "1");
    http.addHeader("X-Talos-Lifecycle", "1");
    if (speakerPlaying()) http.addHeader("X-Talos-Busy", "1");
    code = http.GET();
    if (code == 200 && (http.getSize() > 2048 || !parseState(http.getString(), state))) code = -1;
  }
  http.end();
  return code;
}

void worker(void*) {
  Preferences storage;
  storage.begin("talos", false);
  DynamicJsonDocument data(4096);
  const bool configured = !deserializeJson(data, storage.getString("config")) && validConfig(data.as<JsonObjectConst>());
  auto config = data.as<JsonObjectConst>();
  WiFi.persistent(false);
  WiFi.mode(WIFI_STA);
  WiFi.setAutoReconnect(false);
  talos::Polling polling;
  uint32_t next = 0;
  bool started = false, synced = false, retrying = false, listening = false;
  char lastAnnouncement[37] = {};
  Event pending{};
  char connection[33] = {};
  for (;;) {
    provision(storage);
    if (!configured) { delay(100); continue; }
    const uint32_t now = millis();
    if (!pending.id[0] && xQueueReceive(outgoing, &pending, 0)) polling.activate(pending.created);
    const bool enabled = voiceEnabled();
    if (static_cast<int32_t>(now - next) < 0 &&
        (retrying || (!pending.id[0] && enabled == listening && WiFi.status() == WL_CONNECTED))) {
      delay(50);
      continue;
    }
    listening = enabled;
    bool ok = false, limited = false;
    if (WiFi.status() != WL_CONNECTED) {
      // A Wi-Fi reconnect must never resume the old announcement queue.
      if (started) {
        connection[0] = 0;
        Update offline{};
        xQueueOverwrite(incoming, &offline);
        WiFi.disconnect();
      }
      WiFi.begin(config["ssid"].as<const char*>(), config["password"].as<const char*>());
      started = true;
      for (int i = 0; i < 80 && WiFi.status() != WL_CONNECTED; ++i) delay(100);
    }
    if (WiFi.status() == WL_CONNECTED) {
      if (!synced) {
        configTime(0, 0, "pool.ntp.org");
        synced = true;
      }
      for (int i = 0; i < 50 && time(nullptr) < 1700000000; ++i) delay(100);
      if (time(nullptr) >= 1700000000) {
        if (!enabled) {
          if (*connection) strcpy(connection, "off");
        } else if (!connection[0] || !strcmp(connection, "off")) {
          snprintf(connection, sizeof(connection), "%08x%08x%08x%08x", esp_random(), esp_random(), esp_random(), esp_random());
        }
        if (pending.id[0] && millis() - pending.created > talos::interactiveWindowMs) pending = {};
        Update update{};
        int code = 200;
        if (pending.id[0]) {
          code = request(config, &pending, update.state, connection);
          if (code == 200 || code == 202 || (code == 410 && *pending.voice)) { pending = {}; code = 200; }
        }
        if (code == 200 || code == 202) code = request(config, nullptr, update.state, connection);
        ok = code == 200;
        limited = code == 429 || code == 401 || code == 403;
        if (ok) {
          update.online = true;
          if (strcmp(connection, "off")) strlcpy(update.connection, connection, sizeof(update.connection));
          else connection[0] = 0;
          const auto& cue = update.state.museSpeech;
          if (cue.id[0] && strcmp(lastAnnouncement, cue.id) && cue.expiresAt > epochMs()) {
            strcpy(lastAnnouncement, cue.id);
            polling.activate(millis());
          }
          xQueueOverwrite(incoming, &update);
        }
      }
    }
    retrying = !ok;
    if (ok) {
      next = millis() + polling.success(millis(), listening);
    } else {
      connection[0] = 0;
      Update offline{};
      xQueueOverwrite(incoming, &offline);
      next = millis() + polling.failure(limited, esp_random());
    }
  }
}
}

void startNetwork() {
  outgoing = xQueueCreate(4, sizeof(Event));
  incoming = xQueueCreate(1, sizeof(Update));
  if (outgoing && incoming) xTaskCreatePinnedToCore(worker, "talos-net", 16384, nullptr, 1, nullptr, 0);
}

void sendTouch() {
  const Event touch = event();
  if (outgoing) xQueueSend(outgoing, &touch, 0);
}

void sendSpoke(const char* id, const char* connection) {
  Event receipt{};
  strlcpy(receipt.id, id, sizeof(receipt.id));
  strlcpy(receipt.voice, connection, sizeof(receipt.voice));
  receipt.created = millis();
  if (outgoing) xQueueSend(outgoing, &receipt, 0);
}

void receiveState(talos::Motion& motion, talos::Playback& playback) {
  Update update{};
  if (!incoming || !xQueueReceive(incoming, &update, 0)) return;
  static bool asleep = false;
  if (!update.online) {
    stopSpeaker();
    if (!asleep) playback.offline(motion);
    return;
  }
  if (update.state.remoteSleep != asleep) {
    asleep = update.state.remoteSleep;
    playback.offline(motion);
    if (asleep) {
      stopSpeaker();
      motion.set(talos::findPose("sleep"));
    }
  }
  if (asleep || speakerPlaying()) return;
  const auto now = epochMs();
  playback.apply(motion, update.state, now);
  if (*update.connection && voiceEnabled() && playback.announce(motion, update.state.museSpeech, now))
    speakRemote(update.state.museSpeech, update.connection);
}
