#pragma once
#include <cmath>
#include <cstdint>
#include <cstddef>
#include "poses.h"

namespace talos {
constexpr size_t maxPcmBytes = sampleRate * 2 * 60;
constexpr size_t blockSamples = 256;

// MAX98357A receives the same sample on both I2S channels. RMS is independent of gain.
inline float stereo(const uint8_t* mono, int16_t* output, size_t samples, int volume) {
  float power = 0;
  for (size_t i = 0; i < samples; ++i) {
    const int16_t sample = static_cast<int16_t>(mono[2 * i] | (mono[2 * i + 1] << 8));
    const float normalized = sample / 32768.f;
    power += normalized * normalized;
    output[2 * i] = output[2 * i + 1] = sample * volume / 100;
  }
  return samples ? sqrtf(power / samples) : 0;
}
}
