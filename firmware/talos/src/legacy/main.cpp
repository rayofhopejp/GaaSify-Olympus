#include <Arduino.h>
#include <Arduino_GFX_Library.h>
#include <SD.h>
#include <Wire.h>
#include "persona.h"
#include "board.h"
#include "motion.h"
#include "network.h"
#include "speaker.h"
#include "talos_features.h"

namespace {
Arduino_HWSPI bus(board::dc, board::lcdCs, board::sck, board::mosi, board::miso, &SPI, true);
Arduino_ST7789 screen(&bus, board::lcdReset, board::rotation, true, board::size, board::size, 0, 0, 0, 0);
constexpr int pixels = board::size * board::size;
constexpr uint16_t background = 0x0823; // #09071D, RGB565
uint16_t* cache = nullptr;
const talos::Pose* loaded = nullptr;
int lastIndex = -1, lastY = 0;
bool mounted = false;
uint32_t retryAt = 0;
volatile bool touched = false;
void IRAM_ATTR interruptTouch() { touched = true; }
float rng() { return (esp_random() >> 8) / 16777216.f; }

bool load(const talos::Pose* pose) {
  if (loaded == pose) return true;
  if (static_cast<int32_t>(millis() - retryAt) < 0) return false;
  if (!cache) cache = static_cast<uint16_t*>(ps_malloc(9 * pixels * sizeof(uint16_t)));
  if (!mounted) mounted = SD.begin(board::sdCs, SPI, board::sdHz);
  if (!mounted || !cache) {
    retryAt = millis() + 5000;
    return false;
  }
  loaded = nullptr;
  for (int i = 0; i < 9; ++i) {
    File file = SD.open(pose->frames[i]);
    const size_t bytes = pixels * sizeof(uint16_t);
    if (!file || file.size() != bytes || file.read(reinterpret_cast<uint8_t*>(cache + i * pixels), bytes) != bytes) {
      file.close();
      SD.end();
      mounted = false;
      retryAt = millis() + 5000;
      Serial.println("SD: check RGB565 assets");
      return false;
    }
  }
  loaded = pose;
  lastIndex = -1;
  return true;
}

void paint(const talos::Frame& frame) {
  if (!load(frame.pose)) return;
  const int index = frame.eyes * 3 + frame.mouth;
  if (index == lastIndex && frame.y == lastY) return;
  const int y = frame.y;
  if (y > 0) screen.fillRect(0, 0, board::size, y, background);
  if (y < 0) screen.fillRect(0, board::size + y, board::size, -y, background);
  const int skip = y < 0 ? -y : 0;
  screen.draw16bitRGBBitmap(0, y > 0 ? y : 0, cache + index * pixels + skip * board::size,
    board::size, board::size - abs(y));
  lastIndex = index;
  lastY = y;
}

bool tap() {
  if (!touched) return false;
  touched = false;
  Wire.beginTransmission(board::touchAddress);
  Wire.write(0x02);
  if (Wire.endTransmission(false) || Wire.requestFrom(board::touchAddress, 1) != 1) return false;
  return Wire.read() > 0;
}
}

void setup() {
  Serial.begin(115200);
  Serial.printf("Persona %s · %s\n", talos::personaVersion, talos::builtAt);
  pinMode(board::sdCs, OUTPUT);
  digitalWrite(board::sdCs, HIGH);
  pinMode(board::lcdCs, OUTPUT);
  digitalWrite(board::lcdCs, HIGH);
  SPI.begin(board::sck, board::miso, board::mosi, board::sdCs);
  screen.begin(board::lcdHz);
  screen.fillScreen(background);
  pinMode(board::backlight, OUTPUT);
  digitalWrite(board::backlight, HIGH);
  Wire.begin(board::sda, board::scl);
  Wire.setTimeOut(20);
  if (board::touchReset >= 0) {
    pinMode(board::touchReset, OUTPUT);
    digitalWrite(board::touchReset, LOW);
    delay(10);
    digitalWrite(board::touchReset, HIGH);
  }
  pinMode(board::touchIrq, INPUT_PULLUP);
  attachInterrupt(board::touchIrq, interruptTouch, FALLING);
  Serial.println("Talos: display ready");
  spiMutex = xSemaphoreCreateMutex();
  if (spiMutex) {
    mounted = SD.begin(board::sdCs, SPI, board::sdHz);
    if (TALOS_SPEECH) startSpeaker();
  }
  if (TALOS_NETWORK) startNetwork();
}

void loop() {
  static talos::Motion motion(rng);
  static talos::Playback playback;
  static uint32_t previous = millis(), lastTap = 0;
  const uint32_t now = millis();
  if (now - previous < 50) { delay(5); return; }
  const uint32_t elapsed = now - previous;
  previous = now;
  speakerControls();
  if (spiMutex) xSemaphoreTake(spiMutex, portMAX_DELAY);
  paint(motion.advance(elapsed, speechAmplitude()));
  if (spiMutex) xSemaphoreGive(spiMutex);
  receiveState(motion, playback);
  if (TALOS_TOUCH && motion.pose() != talos::findPose("sleep") && tap() && now - lastTap >= 350) {
    lastTap = now;
    if (!speakerPlaying()) motion.react(talos::findPose("happy"), 1800);
    sendTouch();
  }
}
