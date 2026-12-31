#pragma once
#include <cmath>
#include <cstdint>
#include <cstring>
#include "poses.h"

namespace talos {
inline const Pose* findPose(const char* name) {
  if (name) for (const auto& pose : poses) if (!strcmp(pose.name, name)) return &pose;
  return nullptr;
}

struct Options {
  bool blink = true, breathe = true, talk = true;
  float speed = 1, frequency = 1;
};

struct Frame {
  const Pose* pose;
  int eyes, mouth, y;
  const char* path() const { return pose->frames[eyes * 3 + mouth]; }
};

class Motion {
  const Pose* base = findPose("idle");
  const Pose* reaction = nullptr;
  uint32_t remaining = 0;
  float elapsed = 0, nextBlink = 0, level = -1;
  bool twice = false;
  float (*random)();

  void schedule() {
    nextBlink = elapsed + (blinkMin + random() * blinkSpan) / options.frequency;
    twice = random() < doubleProbability;
  }
  void reset() { elapsed = 0; schedule(); }
  int eyes(int standard) {
    if (!options.blink || standard == 2 || elapsed < nextBlink) return standard;
    float phase = elapsed - nextBlink;
    if (phase >= (twice ? 2 * blinkDuration + doubleGap : blinkDuration)) {
      schedule();
      return standard;
    }
    if (phase >= blinkDuration + doubleGap) phase -= blinkDuration + doubleGap;
    if (phase >= blinkDuration) return standard;
    return phase < closedStart || phase >= closedEnd ? 1 : 2;
  }
public:
  Options options;
  explicit Motion(float (*rng)()) : random(rng) { reset(); }
  const Pose* pose() const { return reaction ? reaction : base; }
  void set(const Pose* pose) {
    if (!pose || (pose == base && !reaction)) return;
    base = pose;
    reaction = nullptr;
    reset();
  }
  void react(const Pose* pose, uint32_t ms) {
    if (!pose || !ms) return;
    reaction = pose;
    remaining = ms;
    reset();
  }
  Frame advance(uint32_t ms, float amplitude = -1) {
    elapsed += ms * options.speed;
    if (reaction && ms >= remaining) { reaction = nullptr; reset(); }
    else if (reaction) remaining -= ms;
    const Pose* pose = reaction ? reaction : base;
    Frame frame{pose, eyes(pose->eyes), pose->mouth, 0};
    if (options.breathe) {
      const float phase = elapsed * options.frequency * 6.2831853f / pose->period;
      const float jump = !strcmp(pose->name, "happy") && elapsed < bounce ? 3 * sinf(3.14159265f * elapsed / bounce) : 0;
      frame.y = static_cast<int>(floorf(pose->amplitude * sinf(phase) - jump + 0.5f));
    }
    if (options.talk && amplitude >= 0) {
      level = level < 0 ? amplitude : (1 - smoothing) * level + smoothing * amplitude;
      frame.mouth = level < mouthSmall ? 0 : level < mouthWide ? 1 : 2;
    } else level = -1;
    return frame;
  }
};

struct Instruction {
  char id[37] = {};
  uint64_t expiresAt = 0;
  const Pose* pose = nullptr;
  char text[256] = {};
};

struct State {
  bool remoteSleep = false;
  uint32_t revision = 0;
  const Pose* pose = nullptr;
  Options options;
  Instruction reaction, museSpeech;
};

class Playback {
  uint32_t revision = 0;
  char reaction[37] = {}, lastCue[37] = {};
public:
  bool apply(Motion& motion, const State& state, uint64_t now) {
    if (!state.pose || state.revision <= revision) return false;
    revision = state.revision;
    motion.options = state.options;
    if (state.reaction.pose && state.reaction.expiresAt > now && strcmp(reaction, state.reaction.id)) {
      motion.set(state.pose);
      strcpy(reaction, state.reaction.id);
      motion.react(state.reaction.pose, state.reaction.expiresAt - now);
    } else motion.set(state.pose);
    return true;
  }
  bool announce(Motion& motion, const Instruction& cue, uint64_t now) {
    if (!cue.pose || !cue.id[0] || cue.expiresAt <= now || !strcmp(lastCue, cue.id)) return false;
    strcpy(lastCue, cue.id);
    motion.react(cue.pose, 6000);
    return true;
  }
  void offline(Motion& motion) {
    motion.set(findPose("idle"));
    revision = 0;
  }
};
}
