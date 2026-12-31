#pragma once
#include <cstdint>
#include <cstring>
#include <cstddef>
#include "poses.h"

namespace talos {
constexpr size_t wavHeader = 44;
constexpr size_t maxSamples = sampleRate * maxSeconds;
constexpr size_t maxWav = wavHeader + 2 * maxSamples;
constexpr size_t maxTurn = 4 + maxWav + maxPhotoBytes;

inline void put32(uint8_t* dst, uint32_t n) {
  for (int i = 0; i < 4; i++) dst[i] = uint8_t(n >> (8 * i));
}

// The buffer contains a WAV at offset 4 and, optionally, a JPEG at 4 + maxWav.
inline size_t makeTurn(uint8_t* buf, size_t capacity, size_t samples, size_t photo) {
  if (!buf || samples < sampleRate / 4 || samples > maxSamples || photo > maxPhotoBytes ||
      capacity < 4 + (photo ? maxWav + photo : wavHeader + samples * 2)) return 0;
  const uint32_t bytes = samples * 2;
  uint8_t* wav = buf + 4;
  memcpy(wav, "RIFF....WAVEfmt ", 16);
  put32(wav + 4, 36 + bytes);
  put32(wav + 16, 16);
  put32(wav + 20, 0x00010001);
  put32(wav + 24, sampleRate);
  put32(wav + 28, sampleRate * 2);
  put32(wav + 32, 0x00100002);
  memcpy(wav + 36, "data", 4);
  put32(wav + 40, bytes);
  if (!photo) return wavHeader + bytes;
  put32(buf, wavHeader + bytes);
  memmove(wav + wavHeader + bytes, wav + maxWav, photo);
  return 4 + wavHeader + bytes + photo;
}

inline bool validJpeg(const uint8_t* data, size_t bytes) {
  return data && bytes >= 4 && bytes <= maxPhotoBytes && data[0] == 255 && data[1] == 216 &&
    data[bytes - 2] == 255 && data[bytes - 1] == 217;
}

inline bool uuid(const char* value) {
  if (!value || strlen(value) != 36 || value[14] != '4' || !strchr("89ab", value[19])) return false;
  for (int i = 0; i < 36; ++i) {
    if (i == 8 || i == 13 || i == 18 || i == 23) {
      if (value[i] != '-') return false;
    } else if (!strchr("0123456789abcdef", value[i])) return false;
  }
  return true;
}

inline bool due(uint32_t now, uint32_t then) { return int32_t(now - then) >= 0; }
enum class Key { None, Short, Double, Long, Stop, Menu };
class Button {
  bool raw = false, down = false, fired = false, waiting = false, holdAfterStop = false;
  uint32_t edge = 0, pressed = 0, released = 0;
public:
  Key update(bool input, uint32_t now, bool urgent, bool canRest = false) {
    if (raw != input) { raw = input; edge = now; }
    if (raw != down && now - edge >= 25) {
      down = raw;
      if (down) {
        pressed = now;
        fired = urgent;
        holdAfterStop = urgent && canRest;
        if (urgent) { waiting = false; return Key::Stop; }
      } else if (!fired) {
        if (waiting && pressed - released < 350) { waiting = false; return Key::Double; }
        waiting = true;
        released = now;
      }
    }
    if (down && (!fired || holdAfterStop) && now - pressed >= 900) {
      bool open = waiting && pressed - released < 350;
      waiting = false; fired = true; holdAfterStop = false;
      return open ? Key::Menu : Key::Long;
    }
    if (waiting && !down && now - released >= 350) { waiting = false; return Key::Short; }
    return Key::None;
  }
};

enum class Phase { Idle, Capture, Photo, Record, Thinking, Speaking, Error };
inline const char* poseFor(Phase phase) {
  switch (phase) {
    case Phase::Capture: case Phase::Photo: return "capture";
    case Phase::Record: return "listen";
    case Phase::Thinking: return "thinking";
    case Phase::Error: return "error";
    default: return "idle";
  }
}

inline bool validWifi(const char* ssid, const char* pass) {
  const size_t n = strlen(ssid), k = strlen(pass);
  return n && n <= 32 && k >= 8 && k <= 63 && !strpbrk(ssid, "\r\n") && !strpbrk(pass, "\r\n");
}

inline bool isLimited(int status) { return status == 429 || status == 401 || status == 403; }
inline bool authRejected(int status) { return status == 401 || status == 403; }

struct NetworkList {
  unsigned count = 0, index = 0, failures = 0;
  uint32_t retryAt = 0;
  void choose(unsigned n, uint32_t now) {
    index = n < count ? n : 0; failures = 0; retryAt = now;
  }
  void success() { failures = 0; }
  void failure(uint32_t now, uint32_t random) {
    if (!count) return;
    index = (index + 1) % count;
    ++failures;
    const unsigned rounds = failures / count;
    const uint32_t ceiling = rounds >= 6 ? maxRetryMs : (1000u << rounds);
    retryAt = now + ceiling / 2 + random % (ceiling / 2 + 1);
  }
};

struct Battery {
  int mv = 0, minimum = 0, charging = 0, maximum = 0;
  bool usb = false;
  unsigned low = 0;
  void update(int status, int voltage, int config, int target) {
    if (status < 0 || voltage < 0 || config < 0) { mv = 0; low = 0; return; }
    usb = (status & 4) != 0;
    maximum = target < 0 ? 0 : 3840 + ((target >> 2) > 48 ? 48 : (target >> 2)) * 16;
    charging = (status >> 3) & 3;
    minimum = 3000 + ((config >> 1) & 7) * 100;
    mv = (voltage & 127) ? 2304 + (voltage & 127) * 20 : 0;
    low = !usb && mv && mv <= minimum ? low + 1 : 0;
  }
  int estimate() const {
    if (!mv || usb || minimum >= maximum) return -1;
    const int pct = (mv - minimum) * 100 / (maximum - minimum);
    return pct < 0 ? 0 : pct > 100 ? 100 : pct;
  }
};
}
