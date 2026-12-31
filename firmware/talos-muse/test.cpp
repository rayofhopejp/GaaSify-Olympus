#include "policy.h"
#include "motion.h"
#include <cassert>
#include <string>

float sample() { return 0.5f; }

int main() {
    using namespace gadget;
    assert(validSpeech("ふふん！ よくやったぞ、おぬし！"));
    assert(validSpeech(std::string(80, 'a').c_str()));
    assert(!validSpeech(std::string(81, 'a').c_str()));
    std::string emoji;
    for (int i = 0; i < 64; ++i) emoji += "😀";
    assert(!validSpeech(emoji.c_str()));
    for (auto s : {"", " ", "https://example.org", "foo＠bar", "090-1234-5678", "[laugh]", "［笑］",
                   "住所", "商品名", "申し開き", "注文番号", "メール本文", "a\nb", "\xC0\xAF", "\xE2\x80\xAE"})
        assert(!validSpeech(s));

    Gate gate;
    assert(!gate.canTalk() && !gate.canCapture() && !gate.canPlay());
    gate.synced = true;
    assert(gate.canSubmit(true) && !gate.canSubmit(false));
    gate.sleeping = false;
    assert(gate.canPlay() && !gate.canTalk() && !gate.canCapture());
    gate.micEnabled = gate.cameraEnabled = true;
    assert(gate.canTalk() && gate.canCapture());
    for (auto state : {&Gate::recording, &Gate::capturing, &Gate::playing}) {
        gate.*state = true;
        assert(!gate.canPlay() && !gate.canTalk() && !gate.canCapture());
        gate.*state = false;
    }
    talos::Motion motion(sample);
    for (auto name : {"normal", "idle", "review", "thinking", "happy", "encourage", "sleep", "listen", "capture", "error"}) {
        const auto* pose = talos::findPose(name);
        assert(pose);
        motion.set(pose);
        for (int i = 0; i < 300; ++i) {
            auto frame = motion.advance(50);
            assert(frame.pose == pose && frame.path() && frame.y >= -6 && frame.y <= 6);
            if (!strcmp(name, "sleep")) assert(frame.eyes == 2);
        }
    }
    motion.set(talos::findPose("normal"));
    assert(motion.advance(20, 1).mouth == 2);
    assert(motion.advance(20).mouth == 0);
}
