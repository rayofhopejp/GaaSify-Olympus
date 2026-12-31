#include "talos_gadget.h"
#include "motion.h"
extern "C" {
#include "muse_board.h"
}
#include "esp_camera.h"
#include "img_converters.h"
#include "esp_heap_caps.h"
#include "esp_random.h"
#include "esp_timer.h"
#include "esp_vfs_fat.h"
#include "driver/sdspi_host.h"
#include "driver/ledc.h"
#include "freertos/FreeRTOS.h"
#include "freertos/queue.h"
#include "freertos/task.h"
#include <atomic>
#include <cstdio>
#define TALOS_BOARD_REV 12
#include "board.h"

namespace {
using namespace board;
constexpr unsigned pixels = size * size;
constexpr size_t bytes = pixels * sizeof(uint16_t);
constexpr int frameCount = 9;
lv_obj_t* picture;
lv_obj_t* status;
lv_obj_t* mic;
lv_obj_t* camera;
lv_obj_t* shutter;
lv_image_dsc_t image{};
uint16_t* buffer;
std::atomic<const talos::Pose*> ready;
const talos::Pose* requested;
QueueHandle_t requests;
uint16_t* frames;
uint16_t* photo;
std::atomic<int64_t> previewUntil;
std::atomic<bool> taking, busy;
int64_t last;
int64_t nextLoad;
float rng() { return float(esp_random() % 1000) / 1000; }
talos::Motion motion(rng);

bool mountCard() {
    sdmmc_host_t host = SDSPI_HOST_DEFAULT();
    host.slot = SPI3_HOST;
    host.max_freq_khz = sdHz / 1000;
    sdspi_device_config_t slot = SDSPI_DEVICE_CONFIG_DEFAULT();
    slot.host_id = SPI3_HOST;
    slot.gpio_cs = gpio_num_t(sdCs);
    esp_vfs_fat_sdmmc_mount_config_t config{};
    config.max_files = 1;
    sdmmc_card_t* card;
    return esp_vfs_fat_sdspi_mount("/sd", &host, &slot, &config, &card) == ESP_OK;
}

void load(void*) {
    bool mounted = false;
    const talos::Pose* pose;
    while (xQueueReceive(requests, &pose, portMAX_DELAY)) {
        ready = nullptr;
        if (!mounted) mounted = mountCard();
        bool valid = mounted;
        for (int i = 0; i < frameCount && valid; i++) {
            char path[160];
            snprintf(path, sizeof(path), "/sd%s", pose->frames[i]);
            auto* file = fopen(path, "rb");
            if (!file) { valid = false; break; }
            valid = fread(frames + pixels * i, 1, bytes, file) == bytes && fgetc(file) == EOF;
            fclose(file);
        }
        if (valid) ready = pose;
        busy = false;
    }
}

void capture(void*) {
    camera_config_t config{};
    config.pin_pwdn = cameraPower;
    config.pin_reset = -1;
    config.pin_xclk = cameraXclk;
    config.pin_sccb_sda = cameraSda;
    config.pin_sccb_scl = cameraScl;
    config.pin_d0 = cameraData[0]; config.pin_d1 = cameraData[1];
    config.pin_d2 = cameraData[2]; config.pin_d3 = cameraData[3];
    config.pin_d4 = cameraData[4]; config.pin_d5 = cameraData[5];
    config.pin_d6 = cameraData[6]; config.pin_d7 = cameraData[7];
    config.pin_vsync = cameraVsync;
    config.pin_href = cameraHref;
    config.pin_pclk = cameraPclk;
    config.xclk_freq_hz = 20000000;
    config.ledc_timer = LEDC_TIMER_1;
    config.ledc_channel = LEDC_CHANNEL_1;
    config.pixel_format = PIXFORMAT_JPEG;
    config.frame_size = FRAMESIZE_QVGA;
    config.jpeg_quality = 14;
    config.fb_count = 1;
    config.fb_location = CAMERA_FB_IN_PSRAM;
    config.grab_mode = CAMERA_GRAB_WHEN_EMPTY;
    bool ok = false;
    if (taking && esp_camera_init(&config) == ESP_OK) {
        auto* frame = esp_camera_fb_get();
        if (frame && frame->width == 320 && frame->height == 240 && taking) {
            auto* rgb = static_cast<uint8_t*>(heap_caps_malloc(320 * 240 * 3, MALLOC_CAP_SPIRAM));
            if (rgb && fmt2rgb888(frame->buf, frame->len, frame->format, rgb)) {
                // Fit the complete 4:3 scene inside the square display.
                memset(photo, 0, bytes);
                for (int y = 0; y < 180; ++y) for (int x = 0; x < 240; ++x) {
                    auto* p = rgb + 3 * (y * 4 / 3 * 320 + x * 4 / 3);
                    photo[(y + 30) * 240 + x] = ((p[2] & 248) << 8) | ((p[1] & 252) << 3) | (p[0] >> 3);
                }
                ok = true;
            }
            free(rgb);
        }
        if (frame) esp_camera_fb_return(frame);
        esp_camera_deinit();
    }
    gpio_set_level(gpio_num_t(cameraPower), 1);
    if (ok && taking) previewUntil = esp_timer_get_time() / 1000 + 4000;
    taking = false;
    talos_capturing(false);
    vTaskDelete(nullptr);
}

void action(lv_event_t* event) {
    auto* target = lv_event_get_target_obj(event);
    if (target == mic) talos_switch_mic();
    else if (target == camera) {
        talos_switch_camera();
        taking = false;
        previewUntil = 0;
        gpio_set_level(gpio_num_t(cameraPower), 1);
    } else if (target == shutter && photo && !taking && !previewUntil && talos_capturing(true)) {
        taking = true;
        if (xTaskCreate(capture, "talos_photo", 6144, nullptr, 3, nullptr) != pdPASS) {
            taking = false;
            talos_capturing(false);
        }
    } else if (target == picture) talos_toggle_sleep();
}

lv_obj_t* control(lv_obj_t* parent, int x, const char* label) {
    auto* button = lv_button_create(parent);
    lv_obj_set_size(button, 51, 36);
    lv_obj_align(button, LV_ALIGN_TOP_LEFT, x, 0);
    lv_obj_add_event_cb(button, action, LV_EVENT_CLICKED, nullptr);
    auto* text = lv_label_create(button);
    lv_label_set_text(text, label);
    lv_obj_center(text);
    return button;
}
}

extern "C" void talos_face(void* canvas) {
    auto* parent = lv_obj_get_parent(static_cast<lv_obj_t*>(canvas));
    frames = static_cast<uint16_t*>(heap_caps_malloc(bytes * frameCount, MALLOC_CAP_SPIRAM));
    buffer = static_cast<uint16_t*>(heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM));
    photo = static_cast<uint16_t*>(heap_caps_malloc(bytes, MALLOC_CAP_SPIRAM));
    requests = xQueueCreate(1, sizeof(talos::Pose*));
    if (!frames || !buffer || !requests || xTaskCreate(load, "talos_sd", 4096, nullptr, 3, nullptr) != pdPASS) return;
    memset(buffer, 0, bytes);
    image.header.magic = LV_IMAGE_HEADER_MAGIC;
    image.header.cf = LV_COLOR_FORMAT_RGB565;
    image.header.w = image.header.h = size;
    image.header.stride = size * 2;
    image.data_size = bytes;
    image.data = reinterpret_cast<uint8_t*>(buffer);
    picture = lv_image_create(parent);
    lv_image_set_src(picture, &image);
    lv_obj_center(picture);
    lv_obj_add_flag(picture, LV_OBJ_FLAG_CLICKABLE);
    lv_obj_add_event_cb(picture, action, LV_EVENT_LONG_PRESSED, nullptr);
    status = lv_label_create(parent);
    lv_obj_set_style_text_color(status, lv_color_white(), 0);
    lv_obj_align(status, LV_ALIGN_BOTTOM_MID, 0, -6);
    mic = control(parent, 0, "MIC");
    camera = control(parent, 54, "CAM");
    shutter = control(parent, 108, "SHOT");
    last = esp_timer_get_time() / 1000;
}

extern "C" void talos_tick() {
    if (!picture) return;
    const int64_t now = esp_timer_get_time() / 1000;
    if (talos_sleeping() && taking) {
        taking = false;
        gpio_set_level(gpio_num_t(cameraPower), 1);
    }
    if (previewUntil && (now >= previewUntil || talos_sleeping())) {
        previewUntil = 0;
        memset(photo, 0, bytes);
    }
    lv_obj_set_flag(shutter, LV_OBJ_FLAG_HIDDEN, !talos_camera_enabled());
    lv_obj_set_style_bg_color(mic, lv_color_hex(talos_mic_enabled() ? 0x864ac4 : 0x34334a), 0);
    lv_obj_set_style_bg_color(camera, lv_color_hex(talos_camera_enabled() ? 0x864ac4 : 0x34334a), 0);
    const auto* pose = talos_pose();
    const char* msg = !talos_online() ? "OFFLINE" : talos_sleeping() ? "Zzz" : taking ? "CAMERA ON" :
        talos_recording() ? "MIC ON" : talos_playing() ? "SPEAKING" : !ready ? "SD / RGB565" : "TALOS";
    if (strcmp(lv_label_get_text(status), msg)) lv_label_set_text(status, msg);
    if (previewUntil) {
        memcpy(buffer, photo, bytes);
        lv_obj_invalidate(picture);
        return;
    }
    if (!busy && (requested != pose || (!ready && now >= nextLoad))) {
        requested = pose;
        nextLoad = now + 5000;
        busy = true;
        ready = nullptr;
        xQueueOverwrite(requests, &pose);
    }
    if (ready != pose) return;
    motion.set(pose);
    const auto state = motion.advance(now - last, talos_playing() ? muse_state_level() : -1);
    last = now;
    memcpy(buffer, frames + (state.eyes * 3 + state.mouth) * pixels, bytes);
    lv_obj_set_y(picture, state.y);
    lv_obj_invalidate(picture);
}
