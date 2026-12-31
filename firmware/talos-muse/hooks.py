"""Small, checked integration points for the pinned Apache-2.0 SDK."""
from pathlib import Path


def patch(esp: Path, original: Path, replace):
    def edit(name, changes):
        target = esp / name
        source = (original / name).read_text()
        target.write_text(source.replace('#include "', '#include "talos_gadget.h"\n#include "', 1))
        for before, after in changes:
            replace(target, before, after)

    edit("main/noise_control.cpp", [
        ('    cJSON_AddItemToObject(params, "commands_v2", commands);',
         '    cJSON_Delete(commands);\n    commands = cJSON_CreateObject();\n'
         '    talos_register(commands);\n    cJSON_AddItemToObject(params, "commands_v2", commands);'),
    ])
    edit("main/app.c", [
        ("    if (strcmp(command, \"device.list_vms\") == 0) {",
         '    if (!strncmp(command, "talos.", 6)) return talos_command(command, params, request_id);\n'
         '    if (strncmp(command, "device.", 7)) return command_error("denied", "Unavailable");\n'
         '    if (strcmp(command, "device.list_vms") == 0) {'),
        ('    ESP_LOGI(TAG, "  SDK token:  %.12s", identity_sdk_token() ? identity_sdk_token() : "(none)");',
         '    ESP_LOGI(TAG, "SDK token configured: %d", identity_sdk_token() != NULL);'),
        ('        ESP_LOGW(TAG, "  Paired with SDK token %s, not this one. Pair again in the "\n'
         '                      "Muse app to use it.", paired_sdk_hint);',
         '        ESP_LOGW(TAG, "Pair again in the Muse app.");'),
    ])
    edit("main/link_pairing.c", [
        ('        ESP_LOGI(TAG, "pairing_confirmed carries SDK token %.12s", s_sdk_token);',
         '        ESP_LOGI(TAG, "pairing confirmed");'),
    ])
    edit("main/vm_api.c", [
        ('    if (s_sdk_token[0]) ESP_LOGI(TAG, "refresh carries SDK token %.12s", s_sdk_token);',
         '    if (s_sdk_token[0]) ESP_LOGI(TAG, "refresh carries SDK token");'),
    ])
    edit("main/muse_glue.c", [
        ('    ESP_LOGI(TAG, "SDK token %.12s set in settings, restarting to use it", token);',
         '    ESP_LOGI(TAG, "SDK token set in settings");'),
    ])
    edit("main/sdk_token_console.c", [
        ('    ESP_LOGI(TAG, "stored SDK token %.12s, restarting to use it", token);',
         '    ESP_LOGI(TAG, "stored SDK token");'),
        ('    if (strncmp(line, COMMAND, strlen(COMMAND)) != 0) return false;',
         '    if (talos_provision(line)) return true;\n'
         '    if (strncmp(line, COMMAND, strlen(COMMAND)) != 0) return false;'),
    ])
    edit("components/muse/muse_app.c", [
        ('    muse_state_init();', '    muse_state_init();\n    talos_start();'),
    ])
    edit("components/muse/muse_ui.c", [
        ('    lv_timer_create(frame_tick, muse_board->frame_ms, NULL);',
         '    talos_face(s_canvas);\n    lv_timer_create(frame_tick, muse_board->frame_ms, NULL);'),
        ('    update_control_hints(muse_state_mode(NULL));',
         '    talos_tick();\n    update_control_hints(muse_state_mode(NULL));'),
    ])
    edit("components/muse/muse_input.c", [
        ('    if (after && !muse_state_asleep()', '    if (false && after && !muse_state_asleep()'),
        ('            if (line && !console_command(line, whole)) {\n                muse_ble_command(line);\n            }',
         '            if (line && whole && s_console_hook) s_console_hook(line);\n'
         '            if (line) memset(line, 0, SERIAL_LINE);'),
        ('        if (c == \'m\') {', '        if (c != \'>\') continue;\n        if (c == \'m\') {'),
    ])
    edit("components/muse/muse_voice.c", [
        ('    muse_audio_selftest();', '    /* No microphone self-test at boot. */'),
        ('    if (muse_audio_read(s_chunk, MUSE_AUDIO_CHUNK) != ESP_OK) {\n        vTaskDelay',
         '    if (!talos_recording() || muse_audio_read(s_chunk, MUSE_AUDIO_CHUNK) != ESP_OK) {\n        vTaskDelay'),
        ('    bool ready = muse_hatch_ready();\n#if HOLD_NOTES\n    muse_hatch_status_t st;',
         '    bool ready = muse_hatch_ready();\n    if (!talos_can_talk() || !ready) return false;\n'
         '#if HOLD_NOTES\n    muse_hatch_status_t st;'),
        ('    s_rec = heap_caps_malloc(MAX_FRAMES * sizeof(int16_t), MALLOC_CAP_SPIRAM | MALLOC_CAP_8BIT);',
         '    s_rec = NULL; /* Never store an offline recording. */'),
        ('        bool ok = record(pending_down, &held, why, sizeof(why));',
         '        bool ok = record(pending_down, &held, why, sizeof(why));\n'
         '        talos_mic_stop();\n        if (talos_sleeping() || !talos_mic_enabled()) {\n'
         '            muse_hatch_turn_cancel();\n            go_idle("");\n            pending_down = false;\n            continue;\n        }'),
        ('        while ((ev = muse_hatch_turn_event(text, sizeof(text))) != MUSE_HATCH_EV_NONE) {\n            switch (ev) {',
         '        if (talos_sleeping()) { muse_hatch_turn_cancel(); return false; }\n'
         '        while ((ev = muse_hatch_turn_event(text, sizeof(text))) != MUSE_HATCH_EV_NONE) {\n            switch (ev) {'),
        ('    muse_audio_chirp(0);\n    return hatch_reply(&delivered);', '    return hatch_reply(&delivered);'),
    ])
    edit("components/muse/muse_chat_session.cpp", [
        ('static bool s_connected;', 'static bool s_connected;\nstatic std::atomic<bool> talos_subscribed{false};'),
        ('    s_connected = false;', '    talos_subscribed = false;\n    s_connected = false;'),
        ('        s->status = f.response.status;',
         '        s->status = f.response.status;\n'
         '        if (s->kind == K_SUB) talos_subscribed = s->status >= 200 && s->status < 300;'),
        ('    return s_cmds && muse_hatch_configured() && muse_wifi_connected();',
         '    return talos_subscribed && s_cmds && muse_hatch_configured() && muse_wifi_connected();'),
        ('static bool open_note(void)\n{', 'static bool open_note(void)\n{\n    if (!talos_subscribed) return false;'),
        ('    if (type == MUSE_HATCH_EV_HEARD) {',
         '    if (type == MUSE_HATCH_EV_HEARD) text = "";\n    if (type == MUSE_HATCH_EV_HEARD) {'),
        ('    s_conn.sub_id = open_stream(K_SUB, "POST", "/chat/subscribe", "application/json", "application/x-ndjson", "{}",',
         '    if (!*talos_session()) return false;\n    char subscription[64];\n'
         '    snprintf(subscription, sizeof(subscription), "{\\"session_id\\":\\"%s\\"}", talos_session());\n'
         '    s_conn.sub_id = open_stream(K_SUB, "POST", "/chat/subscribe", "application/json", "application/x-ndjson", subscription,'),
        ('    s_turn.body_sent = sizeof(MUSE_HATCH_NOTE_HEAD) - 1;',
         '    char head[384];\n'
         '    int length = snprintf(head, sizeof(head), "{\\"session_id\\":\\"%s\\",%s", talos_session(), MUSE_HATCH_NOTE_HEAD + 1);\n'
         '    if (length < 0 || length >= (int)sizeof(head)) return false;\n'
         '    s_turn.body_sent = length;'),
        ('reinterpret_cast<const uint8_t *>(MUSE_HATCH_NOTE_HEAD), sizeof(MUSE_HATCH_NOTE_HEAD) - 1, false',
         'reinterpret_cast<const uint8_t *>(head), length, false'),
        ('    cJSON_AddStringToObject(body, "message", text);',
         '    cJSON_AddStringToObject(body, "session_id", talos_session());\n    cJSON_AddStringToObject(body, "message", text);'),
        ('    const char *keys[] = { "message_id", "reply_to_message_id" };',
         '    const char *sid = cJSON_GetStringValue(cJSON_GetObjectItem(obj, "session_id"));\n'
         '    if (!sid || strcmp(sid, talos_session()) || !cJSON_IsTrue(cJSON_GetObjectItem(obj, "is_thread"))) {\n'
         '        cJSON_Delete(root);\n        turn_fail("CHECK TALOS CHAT");\n        return;\n    }\n'
         '    const char *keys[] = { "message_id", "reply_to_message_id" };'),
        ('    const char *event = cJSON_GetStringValue(cJSON_GetObjectItem(line, "event")) ?: "";\n    cJSON *payload = cJSON_GetObjectItem(line, "payload");',
         '    const char *event = cJSON_GetStringValue(cJSON_GetObjectItem(line, "event")) ?: "";\n'
         '    cJSON *payload = cJSON_GetObjectItem(line, "payload");\n'
         '    const char *session = cJSON_GetStringValue(cJSON_GetObjectItem(payload, "session_id"));\n'
         '    if (!session) session = cJSON_GetStringValue(cJSON_GetObjectItem(line, "session_id"));\n'
         '    if (session && strcmp(session, talos_session())) return;'),
        ('        m.pcm_start = s_turn.pcm_out;',
         '        if (!s_turn.acked) return;\n'
         '        const char *reply = s_turn.texts ? s_turn.texts + i * TEXT_MAX : nullptr;\n'
         '        if (reply && m.len == strlen(reply)) talos_reply(reply);\n'
         '        m.pcm_start = s_turn.pcm_out;'),
        ('        size_t shown = s_turn.texts ? CAPTION_LEN(s_turn.texts + i * TEXT_MAX) : m.len;',
         '        size_t shown = 1;'),
        ('    const msg_t *m = nullptr;\n    const char *text = nullptr;',
         '    if (*talos_session()) return false;\n    const msg_t *m = nullptr;\n    const char *text = nullptr;'),
        ('    if (s_turn.texts) {\n        if (!muse_hatch_caption_at(s_turn.texts + (&m - s_turn.msgs)',
         '    if (*talos_session()) return;\n    if (s_turn.texts) {\n        if (!muse_hatch_caption_at(s_turn.texts + (&m - s_turn.msgs)'),
    ])
