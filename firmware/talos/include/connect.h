#pragma once
#include "runtime.h"
#include <Preferences.h>

namespace talos {
struct WifiEntry { char ssid[33], password[64]; };
extern WifiEntry networks[4];
extern Preferences store;
bool loadNetworks();
void usbCommand();
void provision();
void scanNetworks();
void bleTest();
}
