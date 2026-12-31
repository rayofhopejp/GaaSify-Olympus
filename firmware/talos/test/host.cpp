#include "motion.h"
#include "device.h"
#include <vector>
#include "polling.h"
#include "pcm.h"
#include <cassert>
#include <initializer_list>

using namespace talos;
float zero() { return 0; }
void deviceTests() {
  Button key;
  assert(key.update(true, 0, false) == Key::None);
  assert(key.update(false, 10, false) == Key::None);
  assert(key.update(true, 50, false) == Key::None);
  assert(key.update(true, 80, false) == Key::None);
  assert(key.update(false, 160, false) == Key::None);
  assert(key.update(false, 190, false) == Key::None);
  assert(key.update(true, 240, false) == Key::None);
  assert(key.update(true, 270, false) == Key::None);
  assert(key.update(false, 330, false) == Key::None);
  assert(key.update(false, 360, false) == Key::Double);
  assert(key.update(false, 800, false) == Key::None);
  key.update(true, 900, false); key.update(true, 940, false);
  assert(key.update(true, 1841, false) == Key::Long);
  key.update(false, 1900, false); key.update(false, 1940, false);
  assert(key.update(false, 2300, false) == Key::None);
  key.update(true, 2400, true);
  assert(key.update(true, 2430, true) == Key::Stop);
  key.update(false, 2500, false); key.update(false, 2530, false);
  assert(key.update(false, 3000, false) == Key::None);
  key.update(true, 3100, false); key.update(true, 3130, false);
  key.update(false, 3200, false); key.update(false, 3230, false);
  assert(key.update(false, 3580, false) == Key::Short);

  Button playing;
  playing.update(true, 0, true, true);
  assert(playing.update(true, 30, true, true) == Key::Stop);
  assert(playing.update(true, 950, false) == Key::Long);
  assert(playing.update(true, 2200, false) == Key::None);
  playing.update(false, 2300, false); playing.update(false, 2330, false);
  assert(playing.update(false, 2800, false) == Key::None);
  Button menu;
  menu.update(true, 0, false); menu.update(true, 30, false);
  menu.update(false, 100, false); menu.update(false, 130, false);
  menu.update(true, 190, false); menu.update(true, 220, false);
  assert(menu.update(true, 1120, false) == Key::Menu);

  NetworkList wifi;
  wifi.count = 2;
  wifi.choose(0, 10);
  wifi.failure(10000, 0);
  assert(wifi.index == 1 && wifi.retryAt == 10500);
  wifi.success();
  assert(wifi.index == 1);
  wifi.choose(0, 100);
  for (int i = 0; i < 100; ++i) wifi.failure(1000, 42);
  assert(wifi.retryAt <= 61000 && wifi.retryAt >= 31000);
  assert(due(10, 0xfffffff0u) && !due(0xfffffff0u, 10));
  assert(validWifi("Home", "12345678") && !validWifi("", "12345678") && !validWifi("Wifi", "short"));
  assert(!validWifi("A\nB", "12345678"));
  assert(authRejected(401) && authRejected(403) && isLimited(429) && !isLimited(503));
  assert(uuid("12345678-1234-4abc-8abc-123456789abc") && !uuid("bad"));

  Battery power;
  power.update(4 | 16, 80, 6, 92);
  assert(power.usb && power.charging == 2 && power.estimate() == -1);
  power.update(0, 80, 6, 92);
  assert(power.mv == 3904 && power.minimum == 3300 && power.maximum == 4208);
  assert(power.estimate() > 0 && power.estimate() < 100);
  for (int i = 0; i < 3; i++) power.update(0, 40, 6, 92);
  assert(power.low == 3);
  power.update(-1, -1, -1, -1);
  assert(power.low == 0 && power.estimate() == -1);

  std::vector<uint8_t> packet(maxTurn + 1, 0);
  const uint8_t jpeg[] = {255, 216, 1, 2, 255, 217};
  assert(validJpeg(jpeg, sizeof(jpeg)) && !validJpeg(jpeg, 3));
  assert(!makeTurn(nullptr, 0, maxSamples, 0));
  assert(!makeTurn(packet.data(), 42, maxSamples, 0));
  assert(!makeTurn(packet.data(), maxTurn, 1, 0));
  assert(!makeTurn(packet.data(), maxTurn, maxSamples + 1, 0));
  assert(!makeTurn(packet.data(), maxTurn, maxSamples, maxPhotoBytes + 1));
  memcpy(packet.data() + 4 + maxWav, jpeg, sizeof(jpeg));
  const auto size = makeTurn(packet.data(), maxTurn, 16000, sizeof(jpeg));
  assert(size == 4 + 32044 + sizeof(jpeg));
  assert(!memcmp(packet.data() + 4, "RIFF", 4) && !memcmp(packet.data() + 12, "WAVEfmt ", 8));
  assert(!memcmp(packet.data() + 4 + 32044, jpeg, sizeof(jpeg)));
  assert(makeTurn(packet.data(), maxTurn, maxSamples, maxPhotoBytes) == maxTurn);
  assert(packet[maxTurn] == 0);
  assert(!strcmp(poseFor(Phase::Capture), "capture") && !strcmp(poseFor(Phase::Record), "listen"));
  assert(!strcmp(poseFor(Phase::Thinking), "thinking") && !strcmp(poseFor(Phase::Error), "error"));
}

int main() {
  deviceTests();
  Motion motion(zero);
  for (const auto& pose : poses) {
    motion.set(&pose);
    for (int i = 0; i < 450; ++i) {
      Frame f = motion.advance(10);
      assert(f.pose == &pose && f.path() && f.mouth == pose.mouth);
      if (pose.eyes != 0) assert(f.eyes != 0);
      if (pose.eyes == 2) assert(f.eyes == 2);
      assert(f.y >= -3 && f.y <= 3);
    }
  }
  motion.set(findPose("normal"));
  assert(motion.advance(2250, .3f).eyes == 2);
  assert(motion.advance(0, .3f).mouth == 2);
  assert(motion.advance(150).eyes == 1);
  assert(motion.advance(90).eyes == 1);
  assert(motion.advance(50).eyes == 2);
  assert(motion.advance(200).mouth == 0);

  Playback playback;
  State state;
  state.revision = 1;
  state.pose = findPose("normal");
  state.reaction.pose = findPose("happy");
  strcpy(state.reaction.id, "touch");
  state.reaction.expiresAt = 2000;
  assert(playback.apply(motion, state, 1000));
  assert(motion.advance(500).pose == state.reaction.pose);
  assert(!playback.apply(motion, state, 1500));
  assert(motion.advance(500).pose == state.pose);
  state.revision++;
  assert(playback.apply(motion, state, 1800));
  assert(motion.advance(0).pose == state.pose);
  playback.offline(motion);
  assert(motion.advance(50).pose == findPose("idle"));
  assert(playback.apply(motion, state, 1900));
  assert(motion.advance(0).pose == state.pose);
  state.revision++;
  strcpy(state.reaction.id, "expired");
  assert(playback.apply(motion, state, 2000));
  assert(motion.advance(0).pose == state.pose);
  const uint8_t mono[] = {0, 128, 255, 127, 0, 0};
  int16_t out[6] = {};
  const float rms = stereo(mono, out, 3, 25);
  assert(out[0] == -8192 && out[1] == out[0] && out[2] == 8191 && out[3] == out[2]);
  assert(out[4] == 0 && out[5] == 0 && rms > 0.8f);
  assert(stereo(mono, out, 3, 0) == rms && out[0] == 0);
  Instruction notification;
  notification.pose = findPose("happy");
  notification.expiresAt = 3000;
  strcpy(notification.id, "message");
  assert(playback.announce(motion, notification, 2100));
  assert(!playback.announce(motion, notification, 2200));
  strcpy(notification.id, "late");
  assert(!playback.announce(motion, notification, 3000));
  Polling polling;
  assert(polling.success(0, false) == quietMs);
  assert(polling.success(0, true) == listeningMs);
  polling.activate(0xfffffff0u);
  assert(polling.success(10, false) == interactiveMs);
  assert(polling.success(interactiveWindowMs, false) == quietMs);
  for (auto ms : {1000u, 2000u, 4000u, 8000u, 16000u, 32000u, 60000u, 60000u}) {
    assert(polling.failure(false, 0) == ms / 2);
  }
  assert(polling.failure(false, maxRetryMs / 2) == maxRetryMs);
  assert(polling.failure(true, 0) == maxRetryMs);
  polling.success(0, true);
  assert(polling.failure(false, 0) == initialRetryMs / 2);
}
