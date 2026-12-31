#include <driver/i2s.h>
#include <esp_camera.h>
#include <img_converters.h>
#include "board.h"
#include "runtime.h"
#include "speaker.h"

namespace talos {
namespace {
bool cancelled(const Action& work) {
  return generation != work.generation;
}

bool photograph(const Action& work) {
  pinMode(board::cameraPower, OUTPUT);
  digitalWrite(board::cameraPower, LOW);
  camera_config_t cfg{};
  cfg.ledc_channel = LEDC_CHANNEL_0;
  cfg.ledc_timer = LEDC_TIMER_0;
  cfg.pin_d0 = board::cameraData[0]; cfg.pin_d1 = board::cameraData[1];
  cfg.pin_d2 = board::cameraData[2]; cfg.pin_d3 = board::cameraData[3];
  cfg.pin_d4 = board::cameraData[4]; cfg.pin_d5 = board::cameraData[5];
  cfg.pin_d6 = board::cameraData[6]; cfg.pin_d7 = board::cameraData[7];
  cfg.pin_xclk = board::cameraXclk;
  cfg.pin_pclk = board::cameraPclk;
  cfg.pin_vsync = board::cameraVsync;
  cfg.pin_href = board::cameraHref;
  cfg.pin_sccb_sda = board::cameraSda; cfg.pin_sccb_scl = board::cameraScl;
  cfg.pin_pwdn = board::cameraPower; cfg.pin_reset = -1;
  cfg.xclk_freq_hz = 20000000;
  cfg.pixel_format = PIXFORMAT_JPEG;
  cfg.frame_size = FRAMESIZE_QVGA;
  cfg.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
  cfg.fb_location = CAMERA_FB_IN_PSRAM;
  cfg.fb_count = 1;
  cfg.jpeg_quality = 12;
  esp_err_t result = esp_camera_init(&cfg);
  if (result != ESP_OK) {
    digitalWrite(board::cameraPower, HIGH);
    Serial.printf("CAM init error %x\n", unsigned(result));
    return false;
  }
  sensor_t* sensor = esp_camera_sensor_get();
  const int pid = sensor ? sensor->id.PID : 0;
  Serial.printf("CAM sensor %04x\n", pid);
  camera_fb_t* frame = nullptr;
  if (pid == OV2640_PID || pid == OV5640_PID) {
    // Drop the first exposure. The camera is stopped before decoding the preview.
    for (int i = 0; i < 2 && !cancelled(work); i++) {
      if (frame) esp_camera_fb_return(frame);
      frame = esp_camera_fb_get();
      if (!frame) break;
    }
  }
  media.photo = 0;
  if (frame && !cancelled(work) && frame->width == 320 && frame->height == 240 &&
      frame->format == PIXFORMAT_JPEG && validJpeg(frame->buf, frame->len)) {
    media.photo = frame->len;
    memcpy(media.data + 4 + maxWav, frame->buf, frame->len);
  }
  if (frame) esp_camera_fb_return(frame);
  esp_camera_deinit();
  digitalWrite(board::cameraPower, HIGH);
  if (!media.photo || cancelled(work)) return false;
  uint8_t* rgb = static_cast<uint8_t*>(ps_malloc(320 * 240 * 3));
  if (!rgb) return false;
  bool decoded = fmt2rgb888(media.data + 4 + maxWav, media.photo, PIXFORMAT_JPEG, rgb);
  if (decoded) {
    // Fit the entire 4:3 frame in a 240x180 viewport, with 30px bars above and below.
    for (int y = 0; y < 180; y++) for (int x = 0; x < 240; x++) {
      auto* p = rgb + (y * 4 / 3 * 320 + x * 4 / 3) * 3;
      media.preview[y * 240 + x] = (p[0] >> 3) << 11 | (p[1] >> 2) << 5 | p[2] >> 3;
    }
  }
  free(rgb);
  return decoded;
}

bool record(const Action& work) {
  if (!audioBus || xSemaphoreTake(audioBus, pdMS_TO_TICKS(1200)) != pdTRUE) return false;
  i2s_config_t cfg{};
  cfg.mode = static_cast<i2s_mode_t>(I2S_MODE_MASTER | I2S_MODE_RX | I2S_MODE_PDM);
  cfg.sample_rate = sampleRate;
  cfg.bits_per_sample = I2S_BITS_PER_SAMPLE_16BIT;
  cfg.channel_format = I2S_CHANNEL_FMT_RIGHT_LEFT;
  cfg.communication_format = I2S_COMM_FORMAT_STAND_I2S;
  cfg.dma_buf_count = 4; cfg.dma_buf_len = 256;
  i2s_pin_config_t pins{};
  pins.mck_io_num = pins.bck_io_num = pins.data_out_num = I2S_PIN_NO_CHANGE;
  pins.ws_io_num = board::micClock;
  pins.data_in_num = board::micData;
  const bool installed = i2s_driver_install(I2S_NUM_0, &cfg, 0, nullptr) == ESP_OK;
  bool ok = installed && i2s_set_pin(I2S_NUM_0, &pins) == ESP_OK;
  size_t total = 0;
  uint64_t power[2] = {};
  int16_t block[512];
  auto* out = reinterpret_cast<int16_t*>(media.data + 4 + wavHeader);
  if (ok && !cancelled(work)) digitalWrite(board::speakerEnable, LOW);
  const auto start = millis();
  while (ok && !cancelled(work) && !finishRecording && total < maxSamples && millis() - start < maxSeconds * 1000) {
    size_t bytes = 0;
    if (i2s_read(I2S_NUM_0, block, sizeof(block), &bytes, pdMS_TO_TICKS(100)) != ESP_OK) { ok = false; break; }
    for (size_t i = 0; i + 1 < bytes / 2 && total < maxSamples; i += 2) {
      // Both channels are sampled for wiring diagnostics. Use the active channel without summing.
      for (int c = 0; c < 2; ++c) power[c] += int32_t(block[i+c]) * block[i+c];
      out[total++] = block[i + (power[1] > power[0])];
    }
    delay(1);
  }
  digitalWrite(board::speakerEnable, HIGH);
  if (installed) i2s_driver_uninstall(I2S_NUM_0);
  xSemaphoreGive(audioBus);
  if (!ok || cancelled(work) || total < sampleRate / 4) return false;
  const float rms = sqrtf(float(std::max(power[0], power[1])) / total) / 32768.f;
  if (media.diagnostic) Serial.printf("MIC %u samples, RMS %.4f, channel %d\n", unsigned(total), rms, power[1] > power[0]);
  if (rms < 0.002f) return false;
  if (!media.diagnostic) media.length = makeTurn(media.data, maxTurn, total, media.photo);
  return media.diagnostic || media.length;
}

void captureTask(void*) {
  Action work{};
  for (;;) {
    if (!xQueueReceive(jobs, &work, portMAX_DELAY)) continue;
    if (cancelled(work)) { waiting = false; continue; }
    if (!media.data) media.data = static_cast<uint8_t*>(ps_malloc(maxTurn));
    if (work.job == Job::Capture && !media.preview) media.preview = static_cast<uint16_t*>(ps_malloc(240 * 180 * 2));
    if (!media.data || (work.job == Job::Capture && !media.preview)) {
      fail("PSRAM LOW"); waiting = false; continue;
    }
    logMemory("capture");
    const bool photo = work.job == Job::Capture;
    const bool ok = photo ? photograph(work) : record(work);
    if (cancelled(work)) {
      if (media.preview) memset(media.preview, 0, 240 * 180 * 2);
      if (media.data) memset(media.data, 0, maxTurn);
      media.photo = media.length = 0;
    } else if (!ok) {
      if (media.preview) memset(media.preview, 0, 240 * 180 * 2);
      if (media.data) memset(media.data, 0, maxTurn);
      media.photo = media.length = 0;
      fail(photo ? "CAMERA ERROR" : "MIC / SILENCE");
    } else if (photo) {
      phase = Phase::Photo;
    } else if (media.diagnostic) {
      memset(media.data, 0, maxTurn);
      media.photo = media.length = 0;
      phase = Phase::Idle;
      message = "MIC OK";
    } else {
      phase = Phase::Thinking;
      work.job = Job::Upload;
      if (commands && xQueueSend(commands, &work, 0)) continue;
      fail("NETWORK BUSY");
    }
    waiting = false;
  }
}
}

void startCapture() {
  pinMode(board::cameraPower, OUTPUT);
  digitalWrite(board::cameraPower, HIGH);
  jobs = xQueueCreate(1, sizeof(Action));
  if (!jobs || xTaskCreatePinnedToCore(captureTask, "capture", 12288, nullptr, 2, nullptr, 0) != pdPASS) jobs = nullptr;
}
}
