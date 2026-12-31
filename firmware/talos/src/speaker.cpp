#include "speaker.h"
#include "runtime.h"
#include "board.h"
#include "pcm.h"
#include <ArduinoJson.h>
#include <HTTPClient.h>
#include <Preferences.h>
#include <WiFiClientSecure.h>
#include <atomic>
#include <driver/i2s.h>

SemaphoreHandle_t spiMutex;
namespace {
constexpr i2s_port_t port = I2S_NUM_1;
struct Clip {
  char name[37], connection[33];
  uint32_t epoch, deadline;
  bool conversation;
  bool test;
};
QueueHandle_t queue;
std::atomic<uint32_t> generation{0};
std::atomic<bool> playing{false};
std::atomic<float> level{-1};

bool valid(const Clip& clip) {
  return (clip.test || talos::listening) && generation == clip.epoch;
}

// HTTPClient decodes transfer framing; only one block and the DMA buffers hold decoded samples.
class Sink final : public Stream {
  const Clip& clip;
  uint8_t mono[2 * talos::blockSamples];
  int16_t output[2 * talos::blockSamples];
  size_t buffered = 0, total = 0;
  bool started = false;
  bool send() {
    if (!valid(clip) || (!started && !clip.test && static_cast<int32_t>(millis() - clip.deadline) >= 0)) return false;
    if (!started) {
      i2s_start(port);
      digitalWrite(board::speakerEnable, LOW);
      started = true;
    }
    const size_t samples = buffered / 2;
    const auto rms = talos::stereo(mono, output, samples, talos::settings.volume);
    size_t sent = 0;
    if (i2s_write(port, output, samples * 4, &sent, pdMS_TO_TICKS(100)) != ESP_OK || sent != samples * 4) return false;
    level = rms;
    buffered = 0;
    return true;
  }
public:
  explicit Sink(const Clip& cue) : clip(cue) {}
  int available() override { return 0; }
  int read() override { return -1; }
  int peek() override { return -1; }
  void flush() override {}
  size_t write(uint8_t sample) override { return write(&sample, 1); }
  size_t write(const uint8_t* data, size_t length) override {
    if (!valid(clip) || length > talos::maxPcmBytes - total) return 0;
    total += length;
    size_t used = 0;
    while (used < length) {
      const size_t count = std::min(length - used, sizeof(mono) - buffered);
      memcpy(mono + buffered, data + used, count);
      buffered += count;
      used += count;
      if (buffered == sizeof(mono) && !send()) return 0;
    }
    return length;
  }
  bool finish() {
    if (buffered && !(buffered % 2)) send();
    if (started && valid(clip)) delay(70);
    return started && valid(clip) && !(buffered % 2);
  }
};

bool fromApi(const Clip& clip, Sink& sink) {
  if (!valid(clip) || talos::apiUrl.isEmpty()) return false;
  WiFiClientSecure tls;
  tls.setCACert(talos::ca.c_str());
  tls.setHandshakeTimeout(5);
  HTTPClient http;
  http.setConnectTimeout(4000);
  http.setTimeout(10000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  const String url = talos::apiUrl + "/api/v1/talos/" +
    (clip.conversation ? String("conversation/audio") : String("audio/") + clip.name);
  if (!http.begin(tls, url)) return false;
  const char* headers[] = {"Content-Type"};
  http.collectHeaders(headers, 1);
  http.addHeader("Authorization", String("Bearer ") + talos::apiToken);
  if (*clip.connection) http.addHeader("X-Talos-Voice", clip.connection);
  if (!clip.conversation) http.addHeader("X-Talos-Muse", "1");
  int response;
  if (clip.conversation) {
    auto& reply = *talos::reply;
    http.addHeader("Content-Type", "application/json");
    http.addHeader("X-Talos-Session", reply.session);
    http.addHeader("X-Talos-Turn", reply.turn);
    response = http.POST(String("{\"ticket\":\"") + reply.ticket + "\"}");
    memset(reply.ticket, 0, sizeof(reply.ticket));
  } else response = http.GET();
  bool complete = false;
  if (response == 200 && http.header("Content-Type") == "audio/pcm" && http.getSize() <= int(talos::maxPcmBytes)) {
    const int size = http.getSize();
    const int received = http.writeToStream(&sink);
    complete = received > 0 && (size < 0 || received == size);
  }
  http.end();
  return complete;
}

void worker(void*) {
  for (;;) {
    Clip clip{};
    if (!xQueueReceive(queue, &clip, portMAX_DELAY) || !valid(clip)) continue;
    if (xSemaphoreTake(talos::audioBus, pdMS_TO_TICKS(1000)) != pdTRUE) continue;
    if (!valid(clip)) { xSemaphoreGive(talos::audioBus); continue; }
    playing = true;
    Sink sink(clip);
    bool complete = false;
    if (clip.test) {
      uint8_t sample[512];
      for (int b = 0; b < 20 && valid(clip); ++b) {
        for (int i = 0; i < 256; ++i) {
          int16_t value = int16_t(3000 * sinf(6.2831853f * (b * 256 + i) * 440 / talos::sampleRate));
          sample[i * 2] = uint8_t(value);
          sample[i * 2 + 1] = uint8_t(value >> 8);
        }
        sink.write(sample, sizeof(sample));
      }
    } else complete = fromApi(clip, sink);
    const bool played = sink.finish();
    digitalWrite(board::speakerEnable, HIGH);
    i2s_stop(port);
    if (!clip.conversation && !clip.test && complete && played) talos::sendSpoke(clip.name, clip.connection);
    if (clip.conversation && valid(clip) && !played) talos::message = "VOICE ERROR";
    level = -1;
    playing = false;
    i2s_zero_dma_buffer(port);
    xSemaphoreGive(talos::audioBus);
  }
}

void enqueue(Clip& clip) {
  if (talos::remoteSleep || !queue || (!clip.test && !talos::listening) || talos::speakerPlaying()) return;
  clip.epoch = ++generation;
  xQueueOverwrite(queue, &clip);
}
}

bool voiceEnabled() { return queue && talos::listening; }
float speechAmplitude() { return level.load(); }
void stopSpeaker() {
  ++generation;
  level = -1;
  if (playing) digitalWrite(board::speakerEnable, HIGH);
}

void speakRemote(const talos::Instruction& instruction, const char* connection) {
  const uint64_t now = static_cast<uint64_t>(time(nullptr)) * 1000;
  if (instruction.expiresAt <= now || instruction.expiresAt - now > talos::announcementMs) return;
  Clip clip{};
  clip.deadline = millis() + (instruction.expiresAt - now);
  strlcpy(clip.name, instruction.id, sizeof(clip.name));
  strlcpy(clip.connection, connection, sizeof(clip.connection));
  enqueue(clip);
}

void startSpeaker() {
  pinMode(board::volumeKey, INPUT_PULLUP);
  if (board::speakerEnable >= 0) {
    pinMode(board::speakerEnable, OUTPUT);
    digitalWrite(board::speakerEnable, HIGH);
  }
  i2s_config_t config{};
  config.mode = static_cast<i2s_mode_t>(I2S_MODE_MASTER | I2S_MODE_TX);
  config.sample_rate = talos::sampleRate;
  config.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  config.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
  config.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  config.dma_buf_count = 4;
  config.dma_buf_len = talos::blockSamples;
  config.tx_desc_auto_clear = true;
  i2s_pin_config_t pins{};
  pins.mck_io_num = I2S_PIN_NO_CHANGE;
  pins.bck_io_num = board::speakerClock;
  pins.ws_io_num = board::speakerWord;
  pins.data_out_num = board::speakerData;
  pins.data_in_num = I2S_PIN_NO_CHANGE;
  if (!spiMutex || !talos::audioBus || i2s_driver_install(port, &config, 0, nullptr) != ESP_OK) return;
  if (i2s_set_pin(port, &pins) != ESP_OK) { i2s_driver_uninstall(port); return; }
  i2s_stop(port);
  queue = xQueueCreate(1, sizeof(Clip));
  if (!queue || xTaskCreatePinnedToCore(worker, "talos-audio", 16384, nullptr, 1, nullptr, 0) != pdPASS) {
    queue = nullptr;
    return;
  }
}

namespace talos {
bool speakerPlaying() { return playing || (queue && uxQueueMessagesWaiting(queue)); }
void tone() {
  Clip clip{};
  clip.test = true;
  enqueue(clip);
}
void speakReply() {
  Clip clip{};
  clip.conversation = true;
  clip.deadline = millis() + 20000;
  enqueue(clip);
}
}
