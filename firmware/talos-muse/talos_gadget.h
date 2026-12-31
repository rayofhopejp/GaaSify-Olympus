#pragma once
#include <stdbool.h>
#include <stddef.h>
#include "cJSON.h"
#ifdef __cplusplus
extern "C" {
#endif
bool talos_recording(void);
void talos_mic_stop(void);
bool talos_can_talk(void);
const char* talos_session(void);
bool talos_online(void);
bool talos_sleeping(void);
bool talos_playing(void);
bool talos_mic_enabled(void);
bool talos_camera_enabled(void);
bool talos_capturing(bool on);
void talos_switch_mic(void);
void talos_switch_camera(void);
void talos_toggle_sleep(void);
void talos_reply(const char* text);
void talos_register(cJSON* commands);
cJSON* talos_command(const char* command, const cJSON* params, const char* request);
bool talos_provision(const char* line);
void talos_start(void);
void talos_face(void* canvas);
void talos_tick(void);
#ifdef __cplusplus
}
namespace talos { struct Pose; }
const talos::Pose* talos_pose();
#endif
