#include "runtime.h"
#include "board.h"
#include "speaker.h"
#include <Wire.h>
#include <esp_sleep.h>
#include <driver/rtc_io.h>

namespace talos {
namespace {
int reg(uint8_t address, uint8_t index) {
  Wire.beginTransmission(address);
  Wire.write(index);
  if (Wire.endTransmission(false) || Wire.requestFrom(address, size_t(1)) != 1) return -1;
  return Wire.read();
}
void sampleBattery() {
  int status = reg(board::pmuAddress, 0x0b);
  if (status < 0) { battery.update(-1, -1, -1, -1); return; }
  battery.update(status, reg(board::pmuAddress, 0x0e), reg(board::pmuAddress, 0x03), reg(board::pmuAddress, 0x06));
  if (diagnostic) Serial.printf("SY6970 status %02x, battery %d mV, min %d, target %d, charge %d\n",
    status, battery.mv, battery.minimum, battery.maximum, battery.charging);
}
}

void checkPower(uint32_t now) {
  static uint32_t next = 0;
  static bool pending = false;
  if (!due(now, next)) return;
  if (!pending) {
    // Start a single ADC conversion, preserving all charger and protection fields.
    const int adc = reg(board::pmuAddress, 2);
    if (adc >= 0 && !(adc & 0xc0)) {
      Wire.beginTransmission(board::pmuAddress);
      Wire.write(2);
      Wire.write(adc | 0x80);
      pending = Wire.endTransmission() == 0;
      if (pending) { next = now + 1200; return; }
    }
  }
  sampleBattery();
  pending = false;
  next = now + 10000;
}

void sleepDevice(bool deep) {
  cancelTurn();
  stopSpeaker();
  sleeping = true;
  const uint32_t start = millis();
  while ((!radioOff || waiting || speakerPlaying()) && millis() - start < 12000) delay(30);
  if (!radioOff || waiting || speakerPlaying() || !digitalRead(board::key)) {
    sleeping = false;
    message = "SLEEP BUSY";
    return;
  }
  digitalWrite(board::speakerEnable, HIGH);
  digitalWrite(board::cameraPower, HIGH);
  stopDisplay();
  rtc_gpio_pullup_en(GPIO_NUM_17);
  rtc_gpio_pulldown_dis(GPIO_NUM_17);
  if (esp_sleep_enable_ext0_wakeup(GPIO_NUM_17, 0) == ESP_OK) {
    if (deep) esp_deep_sleep_start();
    esp_light_sleep_start();
  }
  rtc_gpio_deinit(GPIO_NUM_17);
  pinMode(board::key, INPUT_PULLUP);
  resumeDisplay();
  sleeping = false;
  Serial.println("WAKE");
}
}
