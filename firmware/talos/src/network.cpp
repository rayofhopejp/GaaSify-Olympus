#include <Arduino.h>
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <sys/time.h>
#include "connect.h"
#include "board.h"
#include "polling.h"
#include "speaker.h"

namespace talos {
namespace {
struct Event { char id[37]; uint32_t created; char voice[33]; };
char caption[256] = {};
uint32_t captionUntil = 0;
struct Update { bool online; State state; char connection[33]; Dashboard dashboard; };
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
  if (!uuid(id) || !json["expiresAt"].is<uint64_t>()) return false;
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

bool parseState(const String& body, Update& update) {
  auto& state = update.state;
  StaticJsonDocument<3072> data;
  if (deserializeJson(data, body) || !data["revision"].is<uint32_t>() || !data["serverTime"].is<uint64_t>()) return false;
  const uint64_t server = data["serverTime"].as<uint64_t>();
  if (server + 15000 < epochMs() || server > epochMs() + 15000) return false;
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
  if (data["dashboard"].is<JsonObject>()) {
    auto summary = data["dashboard"];
    if (!summary["quests"].is<int>() || !summary["title"].is<const char*>()) return false;
    update.dashboard.quests = summary["quests"].as<int>();
    update.dashboard.points = summary["points"] | -1;
    if (update.dashboard.quests < 0 || update.dashboard.points < -1 || update.dashboard.points > 100 ||
        strlcpy(update.dashboard.title, summary["title"], sizeof(update.dashboard.title)) >= sizeof(update.dashboard.title)) return false;
  }
  return state.pose && state.revision && state.options.speed >= 0.5f && state.options.speed <= 2 &&
    state.options.frequency >= 0.5f && state.options.frequency <= 2 &&
    instruction(data["reaction"], state.reaction, false) &&
    instruction(data["museSpeech"], state.museSpeech, false) &&
    instruction(data["museSpeech"], state.museSpeech, true);
}

class Body : public Stream {
public:
  String text;
  size_t limit;
  explicit Body(size_t max) : limit(max) {}
  int available() override { return 0; }
  int read() override { return -1; }
  int peek() override { return -1; }
  void flush() override {}
  size_t write(uint8_t b) override { return write(&b, 1); }
  size_t write(const uint8_t* bytes, size_t n) override {
    if (text.length() + n > limit || !text.concat(reinterpret_cast<const char*>(bytes), n)) return 0;
    return n;
  }
};

bool begin(HTTPClient& http, WiFiClientSecure& tls, const char* path, bool conversation = false) {
  if (apiUrl.isEmpty() || ca.isEmpty() || apiToken.isEmpty()) return false;
  tls.setCACert(ca.c_str());
  tls.setHandshakeTimeout(8);
  http.setConnectTimeout(5000);
  http.setTimeout(conversation ? 32000 : 5000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  http.setReuse(false);
  if (!http.begin(tls, apiUrl + "/api/v1/talos/" + path)) return false;
  http.addHeader("Authorization", "Bearer " + apiToken);
  const char* headers[] = {"Content-Type"};
  http.collectHeaders(headers, 1);
  return true;
}

bool readBody(HTTPClient& http, Body& body) {
  if (!http.header("Content-Type").startsWith("application/json") || http.getSize() > int(body.limit)) return false;
  return http.writeToStream(&body) > 0;
}

int stateRequest(const Event* pending, Update& update, const char* connection) {
  WiFiClientSecure tls;
  HTTPClient http;
  if (!begin(http, tls, pending ? "events" : "state")) return -1;
  int code;
  if (pending) {
    http.addHeader("Content-Type", "application/json");
    if (*pending->voice) http.addHeader("X-Talos-Voice", pending->voice);
    const char* type = *pending->voice ? "spoke" : "touch";
    code = http.POST(String("{\"eventId\":\"") + pending->id + "\",\"type\":\"" + type + "\"}");
  } else {
    if (*connection) http.addHeader("X-Talos-Voice", connection);
    http.addHeader("X-Talos-Dashboard", "1");
    http.addHeader("X-Talos-Muse", "1");
    http.addHeader("X-Talos-Lifecycle", "1");
    if (phase != Phase::Idle || speakerPlaying()) http.addHeader("X-Talos-Busy", "1");
    code = http.GET();
    if (code == 200) {
      Body body(4096);
      if (!readBody(http, body) || !parseState(body.text, update)) code = -1;
    }
  }
  http.end();
  return code;
}

bool fillText(char* target, size_t capacity, JsonVariantConst field) {
  if (!field.is<const char*>()) return false;
  return strlcpy(target, field.as<const char*>(), capacity) < capacity;
}

bool parseReply(const String& json) {
  DynamicJsonDocument data(16384);
  if (!reply || deserializeJson(data, json) || !fillText(reply->heard, sizeof(reply->heard), data["question"]) ||
      !fillText(reply->text, sizeof(reply->text), data["reply"]) || !*reply->text) return false;
  const char* pose = data["expression"] | "";
  if (strcmp(pose, "normal") && strcmp(pose, "happy") && strcmp(pose, "review") && strcmp(pose, "encourage")) return false;
  reply->pose = findPose(pose);
  reply->ticket[0] = reply->change[0] = reply->preview[0] = 0;
  if (data.containsKey("ticket")) {
    if (!fillText(reply->ticket, sizeof(reply->ticket), data["ticket"]) ||
        strspn(reply->ticket, "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_") != strlen(reply->ticket)) return false;
  }
  if (data.containsKey("change")) {
    if (!uuid(data["change"]["id"] | "") ||
        !fillText(reply->preview, sizeof(reply->preview), data["change"]["text"])) return false;
    strlcpy(reply->change, data["change"]["id"], sizeof(reply->change));
  }
  return true;
}

int sendTurn(const Action& work) {
  const bool confirm = work.job == Job::Confirm;
  const bool photo = media.photo > 0;
  if (!reply || work.generation != generation || link != Link::Online) return -1;
  static uint32_t previous = 0;
  const uint32_t now = millis();
  if (confirm && (!reply->change[0] || now - previous >= 120000)) return 409;
  if (!*reply->session || now - previous >= 900000) {
    strlcpy(reply->session, event().id, sizeof(reply->session));
    reply->change[0] = 0;
  }
  if (!confirm) strlcpy(reply->turn, event().id, sizeof(reply->turn));
  WiFiClientSecure tls;
  HTTPClient http;
  if (!begin(http, tls, confirm ? "conversation/confirm" : photo ? "conversation/photo" : "conversation", true)) return -1;
  http.addHeader("X-Talos-Session", reply->session);
  http.addHeader("X-Talos-Turn", reply->turn);
  if (voiceEnabled()) http.addHeader("X-Talos-Speak", "1");
  if (!photo && !confirm && reply->change[0] && now - previous < 120000)
    http.addHeader("X-Talos-Confirm", reply->change);
  http.addHeader("Content-Type", confirm ? "application/json" : photo ? "application/octet-stream" : "audio/wav");
  int code = -1;
  if (work.generation == generation) {
    code = confirm ? http.POST(String("{\"id\":\"") + reply->change + "\"}") :
      http.POST(media.data + (photo ? 0 : 4), media.length);
    reply->change[0] = 0;
  }
  Body body(24000);
  if (code == 200 && (!readBody(http, body) || !parseReply(body.text))) code = -1;
  http.end();
  previous = millis();
  return code;
}

void offline(Link reason) {
  link = reason;
  Update update{};
  xQueueOverwrite(incoming, &update);
}

void sendConversation(const Action& work) {
  int code = sendTurn(work);
  if (media.data && media.length) {
    const auto size = media.photo ? maxWav + 4 + media.photo : media.length + 4;
    memset(media.data, 0, size);
  }
  if (media.preview) memset(media.preview, 0, 240 * 180 * 2);
  media.photo = media.length = 0;
  if (work.generation != generation && reply) { reply->change[0] = 0; reply->ticket[0] = 0; }
  if (work.generation == generation) {
    if (code == 200) {
      if (*reply->ticket && voiceEnabled()) speakReply();
      phase = Phase::Speaking;
      message = "";
    } else {
      if (authRejected(code)) offline(Link::Denied);
      fail(code == 429 ? "LIMIT" : code == 409 ? "EXPIRED / BUSY" : code == 401 ? "AUTH" : "TURN ERROR");
    }
  }
  waiting = false;
}

void worker(void*) {
  loadNetworks();
  WiFi.persistent(false);
  WiFi.setAutoReconnect(false);
  Polling polling;
  NetworkList list;
  list.count = networkCount;
  uint32_t next = 0, started = 0, clockAt = 0;
  bool joining = false, synced = false, limited = false, quiet = false;
  Event pending{};
  char connection[33] = {};
  for (;;) {
    usbCommand();
    const auto now = millis();
    Action action{};
    if (xQueueReceive(commands, &action, 0)) {
      if (action.job == Job::Upload || action.job == Job::Confirm) {
        sendConversation(action);
        next = millis();
        polling.activate(next);
        continue;
      }
      if (action.job == Job::Sync) next = now;
      else {
        WiFi.disconnect();
        joining = synced = false;
        connection[0] = 0;
        offline(Link::Offline);
        if (action.job == Job::Portal) provision();
        quiet = false; radioOff = false;
        if (action.job == Job::Scan) scanNetworks();
        if (action.job == Job::Ble) { WiFi.mode(WIFI_OFF); bleTest(); }
        list.choose(action.job == Job::Switch ? list.index + 1 : 0, millis());
        networkIndex = list.index;
      }
      waiting = false;
    }
    if (sleeping || radioPaused || !list.count ||
        (diagnostic && !networkTest)) {
      if (!quiet) {
        if (connection[0] && !sleeping && WiFi.status() == WL_CONNECTED) {
          Update discard{};
          stateRequest(nullptr, discard, "off");
        }
        WiFi.disconnect(); WiFi.mode(WIFI_OFF);
        connection[0] = 0;
        joining = synced = false;
        offline(radioPaused ? Link::Rest : !list.count ? Link::Unconfigured : Link::Offline);
        quiet = true;
        radioOff = true;
      }
      delay(80);
      continue;
    }
    if (quiet) { quiet = false; radioOff = false; list.choose(0, now); }
    if (WiFi.status() != WL_CONNECTED) {
      if (link == Link::Online || synced) {
        connection[0] = 0;
        synced = false;
        offline(Link::Offline);
      }
      if (joining && now - started >= 10000) {
        WiFi.disconnect();
        list.failure(now, esp_random());
        joining = false;
        offline(Link::Offline);
      }
      if (!joining && due(now, list.retryAt)) {
        WiFi.mode(WIFI_STA);
        WiFi.setSleep(true);
        networkIndex = list.index;
        WiFi.begin(networks[list.index].ssid, networks[list.index].password);
        started = now;
        joining = true;
        link = Link::Joining;
      }
      delay(75);
      continue;
    }
    if (joining) {
      joining = false;
      list.success();
      next = now;
      limited = false;
      if (diagnostic) Serial.printf("Wi-Fi connected, profile %u, RSSI %d\n", list.index + 1, WiFi.RSSI());
    }
    if (diagnostic || apiUrl.isEmpty()) {
      link = Link::Unconfigured;
      delay(100);
      continue;
    }
    if (!synced || now - clockAt >= 3600000) {
      configTime(0, 0, "pool.ntp.org");
      clockAt = now;
      synced = true;
    }
    if (time(nullptr) < 1700000000) {
      link = Link::Clock;
      if (now - clockAt >= 30000) synced = false;
      delay(200);
      continue;
    }
    if (!pending.id[0] && xQueueReceive(outgoing, &pending, 0)) polling.activate(pending.created);
    if (pending.id[0] && now - pending.created > interactiveWindowMs) pending = {};
    const bool enabled = voiceEnabled();
    if (phase == Phase::Record || phase == Phase::Capture || phase == Phase::Photo || phase == Phase::Thinking ||
        (!due(now, next) && (limited || (!pending.id[0] && enabled == bool(*connection))))) {
      delay(60);
      continue;
    }
    if (!enabled && *connection) strcpy(connection, "off");
    else if (enabled && !*connection)
      snprintf(connection, sizeof(connection), "%08x%08x%08x%08x", esp_random(), esp_random(), esp_random(), esp_random());
    Update update{};
    int code = 200;
    if (pending.id[0]) {
      code = stateRequest(&pending, update, connection);
      if (code == 200 || code == 202 || (code == 410 && *pending.voice)) { pending = {}; code = 200; }
    }
    if (code == 200 || code == 202) code = stateRequest(nullptr, update, connection);
    if (code == 200) {
      limited = false;
      link = Link::Online;
      update.online = true;
      if (strcmp(connection, "off")) strlcpy(update.connection, connection, sizeof(update.connection));
      else connection[0] = 0;
      if (update.state.museSpeech.id[0]) polling.activate(millis());
      xQueueOverwrite(incoming, &update);
      next = millis() + polling.success(millis(), enabled);
    } else {
      limited = true;
      connection[0] = 0;
      offline(authRejected(code) ? Link::Denied : Link::Offline);
      next = millis() + polling.failure(isLimited(code), esp_random());
    }
    delay(10);
  }
}
}

void startNetwork() {
  outgoing = xQueueCreate(4, sizeof(Event));
  incoming = xQueueCreate(1, sizeof(Update));
  commands = xQueueCreate(3, sizeof(Action));
  if (!outgoing || !incoming || !commands ||
      xTaskCreatePinnedToCore(worker, "talos-net", 20480, nullptr, 1, nullptr, 0) != pdPASS) {
    commands = nullptr;
    message = "NETWORK RAM LOW";
  }
}

void sendSpoke(const char* id, const char* connection) {
  if (!outgoing) return;
  Event receipt{{}, millis(), {}};
  strlcpy(receipt.id, id, sizeof(receipt.id));
  strlcpy(receipt.voice, connection, sizeof(receipt.voice));
  xQueueSend(outgoing, &receipt, 0);
}

const char* museCaption() {
  return *caption && !due(millis(), captionUntil) && voiceEnabled() ? caption : nullptr;
}

void sendTouch() {
  if (outgoing && link == Link::Online) {
    const Event touch = event();
    xQueueSend(outgoing, &touch, 0);
  }
}

void receiveState(Motion& motion, Playback& playback) {
  static const Pose* speakingPose = nullptr;
  static const Pose* basePose = nullptr;
  if (speakingPose && !speakerPlaying()) {
    speakingPose = nullptr;
    if (basePose && phase == Phase::Idle) motion.set(basePose);
  }
  Update update{};
  if (!incoming || !xQueueReceive(incoming, &update, 0)) return;
  static bool online = false;
  if (!update.online) {
    dashboard.stale = true;
    if (online) {
      stopSpeaker();

    }
    online = false;
    if (phase == Phase::Record || phase == Phase::Photo || phase == Phase::Capture) cancelTurn();
    if (phase == Phase::Idle && !remoteSleep) playback.offline(motion);
    return;
  }
  if (remoteSleep != update.state.remoteSleep) {
    remoteSleep = update.state.remoteSleep;
    if (remoteSleep) {
      cancelTurn();
      stopSpeaker();
      caption[0] = 0;
      setBacklight(settings.brightness / 3);
    } else setBacklight(settings.brightness);
    playback.offline(motion);
  }
  online = true;
  if (update.dashboard.quests >= 0) { dashboard = update.dashboard; dashboard.stale = false; }
  if (remoteSleep || speakerPlaying() || demo || phase != Phase::Idle || (reply && !waiting && reply->change[0])) return;
  const auto now = epochMs();
  playback.apply(motion, update.state, now);
  if (*update.connection && voiceEnabled() && playback.announce(motion, update.state.museSpeech, now)) {
    const auto& cue = update.state.museSpeech;
    basePose = update.state.pose;
    speakingPose = cue.pose;
    motion.react(speakingPose, 90000);
    strlcpy(caption, cue.text, sizeof(caption));
    captionUntil = millis() + 8000;
    speakRemote(cue, update.connection);
  }
}
}
