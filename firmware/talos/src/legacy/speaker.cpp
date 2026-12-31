#include "network.h"
#include "speaker.h"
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
  bool remote;
};
QueueHandle_t queue;
std::atomic<uint32_t> generation{0};
std::atomic<int> volume{25};
std::atomic<bool> muted{true}, playing{false};
std::atomic<float> level{-1};
Preferences preferences;

bool valid(const Clip& clip) {
  return !muted && generation == clip.epoch;
}

// HTTPClient decodes transfer framing; only one block and the DMA buffers hold decoded samples.
class Sink final : public Stream {
  const Clip& clip;
  uint8_t mono[2 * talos::blockSamples];
  int16_t output[2 * talos::blockSamples];
  size_t buffered = 0, total = 0;
  bool started = false;
  bool send() {
    if (!valid(clip) || (!started && clip.remote && static_cast<int32_t>(millis() - clip.deadline) >= 0)) return false;
    started = true;
    const size_t samples = buffered / 2;
    const auto rms = talos::stereo(mono, output, samples, volume);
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
  void finish() {
    if (buffered && !(buffered % 2)) send();
    if (started && valid(clip)) delay(50); // Drain the short DMA queue.
  }
};

bool fromApi(const Clip& clip, Sink& sink) {
  Preferences storage;
  if (!storage.begin("talos", true)) return false;
  DynamicJsonDocument config(4096);
  const auto error = deserializeJson(config, storage.getString("config"));
  storage.end();
  if (error || !valid(clip)) return false;
  WiFiClientSecure tls;
  tls.setCACert(config["ca"].as<const char*>());
  tls.setHandshakeTimeout(5);
  HTTPClient http;
  http.setConnectTimeout(4000);
  http.setTimeout(10000);
  http.setFollowRedirects(HTTPC_DISABLE_FOLLOW_REDIRECTS);
  const String url = config["url"].as<String>() + "/api/v1/talos/audio/" + clip.name;
  if (!http.begin(tls, url)) return false;
  const char* headers[] = {"Content-Type"};
  http.collectHeaders(headers, 1);
  http.addHeader("Authorization", String("Bearer ") + config["token"].as<String>());
  if (*clip.connection) http.addHeader("X-Talos-Voice", clip.connection);
  bool complete = false;
  if (http.GET() == 200 && http.header("Content-Type") == "audio/pcm" && http.getSize() <= int(talos::maxPcmBytes)) {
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
    playing = true;
    Sink sink(clip);
    const bool complete = fromApi(clip, sink);
    sink.finish();
    if (complete && valid(clip)) sendSpoke(clip.name, clip.connection);
    level = -1;
    playing = false;
    i2s_zero_dma_buffer(port);
  }
}

void enqueue(Clip& clip) {
  if (!queue || muted || speakerPlaying()) return;
  clip.epoch = ++generation;
  xQueueOverwrite(queue, &clip);
}
}

bool speakerPlaying() { return playing || (queue && uxQueueMessagesWaiting(queue)); }
bool voiceEnabled() { return queue && !muted; }
float speechAmplitude() { return muted ? -1.f : level.load(); }
void stopSpeaker() {
  ++generation;
  level = -1;
  playing = false;
}

void speakRemote(const talos::Instruction& instruction, const char* connection) {
  const uint64_t now = static_cast<uint64_t>(time(nullptr)) * 1000;
  if (instruction.expiresAt <= now || instruction.expiresAt - now > talos::announcementMs) return;
  Clip clip{};
  clip.remote = true;
  clip.deadline = millis() + (instruction.expiresAt - now);
  strlcpy(clip.name, instruction.id, sizeof(clip.name));
  strlcpy(clip.connection, connection, sizeof(clip.connection));
  enqueue(clip);
}

void startSpeaker() {
  pinMode(board::volumeKey, INPUT_PULLUP);
  if (board::speakerEnable >= 0) {
    pinMode(board::speakerEnable, OUTPUT);
    digitalWrite(board::speakerEnable, LOW);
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
  if (!spiMutex || i2s_driver_install(port, &config, 0, nullptr) != ESP_OK || i2s_set_pin(port, &pins) != ESP_OK) return;
  queue = xQueueCreate(1, sizeof(Clip));
  if (!queue || xTaskCreatePinnedToCore(worker, "talos-audio", 16384, nullptr, 1, nullptr, 0) != pdPASS) {
    queue = nullptr;
    return;
  }
  preferences.begin("speaker", false);
  volume = constrain(int(preferences.getUChar("volume", 25)), 1, 100);
  muted = preferences.getBool("mute", true);
}

void speakerControls() {
  if (!queue) return;
  static uint32_t pressed = 0;
  if (!digitalRead(board::volumeKey)) {
    if (!pressed) pressed = millis();
    return;
  }
  if (!pressed) return;
  const auto elapsed = millis() - pressed;
  pressed = 0;
  if (elapsed >= 900) {
    muted = !muted;
    stopSpeaker();
    preferences.putBool("mute", muted);
  } else if (elapsed >= 50 && playing) {
    stopSpeaker();
  } else if (elapsed >= 50) {
    volume = volume >= 100 ? 25 : volume + 25;
    preferences.putUChar("volume", volume);
  }
}
