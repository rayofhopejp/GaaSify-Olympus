#pragma once
#include <cstdint>
#include "poses.h"

namespace talos {
class Polling {
  uint32_t activated = 0;
  bool interactive = false;
  uint32_t retry = initialRetryMs;
public:
  void activate(uint32_t now) {
    activated = now;
    interactive = true;
  }

  uint32_t success(uint32_t now, bool listening) {
    retry = initialRetryMs;
    if (interactive && now - activated < interactiveWindowMs) return interactiveMs;
    interactive = false;
    return listening ? listeningMs : quietMs;
  }

  uint32_t failure(bool limited, uint32_t random) {
    const uint32_t ceiling = limited ? maxRetryMs : retry;
    retry = ceiling > maxRetryMs / 2 ? maxRetryMs : ceiling * 2;
    return limited ? ceiling : ceiling / 2 + random % (ceiling - ceiling / 2 + 1);
  }
};
}
