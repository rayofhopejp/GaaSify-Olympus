#pragma once
#include <Arduino.h>
#include <atomic>
#include "device.h"
#include "motion.h"

namespace talos {
struct Settings {
  uint8_t version = 1, volume = 25, brightness = 70;
  bool mute = true, mic = true, camera = true, rest = false, offline = false;
};
struct Dashboard {
  int points = -1, quests = -1;
  char title[121] = {};
  bool stale = true;
};
struct Reply {
  char heard[1501], text[2401], preview[3601], change[37];
  char session[37], turn[37], ticket[4097];
  const Pose* pose;
};
struct Media {
  uint8_t* data = nullptr;
  uint16_t* preview = nullptr;
  size_t photo = 0, length = 0;
  bool diagnostic = false;
  uint32_t started = 0;
};
enum class Job : uint8_t { Capture, Record, Upload, Confirm, Portal, Scan, Ble, Switch, Sync };
struct Action { Job job; uint32_t generation; };
enum class Link : uint8_t { Unconfigured, Joining, Offline, Online, Denied, Clock, Portal, Rest };
extern Settings settings;
extern Battery battery;
extern Media media;
extern Reply* reply;
extern Dashboard dashboard;
extern std::atomic<Phase> phase;
extern std::atomic<Link> link;
extern std::atomic<uint32_t> generation;
extern std::atomic<bool> remoteSleep;
extern std::atomic<bool> finishRecording, listening, sleeping, diagnostic, waiting;
extern std::atomic<int> networkIndex, networkCount;
extern std::atomic<const char*> message;
extern SemaphoreHandle_t audioBus;
extern QueueHandle_t jobs, commands;
extern String apiUrl, apiToken, ca;
extern char portalCode[17], portalName[18];
extern std::atomic<bool> radioPaused;
extern bool details, pattern, lastPage, demo, displayReady;
extern unsigned page;
extern std::atomic<bool> closePortal, networkTest, radioOff;
void logMemory(const char* tag);
void fail(const char* reason);
void cancelTurn();
bool schedule(Job job);
void saveSettings();
void startCapture();
void startNetwork();
void sendTouch();
void sendSpoke(const char* id, const char* connection);
const char* museCaption();
void receiveState(Motion& motion, Playback& playback);
void speakReply();
bool speakerPlaying();
void tone();
void checkPower(uint32_t now);
void sleepDevice(bool deep);
void stopDisplay();
void resumeDisplay();
void startDisplay();
void draw(const Frame& frame, bool menu, unsigned selected, bool refresh);
void readTouch(int& x, int& y, int& gesture);
void setBacklight(int value);
void showTestPattern();
}
