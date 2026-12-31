#include <Arduino_GFX_Library.h>
#include <SD.h>
#include <Wire.h>
#include "assets.h"
#include "board.h"
#include "runtime.h"
#include "speaker.h"

namespace talos {
namespace {
Arduino_HWSPI bus(board::dc, board::lcdCs, board::sck, board::mosi, board::miso, &SPI, true);
Arduino_ST7789 lcd(&bus, board::lcdReset, board::rotation, true, 240, 240, 0, 0, 0, 0);
constexpr uint16_t bg = 0x0823, ink = 0xffff, lilac = 0xc4ff;
constexpr int pixels = 240 * 240;
constexpr int lightChannel = 4;
QueueHandle_t requests;
uint16_t* cache;
const Pose* loaded;
const Pose* requested;
bool ready, backlit = true;
uint32_t retryAt;
volatile bool touchIrq;
void IRAM_ATTR irq() { touchIrq = true; }

void loader(void*) {
  const Pose* pose;
  bool mounted = false;
  for (;;) {
    if (!xQueueReceive(requests, &pose, portMAX_DELAY)) continue;
    if (!cache) cache = static_cast<uint16_t*>(ps_malloc(9 * pixels * 2));
    if (!cache) continue;
    xSemaphoreTake(spiMutex, portMAX_DELAY);
    loaded = nullptr;
    if (!mounted) mounted = SD.begin(board::sdCs, SPI, board::sdHz);
    bool ok = mounted;
    xSemaphoreGive(spiMutex);
    for (int n = 0; ok && n < 9; n++) {
      xSemaphoreTake(spiMutex, portMAX_DELAY);
      File file = SD.open(pose->frames[n]);
      ok = file && file.size() == pixels * 2;
      xSemaphoreGive(spiMutex);
      uint8_t* dest = reinterpret_cast<uint8_t*>(cache + n * pixels);
      for (size_t offset = 0; ok && offset < pixels * 2; offset += 4096) {
        const auto chunk = std::min(size_t(4096), size_t(pixels * 2) - offset);
        xSemaphoreTake(spiMutex, portMAX_DELAY);
        ok = file.read(dest + offset, chunk) == chunk;
        xSemaphoreGive(spiMutex);
        delay(1);
      }
      xSemaphoreTake(spiMutex, portMAX_DELAY);
      file.close();
      xSemaphoreGive(spiMutex);
    }
    xSemaphoreTake(spiMutex, portMAX_DELAY);
    if (ok) loaded = pose;
    else if (mounted) { SD.end(); mounted = false; }
    xSemaphoreGive(spiMutex);
    if (diagnostic) Serial.printf("SD RGB565 %s\n", ok ? "OK" : "fallback");
  }
}

void text(int x, int y, const char* line, uint16_t color = ink) {
  lcd.setTextSize(1); lcd.setTextColor(color, bg); lcd.setCursor(x, y);
  lcd.print(line);
}

const uint8_t* glyph(unsigned code) {
  int start = 0, end = sizeof(fontData) / 34;
  while (start < end) {
    int mid = (start + end) / 2;
    const uint8_t* entry = fontData + mid * 34;
    unsigned id = entry[0] | (entry[1] << 8);
    if (id == code) return entry + 2;
    if (id < code) start = mid + 1;
    else end = mid;
  }
  return nullptr;
}

const char* japanese(const char* content, int y, int lines, bool draw = true) {
  const uint8_t* p = reinterpret_cast<const uint8_t*>(content);
  int x = 0;
  while (*p && lines > 0) {
    if (x >= 240) { x = 0; y += 17; if (--lines <= 0) break; }
    unsigned code = *p++;
    if (code >= 0x80) {
      int count = code < 0xe0 ? 1 : code < 0xf0 ? 2 : 3;
      code &= 0x7f >> (count + 1);
      while (count-- && (*p & 0xc0) == 0x80) code = (code << 6) | (*p++ & 63);
    }
    if (code == '\n') { x = 0; y += 17; --lines; continue; }
    if (draw) {
      if (auto* bits = glyph(code)) lcd.drawBitmap(x, y, bits, 16, 16, ink, bg);
      else lcd.drawRect(x + 2, y + 2, 12, 12, lilac);
    }
    x += 16;
  }
  return reinterpret_cast<const char*>(p);
}

void paint(const Frame& frame, bool refresh) {
  static const Pose* previous;
  static int prevIndex = -1, prevY = 0;
  const bool full = loaded == frame.pose;
  const int index = full ? frame.eyes * 3 + frame.mouth : -1;
  const int y = frame.y;
  if (!refresh && previous == frame.pose && prevIndex == index && prevY == y) return;
  const uint16_t* data = full ? cache + pixels * index :
    reinterpret_cast<const uint16_t*>(fallback) + pixels * (frame.pose - poses);
  if (y > 0) lcd.fillRect(0, 0, 240, y, bg);
  if (y < 0) lcd.fillRect(0, 240 + y, 240, -y, bg);
  lcd.draw16bitRGBBitmap(0, std::max(y, 0), data + std::max(-y, 0) * 240, 240, 240 - abs(y));
  previous = frame.pose; prevIndex = index; prevY = y;
}

void status() {
  static const char* labels[] = {"SETUP", "JOIN", "OFFLINE", "LIVE", "AUTH", "CLOCK", "AP", "REST"};
  char bar[42];
  const int pct = battery.estimate();
  char power[18];
  if (battery.usb) snprintf(power, sizeof(power), "%s %dmV", battery.charging == 1 || battery.charging == 2 ? "CHG" : "USB", battery.mv);
  else if (pct >= 0) snprintf(power, sizeof(power), "~%d%% %dmV", pct, battery.mv);
  else strlcpy(power, "BAT --", sizeof(power));
  snprintf(bar, sizeof(bar), "%s %d/%d %s %s", labels[int(link.load())], networkCount ? networkIndex+1 : 0,
    networkCount.load(), listening ? "ON" : "MUTE", power);
  lcd.fillRect(0, 0, 240, 14, bg);
  text(2, 3, bar, battery.low ? 0xf800 : lilac);
}

void settingsView(unsigned selected) {
  const char* items[] = {"Volume", "Mute", "Brightness", "Microphone", "Camera", "Wi-Fi setup",
    "Next network", "Offline", "Rest", "Dashboard", "Light sleep", "Deep sleep", "Diagnostics", "Pose demo"};
  char line[36];
  lcd.fillScreen(bg);
  text(5, 19, "KEY: NEXT  TAP: SELECT  HOLD: EXIT", lilac);
  for (unsigned i = 0; i < 14; i++) {
    const char* on = "";
    if (i == 1) on = settings.mute ? "ON" : "OFF";
    if (i == 3) on = settings.mic ? "ON" : "OFF";
    if (i == 4) on = settings.camera ? "ON" : "OFF";
    if (i == 7) on = settings.offline ? "ON" : "OFF";
    if (i == 8) on = settings.rest ? "ON" : "OFF";
    snprintf(line, sizeof(line), "%c %-16s %s", i == selected ? '>' : ' ', items[i], on);
    if (i == 0 || i == 2) snprintf(line + strlen(line), sizeof(line) - strlen(line), "%d%%", i == 0 ? settings.volume : settings.brightness);
    text(5, 34 + i * 14, line, i == selected ? lilac : ink);
  }
}
}

void setBacklight(int value) {
  ledcWrite(lightChannel, constrain(value, 0, 100) * 255 / 100);
  backlit = value > 0;
}

void startDisplay() {
  pinMode(board::sdCs, OUTPUT); digitalWrite(board::sdCs, HIGH);
  pinMode(board::lcdCs, OUTPUT); digitalWrite(board::lcdCs, HIGH);
  SPI.begin(board::sck, board::miso, board::mosi, board::sdCs);
  ready = lcd.begin(board::lcdHz);
  displayReady = ready;
  if (ready) lcd.fillScreen(bg);
  ledcSetup(lightChannel, 5000, 8);
  ledcAttachPin(board::backlight, lightChannel);
  setBacklight(settings.brightness);
  Wire.begin(board::sda, board::scl);
  Wire.setTimeOut(20);
  pinMode(board::touchIrq, INPUT_PULLUP);
  attachInterrupt(board::touchIrq, irq, FALLING);
  requests = xQueueCreate(1, sizeof(const Pose*));
  if (spiMutex && requests && xTaskCreatePinnedToCore(loader, "sd", 6144, nullptr, 1, nullptr, 0) != pdPASS) requests = nullptr;
  Serial.printf("LCD %s, font %u glyphs\n", ready ? "OK" : "FAILED", unsigned(sizeof(fontData) / 34));
}

void readTouch(int& x, int& y, int& gesture) {
  x = y = -1; gesture = 0;
  if (!touchIrq) return;
  touchIrq = false;
  Wire.beginTransmission(board::touchAddress);
  Wire.write(1);
  if (Wire.endTransmission(false) || Wire.requestFrom(uint8_t(board::touchAddress), size_t(6)) != 6) return;
  gesture = Wire.read();
  int fingers = Wire.read();
  const int xh = Wire.read(), xl = Wire.read(), yh = Wire.read(), yl = Wire.read();
  if (fingers != 1 && !gesture) return;
  x = ((xh & 15) << 8) | xl;
  y = ((yh & 15) << 8) | yl;
  if (x >= 240 || y >= 240 || (xh >> 6) == 1) x = y = -1;
  if (diagnostic) Serial.printf("TOUCH x=%d y=%d gesture=%02x\n", x, y, gesture);
}

void stopDisplay() { setBacklight(0); if (ready) lcd.displayOff(); }
void resumeDisplay() { if (ready) lcd.displayOn(); setBacklight(settings.brightness); }
void showTestPattern() {
  if (!ready) return;
  lcd.fillScreen(bg);
  for (int i = 0; i < 3; ++i) lcd.fillRect(80*i, 30, 80, 140, i == 0 ? 0xf800 : i == 1 ? 0x07e0 : 0x001f);
  text(4, 18, "TOP LEFT"); text(130, 211, "BOTTOM RIGHT");
  lcd.drawRect(0, 0, 240, 240, ink);
}

void draw(const Frame& frame, bool menu, unsigned selected, bool refresh) {
  if (!ready || !backlit || !spiMutex || xSemaphoreTake(spiMutex, 0) != pdTRUE) return;
  const Phase mode = phase;
  static Phase last = Phase::Error;
  static uint32_t lastStatus = 0;
  static Link oldLink = Link::Unconfigured;
  const bool changed = mode != last || refresh || oldLink != link;
  oldLink = link;
  last = mode;
  if (link == Link::Portal) {
    if (changed || millis() - lastStatus > 1000) {
      lcd.fillScreen(bg);
      text(5, 35, portalName);
      text(5, 64, portalCode);
      text(5, 96, "http://192.168.4.1/");
      text(5, 130, "KEY: CANCEL");
    }
  } else if (pattern) {
    if (changed) showTestPattern();
  } else if (details) {
    if (changed) {
      lcd.fillScreen(bg);
      text(3, 25, dashboard.stale ? "CACHED" : "LIVE", lilac);
      char row[39];
      if (dashboard.quests < 0) strlcpy(row, "No summary yet", sizeof(row));
      else if (dashboard.points < 0) snprintf(row, sizeof(row), "Points --   Trials %d", dashboard.quests);
      else snprintf(row, sizeof(row), "Points %d   Trials %d", dashboard.points, dashboard.quests);
      text(3, 45, row);
      japanese(dashboard.title, 70, 2);
      if (reply && !waiting) {
        japanese(reply->heard, 110, 2);
        japanese(reply->text, 153, 4);
      }
    }
  } else if (menu) {
    if (changed) settingsView(selected);
  } else if (mode == Phase::Idle && reply && !waiting && reply->change[0]) {
    if (changed) {
      lcd.fillScreen(bg);
      const char* textStart = reply->preview;
      for (unsigned i = 0; *textStart && i < page; ++i) textStart = japanese(textStart, 20, 10, false);
      if (!*textStart) { page = 0; textStart = reply->preview; }
      lastPage = !*japanese(textStart, 20, 10);
      text(4, 215, "CANCEL", lilac);
      text(83, 215, lastPage ? "FIRST" : "NEXT", lilac);
      if (lastPage) text(162, 215, "CONFIRM", lilac);
    }
  } else if (mode == Phase::Photo || (mode == Phase::Record && media.photo)) {
    if (changed && media.preview) {
      lcd.fillScreen(bg);
      lcd.draw16bitRGBBitmap(0, 30, media.preview, 240, 180);
    }
  } else {
    if (requests && loaded != frame.pose && (requested != frame.pose || due(millis(), retryAt))) {
      requested = frame.pose;
      retryAt = millis() + 5000;
      xQueueOverwrite(requests, &requested);
    }
    paint(frame, changed);
  }
  if (changed || millis() - lastStatus >= 500 || mode == Phase::Record) {
    lastStatus = millis();
    status();
  }
  if (!menu && !pattern && !details && link != Link::Portal) {
    if (mode == Phase::Record) {
      char line[28];
      snprintf(line, sizeof(line), "REC %02u/15s  KEY: SEND", unsigned((millis()-media.started)/1000));
      lcd.fillRect(0, 218, 240, 22, 0x9000);
      lcd.setTextColor(ink, 0x9000); lcd.setCursor(8, 225); lcd.print(line);
    } else if (mode == Phase::Photo) text(4, 222, "PHOTO   KEY: TALK   TAP: CANCEL");
    else if (mode == Phase::Capture) text(4, 222, "CAPTURE   KEY: CANCEL");
    else if (mode == Phase::Thinking) text(4, 222, "SENDING   KEY: CANCEL");
    else if (mode == Phase::Speaking && reply) {
      lcd.fillRect(0, 155, 240, 85, bg);
      japanese(reply->text, 157, 4);
      text(3, 230, "KEY: STOP");
    } else if (mode == Phase::Idle && museCaption()) {
      lcd.fillRect(0, 151, 240, 89, bg);
      japanese(museCaption(), 152, 5);
    } else if (mode == Phase::Error || *message.load()) text(4, 222, message.load());
    else if (mode == Phase::Idle && !demo && !diagnostic && link == Link::Offline && !settings.rest) {
      lcd.fillRect(0, 222, 240, 18, bg);
      japanese("なぬっ！？ 通信が途切れたぞ", 222, 1);
    }
  }
  xSemaphoreGive(spiMutex);
}
}
