// Muse runs the conversation. Olympus owns the queue, sleep and TTS quota.
#include "talos_gadget.h"
#include "policy.h"
#include "motion.h"
#include "esp_crt_bundle.h"
#include "esp_http_client.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "esp_system.h"
#include "esp_sntp.h"
#include "nvs.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include <atomic>
#include <cstdio>
#include <cstring>
extern "C" {
#include "muse_audio.h"
#include "muse_state.h"
#include "muse_settings.h"
#include "muse_wifi.h"
}

namespace {
struct Config {
    char origin[128];
    char token[82];
    char session[37];
};
Config settings{};
std::atomic<bool> synced, sleeping{true}, micEnabled, cameraEnabled, playing, capturing;
std::atomic<int> sleepRequest{-1};
std::atomic<int64_t> freshUntil;
std::atomic<const talos::Pose*> selected, speaking;
std::atomic<int64_t> poseUntil;
char connection[33];
QueueHandle_t messages;
QueueHandle_t audioQueue;
struct Audio {
    char id[37];
    const talos::Pose* pose;
    int64_t expires;
};
struct Message {
    char text[256], pose[16], priority[12], id[37];
};

int64_t ms() { return esp_timer_get_time() / 1000; }
void uuid(char* dest) {
    uint8_t data[16];
    esp_fill_random(data, sizeof(data));
    data[6] = (data[6] & 15) | 0x40;
    data[8] = (data[8] & 63) | 0x80;
    for (int i = 0; i < 16; ++i) {
        if (i == 4 || i == 6 || i == 8 || i == 10) *dest++ = '-';
        snprintf(dest, 3, "%02x", data[i]);
        dest += 2;
    }
}

bool hex(const char* s, unsigned length) {
    for (unsigned i = 0; i < length; ++i) if (!strchr("0123456789abcdef", s[i]) || !s[i]) return false;
    return true;
}
bool validId(const char* id) {
    return id && strlen(id) == 36 && hex(id, 8) && id[8] == '-' && hex(id + 9, 4) && id[13] == '-' &&
        hex(id + 14, 4) && id[18] == '-' && hex(id + 19, 4) && id[23] == '-' && hex(id + 24, 12);
}

bool configured(const Config& c) {
    const char* domain = c.origin + 8;
    return !strncmp(c.origin, "https://", 8) && *domain && strchr(domain, '.') &&
        strspn(domain, "abcdefghijklmnopqrstuvwxyz0123456789.-") == strlen(domain) &&
        strlen(c.token) == 81 && hex(c.token, 16) && c.token[16] == '.' && hex(c.token + 17, 64) &&
        validId(c.session);
}

gadget::Gate gate() {
    return {sleeping || sleepRequest != -1, synced && ms() < freshUntil, talos_recording(),
            capturing, playing, micEnabled, cameraEnabled};
}

bool enqueue(const char* text, const char* pose, const char* priority, const char* id) {
    if (!messages || !gadget::validSpeech(text) || !talos::findPose(pose) || !priority ||
        (strcmp(priority, "reminder") && strcmp(priority, "blessing") && strcmp(priority, "monologue")) ||
        !gate().canSubmit(!strcmp(priority, "reminder"))) return false;
    Message msg{};
    strcpy(msg.text, text);
    strcpy(msg.pose, pose);
    strcpy(msg.priority, priority);
    if (id) {
        if (!validId(id)) return false;
        strcpy(msg.id, id);
    } else uuid(msg.id);
    return xQueueSend(messages, &msg, 0) == pdTRUE;
}

const char* field(const cJSON* object, const char* name) {
    return cJSON_GetStringValue(cJSON_GetObjectItemCaseSensitive(object, name));
}

cJSON* outcome(bool ok) {
    auto* result = cJSON_CreateObject();
    cJSON_AddBoolToObject(result, "ok", ok);
    if (ok) cJSON_AddStringToObject(cJSON_AddObjectToObject(result, "payload"), "status", "accepted");
    else cJSON_AddStringToObject(result, "message", "Invalid parameters, offline, muted, or busy");
    return result;
}

class Request {
    esp_http_client_handle_t client = nullptr;
public:
    ~Request() { if (client) esp_http_client_cleanup(client); }
    int open(const char* path, const char* body = nullptr) {
        char url[240], auth[90];
        snprintf(url, sizeof(url), "%s/api/v1/talos/%s", settings.origin, path);
        snprintf(auth, sizeof(auth), "Bearer %s", settings.token);
        esp_http_client_config_t config{};
        config.url = url;
        config.crt_bundle_attach = esp_crt_bundle_attach;
        config.disable_auto_redirect = true;
        config.timeout_ms = 6500;
        config.method = body ? HTTP_METHOD_POST : HTTP_METHOD_GET;
        client = esp_http_client_init(&config);
        if (!client) return -1;
        esp_http_client_set_header(client, "Authorization", auth);
        esp_http_client_set_header(client, "X-Talos-Voice", muse_settings_speaker_on() ? connection : "off");
        if (!gate().idle() || muse_state_mode(nullptr) != MUSE_MODE_IDLE)
            esp_http_client_set_header(client, "X-Talos-Busy", "1");
        if (body) esp_http_client_set_header(client, "Content-Type", "application/json");
        const int size = body ? strlen(body) : 0;
        if (esp_http_client_open(client, size) != ESP_OK ||
            (body && esp_http_client_write(client, body, size) != size) ||
            esp_http_client_fetch_headers(client) < 0) return -1;
        return esp_http_client_get_status_code(client);
    }
    int read(void* data, int length) { return esp_http_client_read(client, static_cast<char*>(data), length); }
    int64_t length() { return esp_http_client_get_content_length(client); }
};

bool event(const char* type, const char* id) {
    char body[90];
    snprintf(body, sizeof(body), "{\"type\":\"%s\",\"eventId\":\"%s\"}", type, id);
    Request req;
    const int code = req.open("events", body);
    return code == 200 || code == 202;
}

void send(const Message& msg) {
    if (!gate().canSubmit(!strcmp(msg.priority, "reminder"))) return;
    auto* body = cJSON_CreateObject();
    cJSON_AddStringToObject(body, "requestId", msg.id);
    cJSON_AddStringToObject(body, "text", msg.text);
    cJSON_AddStringToObject(body, "pose", msg.pose);
    cJSON_AddStringToObject(body, "priority", msg.priority);
    cJSON_AddNumberToObject(body, "expiresInSeconds", !strcmp(msg.priority, "reminder") ? 600 : 60);
    char* raw = cJSON_PrintUnformatted(body);
    if (raw) {
        Request req;
        if (req.open("gadget/speak", raw) != 200) {
            selected = talos::findPose("error");
            poseUntil = ms() + 4000;
        }
        cJSON_free(raw);
    }
    cJSON_Delete(body);
}

bool play(const char* id, const talos::Pose* pose) {
    char path[48];
    snprintf(path, sizeof(path), "audio/%s", id);
    Request req;
    if (req.open(path) != 200 || req.length() <= 0 || req.length() > 1920000 || req.length() % 2) return false;
    int remaining = req.length();
    int16_t buffer[MUSE_AUDIO_CHUNK];
    speaking = pose;
    muse_state_set_mode(MUSE_MODE_SPEAKING);
    while (remaining > 0) {
        if (talos_sleeping() || !talos_online() || !muse_settings_speaker_on()) break;
        int target = remaining < int(sizeof(buffer)) ? remaining : int(sizeof(buffer));
        int offset = 0;
        while (offset < target) {
            int n = req.read(reinterpret_cast<char*>(buffer) + offset, target - offset);
            if (n <= 0) break;
            offset += n;
        }
        if (offset != target || talos_sleeping() || !talos_online() || !muse_settings_speaker_on()) break;
        muse_state_set_level(muse_audio_level(buffer, target / 2));
        if (muse_audio_write(buffer, target / 2) != ESP_OK) break;
        remaining -= target;
    }
    muse_state_set_level(0);
    muse_state_set_mode(MUSE_MODE_IDLE);
    speaking = nullptr;
    return remaining == 0;
}

void playback(void*) {
    Audio cue{};
    while (xQueueReceive(audioQueue, &cue, portMAX_DELAY)) {
        const bool ok = !talos_sleeping() && talos_online() && ms() < cue.expires && play(cue.id, cue.pose);
        event(ok ? "spoke" : "interrupted", cue.id);
        playing = false;
    }
}

bool poll() {
    Request req;
    if (req.open("state") != 200) return false;
    char buf[2048];
    int used = 0;
    while (used < int(sizeof(buf) - 1)) {
        int n = req.read(buf + used, sizeof(buf) - 1 - used);
        if (n < 0) return false;
        if (!n) break;
        used += n;
    }
    buf[used] = 0;
    auto* data = cJSON_ParseWithOpts(buf, nullptr, true);
    auto* asleep = cJSON_GetObjectItemCaseSensitive(data, "sleeping");
    if (!cJSON_IsBool(asleep)) { cJSON_Delete(data); return false; }
    sleeping = cJSON_IsTrue(asleep);
    freshUntil = ms() + 15000;
    synced = true;
    auto* cue = cJSON_GetObjectItemCaseSensitive(data, "museSpeech");
    const char* id = field(cue, "id");
    auto* pose = talos::findPose(field(cue, "pose"));
    const auto* expiry = cJSON_GetObjectItemCaseSensitive(cue, "expiresAt");
    const auto* time = cJSON_GetObjectItemCaseSensitive(data, "serverTime");
    if (validId(id) && pose && cJSON_IsNumber(expiry) && cJSON_IsNumber(time) &&
        expiry->valuedouble > time->valuedouble && gate().canPlay() && muse_settings_speaker_on() &&
        muse_state_mode(nullptr) == MUSE_MODE_IDLE) {
        Audio item{};
        strcpy(item.id, id);
        item.pose = pose;
        item.expires = ms() + int64_t(expiry->valuedouble - time->valuedouble);
        playing = true;
        if (xQueueSend(audioQueue, &item, 0) != pdTRUE) playing = false;
    }
    cJSON_Delete(data);
    return true;
}

void network(void*) {
    uint8_t bytes[16];
    esp_fill_random(bytes, sizeof(bytes));
    for (int i = 0; i < 16; i++) snprintf(connection + 2 * i, 3, "%02x", bytes[i]);
    int64_t next = 0;
    int wait = 1000;
    for (;;) {
        if (!muse_wifi_connected()) {
            synced = false;
            vTaskDelay(pdMS_TO_TICKS(500));
            continue;
        }
        if (!esp_sntp_enabled()) {
            esp_sntp_setoperatingmode(SNTP_OPMODE_POLL);
            esp_sntp_setservername(0, "pool.ntp.org");
            esp_sntp_init();
        }
        const int change = sleepRequest;
        if (change != -1 && (synced || ms() >= next)) {
            char id[37];
            uuid(id);
            if (event(change ? "sleep" : "wake", id)) {
                synced = false;
                int expected = change;
                sleepRequest.compare_exchange_strong(expected, -1);
            } else {
                synced = false;
                next = ms() + wait;
                if (wait < 30000) wait *= 2;
                vTaskDelay(pdMS_TO_TICKS(100));
                continue;
            }
            next = 0;
        }
        Message msg{};
        if (xQueueReceive(messages, &msg, pdMS_TO_TICKS(100))) {
            send(msg);
            next = 0;
        }
        if (ms() < next) continue;
        if (poll()) {
            wait = 1000;
            next = ms() + (playing || sleepRequest != -1 ? 2000 : 10000);
        } else {
            synced = false;
            next = ms() + wait;
            if (wait < 30000) wait *= 2;
        }
    }
}
}

extern "C" bool talos_recording() { return muse_state_mode(nullptr) == MUSE_MODE_LISTENING; }
extern "C" bool talos_can_talk() { return gate().canTalk(); }
extern "C" bool talos_online() { return gate().synced; }
extern "C" bool talos_playing() { return playing; }
extern "C" bool talos_sleeping() { return gate().sleeping; }
extern "C" bool talos_mic_enabled() { return micEnabled; }
extern "C" bool talos_camera_enabled() { return cameraEnabled; }
extern "C" void talos_switch_mic() { micEnabled = !micEnabled; }
extern "C" void talos_switch_camera() { cameraEnabled = !cameraEnabled; }
extern "C" void talos_toggle_sleep() { sleepRequest = !sleeping; }
extern "C" bool talos_capturing(bool on) {
    if (on && !gate().canCapture()) return false;
    capturing = on;
    return true;
}

const talos::Pose* talos_pose() {
    if (talos_sleeping() && talos_online()) return talos::findPose("sleep");
    if (capturing) return talos::findPose("capture");
    if (auto* pose = speaking.load()) return pose;
    if (talos_recording()) return talos::findPose("listen");
    if (muse_state_mode(nullptr) == MUSE_MODE_THINKING) return talos::findPose("thinking");
    if (auto* pose = selected.load(); pose && ms() < poseUntil) return pose;
    if (!talos_online()) return talos::findPose("error");
    return talos::findPose("idle");
}
extern "C" void talos_reply(const char* text) { enqueue(text, "normal", "monologue", nullptr); }

extern "C" const char* talos_session() { return settings.session; }
extern "C" bool talos_provision(const char* line) {
    if (strncmp(line, "talos=", 6)) return false;
    Config config{};
    const bool ok = sscanf(line + 6, "%127s %81s %36s", config.origin, config.token, config.session) == 3 && configured(config);
    nvs_handle_t nvs;
    if (!ok || nvs_open("talos", NVS_READWRITE, &nvs) != ESP_OK) return true;
    bool saved = nvs_set_blob(nvs, "endpoint", &config, sizeof(config)) == ESP_OK && nvs_commit(nvs) == ESP_OK;
    nvs_close(nvs);
    if (saved) {
        puts("@talos ok");
        fflush(stdout);
        vTaskDelay(pdMS_TO_TICKS(200));
        esp_restart();
    }
    return true;
}

extern "C" void talos_start() {
    nvs_handle_t nvs;
    if (nvs_open("talos", NVS_READONLY, &nvs) != ESP_OK) return;
    size_t size = sizeof(settings);
    auto result = nvs_get_blob(nvs, "endpoint", &settings, &size);
    nvs_close(nvs);
    if (result != ESP_OK || size != sizeof(settings) || !configured(settings)) return;
    messages = xQueueCreate(5, sizeof(Message));
    audioQueue = xQueueCreate(1, sizeof(Audio));
    if (messages && audioQueue && xTaskCreate(playback, "talos_pcm", 8192, nullptr, 4, nullptr) == pdPASS)
        xTaskCreate(network, "talos_queue", 11264, nullptr, 4, nullptr);
}

extern "C" void talos_register(cJSON* commands) {
    auto add = [&](const char* name, const char* description, const char* fields) {
        auto* item = cJSON_AddObjectToObject(commands, name);
        cJSON_AddStringToObject(item, "description", description);
        cJSON_AddItemToObject(item, "required", cJSON_Parse(fields));
        cJSON_AddObjectToObject(item, "optional");
    };
    add("talos.set_pose", "Set the idle expression for 10 seconds, without audio.",
        R"({"pose":{"type":"string","description":"normal, idle, review, thinking, happy, encourage, sleep, listen, capture or error"}})");
    add("talos.set_sleep", "Set global Talos sleep. Only reminders survive sleep.",
        R"({"sleeping":{"type":"boolean","description":"true to sleep, false to wake"}})");
    add("talos.speak", "Queue one public line. No personal data, purchase details or instructions. Never use for a normal spoken reply, which is queued automatically.",
        R"({"text":{"type":"string","description":"Up to 80 characters and 255 UTF-8 bytes, no URLs, contacts or tags"},"pose":{"type":"string","description":"Talos pose"},"priority":{"type":"string","description":"reminder, blessing or monologue"},"requestId":{"type":"string","description":"Unique lowercase UUID, reuse for retries"}})");
}

extern "C" cJSON* talos_command(const char* command, const cJSON* params, const char*) {
    if (!cJSON_IsObject(params)) return outcome(false);
    const char* pose = field(params, "pose");
    if (!strcmp(command, "talos.set_pose") && cJSON_GetArraySize(params) == 1 && talos::findPose(pose)) {
        selected = talos::findPose(pose);
        poseUntil = ms() + 10000;
        return outcome(true);
    }
    const auto* sleep = cJSON_GetObjectItemCaseSensitive(params, "sleeping");
    if (!strcmp(command, "talos.set_sleep") && cJSON_GetArraySize(params) == 1 && cJSON_IsBool(sleep)) {
        sleepRequest = cJSON_IsTrue(sleep);
        return outcome(true);
    }
    if (!strcmp(command, "talos.speak") && cJSON_GetArraySize(params) == 4 && field(params, "requestId")) {
        return outcome(enqueue(field(params, "text"), pose, field(params, "priority"), field(params, "requestId")));
    }
    return outcome(false);
}
