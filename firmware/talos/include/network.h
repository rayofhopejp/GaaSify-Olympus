#pragma once
#include "motion.h"

void startNetwork();
void sendTouch();
void sendSpoke(const char* id, const char* connection);
void receiveState(talos::Motion& motion, talos::Playback& playback);
