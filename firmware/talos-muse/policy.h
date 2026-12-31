#pragma once
#include <cstdint>
#include <cstring>
#include <cctype>

namespace gadget {
// Fail closed on malformed UTF-8, controls, URL-like punctuation and voice tags.
// Olympus performs the full NFKC and private-information check before synthesis.
inline bool validSpeech(const char* text) {
    if (!text || !*text || strlen(text) > 255) return false;
    unsigned count = 0, digits = 0;
    bool meaningful = false;
    for (auto p = reinterpret_cast<const uint8_t*>(text); *p;) {
        unsigned ch = *p++;
        unsigned n = ch < 128 ? 0 : ch >= 0xc2 && ch <= 0xdf ? 1 :
            ch >= 0xe0 && ch <= 0xef ? 2 : ch >= 0xf0 && ch <= 0xf4 ? 3 : 4;
        if (++count > 80 || n == 4) return false;
        if (n) ch &= (1u << (6 - n)) - 1;
        for (unsigned i = 0; i < n; i++) {
            if ((*p & 0xc0) != 0x80) return false;
            ch = ch * 64 + (*p++ & 63);
        }
        if ((n == 2 && ch < 2048) || (n == 3 && ch < 65536) || ch > 0x10ffff ||
            (ch >= 0xd800 && ch <= 0xdfff) || (ch >= 0x7f && ch <= 0x9f) ||
            (ch >= 0x200b && ch <= 0x200f) || (ch >= 0x2028 && ch <= 0x202e) ||
            (ch >= 0x2060 && ch <= 0x206f) || ch == 0xfeff) return false;
        if (ch >= 0xff01 && ch <= 0xff5e) ch -= 0xfee0;
        if (ch < 32 || (ch < 128 && strchr("<>[]{}@:/\\", ch))) return false;
        if (ch >= '0' && ch <= '9') {
            if (++digits >= 10) return false;
        } else if (ch >= 128 || !strchr(" -.()", ch)) digits = 0;
        if (ch != ' ' && ch != 0x3000) meaningful = true;
    }
    return meaningful && !strstr(text, "www.") && !strstr(text, "住所") && !strstr(text, "注文番号") &&
        !strstr(text, "商品名") && !strstr(text, "申し開き") && !strstr(text, "メール本文");
}

struct Gate {
    bool sleeping = true;
    bool synced = false;
    bool recording = false;
    bool capturing = false;
    bool playing = false;
    bool micEnabled = false;
    bool cameraEnabled = false;
    bool idle() const { return !recording && !capturing && !playing; }
    bool canPlay() const { return synced && !sleeping && idle(); }
    bool canTalk() const { return canPlay() && micEnabled; }
    bool canCapture() const { return canPlay() && cameraEnabled; }
    bool canSubmit(bool reminder) const { return synced && (!sleeping || reminder); }
};
}
