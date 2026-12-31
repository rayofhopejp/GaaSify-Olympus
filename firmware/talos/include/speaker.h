#pragma once
#include <Arduino.h>
#include "motion.h"

void startSpeaker();
void speakerControls();
void stopSpeaker();
bool voiceEnabled();
#if TALOS_BOARD_REV != 12
bool speakerPlaying();
#endif
float speechAmplitude();
void speakRemote(const talos::Instruction& instruction, const char* connection);
extern SemaphoreHandle_t spiMutex;
