#pragma once
// LILYGO pin_config.h, d2d6d36194569706c4a48b54d5af7b7d81f6592c
namespace board {
#if TALOS_BOARD_REV == 12
constexpr int speakerData = 39, speakerEnable = 18;
constexpr int micClock = 40, micData = 38;
constexpr int cameraPower = 4, cameraXclk = 7, cameraPclk = 10, cameraVsync = 3, cameraHref = 5;
constexpr int cameraSda = 1, cameraScl = 2, cameraData[] = {12, 14, 15, 13, 11, 9, 8, 6};
constexpr int irFilter = 16, pmuAddress = 0x6a;
constexpr int key = 17;
constexpr int sck = 35, mosi = 34, miso = 48, lcdCs = 36, lcdReset = -1;
constexpr int sda = 33, scl = 37, touchReset = -1;
#elif TALOS_BOARD_REV == 10
constexpr int speakerData = 38, speakerEnable = -1;
constexpr int sck = 36, mosi = 35, miso = 37, lcdCs = 34, lcdReset = 33;
constexpr int sda = 1, scl = 2, touchReset = 48;
#else
#error Select v12 or v10_v11
#endif
constexpr int speakerClock = 41, speakerWord = 42, volumeKey = 17;
constexpr int dc = 45, backlight = 46, sdCs = 21, touchIrq = 47, touchAddress = 0x15;
constexpr int size = 240, rotation = 0;
constexpr uint32_t sdHz = 20000000, lcdHz = 40000000;
}
