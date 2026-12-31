// Talos V1.2 board adapter. Pin assignments are shared with the PlatformIO firmware.
#include "muse_board.h"
#include <initializer_list>
#include "muse_mem.h"
#include "driver/i2c_master.h"
#include "driver/i2s_pdm.h"
#include "driver/i2s_std.h"
#include "driver/ledc.h"
#include "driver/spi_master.h"
#include "esp_codec_dev_defaults.h"
#include "dummy_codec.h"
#include "esp_lcd_panel_ops.h"
#include "esp_lcd_panel_vendor.h"
#include "esp_lcd_touch_cst816s.h"
#include "esp_lv_adapter.h"
#include "talos_gadget.h"
#define TALOS_BOARD_REV 12
#include "board.h"

namespace {
using namespace board;
constexpr auto bus = SPI3_HOST;
constexpr auto light = LEDC_CHANNEL_0;
constexpr auto mode = LEDC_LOW_SPEED_MODE;
muse_gpio_button_t button;
i2s_chan_handle_t input;
bool micOn;

esp_err_t init() {
    for (int pin : {speakerEnable, cameraPower, sdCs, lcdCs}) {
        gpio_set_level(gpio_num_t(pin), 1);
        gpio_set_direction(gpio_num_t(pin), GPIO_MODE_OUTPUT);
    }
    ledc_timer_config_t timer{};
    timer.speed_mode = mode;
    timer.timer_num = LEDC_TIMER_0;
    timer.duty_resolution = LEDC_TIMER_10_BIT;
    timer.freq_hz = 5000;
    timer.clk_cfg = LEDC_AUTO_CLK;
    if (ledc_timer_config(&timer) != ESP_OK) return ESP_FAIL;
    ledc_channel_config_t channel{};
    channel.gpio_num = backlight;
    channel.speed_mode = mode;
    channel.channel = light;
    channel.timer_sel = LEDC_TIMER_0;
    if (ledc_channel_config(&channel) != ESP_OK) return ESP_FAIL;
    return muse_gpio_button_init(&button, gpio_num_t(key));
}

void brightness(int pct) {
    ledc_set_duty(mode, light, (pct < 0 ? 0 : pct > 100 ? 100 : pct) * 1023 / 100);
    ledc_update_duty(mode, light);
}

void touchStart(lv_display_t* display, lv_indev_t** touch) {
    i2c_master_bus_config_t config{};
    config.i2c_port = I2C_NUM_0;
    config.sda_io_num = gpio_num_t(sda);
    config.scl_io_num = gpio_num_t(scl);
    config.clk_source = I2C_CLK_SRC_DEFAULT;
    config.glitch_ignore_cnt = 7;
    config.flags.enable_internal_pullup = true;
    i2c_master_bus_handle_t i2c;
    if (i2c_new_master_bus(&config, &i2c) != ESP_OK) return;
    esp_lcd_panel_io_i2c_config_t ioConfig{};
    ioConfig.dev_addr = touchAddress;
    ioConfig.scl_speed_hz = 100000;
    ioConfig.control_phase_bytes = 1;
    ioConfig.lcd_cmd_bits = 8;
    ioConfig.flags.disable_control_phase = true;
    esp_lcd_panel_io_handle_t io;
    if (esp_lcd_new_panel_io_i2c(i2c, &ioConfig, &io) != ESP_OK) return;
    esp_lcd_touch_config_t tp{};
    tp.x_max = tp.y_max = size;
    tp.rst_gpio_num = GPIO_NUM_NC;
    tp.int_gpio_num = GPIO_NUM_NC;
    esp_lcd_touch_handle_t controller;
    if (esp_lcd_touch_new_i2c_cst816s(io, &tp, &controller) != ESP_OK) return;
    esp_lv_adapter_touch_config_t adapter{};
    adapter.disp = display;
    adapter.handle = controller;
    adapter.scale.x = adapter.scale.y = 1.0f;
    adapter.multi_touch.mode = ESP_LV_ADAPTER_TOUCH_MODE_SINGLE;
    adapter.multi_touch.pointers = 1;
    *touch = esp_lv_adapter_register_touch(&adapter);
}

lv_display_t* displayStart(lv_indev_t** touch) {
    *touch = nullptr;
    spi_bus_config_t spi{};
    spi.sclk_io_num = sck;
    spi.mosi_io_num = mosi;
    spi.miso_io_num = miso;
    spi.quadwp_io_num = spi.quadhd_io_num = -1;
    spi.max_transfer_sz = size * 32 * 2;
    if (spi_bus_initialize(bus, &spi, SPI_DMA_CH_AUTO) != ESP_OK) return nullptr;
    esp_lcd_panel_io_spi_config_t wires{};
    wires.dc_gpio_num = gpio_num_t(dc);
    wires.cs_gpio_num = gpio_num_t(lcdCs);
    wires.pclk_hz = lcdHz;
    wires.trans_queue_depth = 8;
    wires.lcd_cmd_bits = wires.lcd_param_bits = 8;
    esp_lcd_panel_io_handle_t io;
    if (esp_lcd_new_panel_io_spi(bus, &wires, &io) != ESP_OK) return nullptr;
    esp_lcd_panel_dev_config_t panelConfig{};
    panelConfig.reset_gpio_num = gpio_num_t(lcdReset);
    panelConfig.rgb_ele_order = LCD_RGB_ELEMENT_ORDER_RGB;
    panelConfig.bits_per_pixel = 16;
    panelConfig.data_endian = LCD_RGB_DATA_ENDIAN_BIG;
    esp_lcd_panel_handle_t panel;
    if (esp_lcd_new_panel_st7789(io, &panelConfig, &panel) != ESP_OK ||
        esp_lcd_panel_reset(panel) != ESP_OK || esp_lcd_panel_init(panel) != ESP_OK ||
        esp_lcd_panel_invert_color(panel, true) != ESP_OK ||
        esp_lcd_panel_disp_on_off(panel, true) != ESP_OK) return nullptr;
    esp_lv_adapter_config_t config{};
    config.task_stack_size = ESP_LV_ADAPTER_DEFAULT_STACK_SIZE;
    config.tick_period_ms = ESP_LV_ADAPTER_DEFAULT_TICK_PERIOD_MS;
    config.task_min_delay_ms = ESP_LV_ADAPTER_DEFAULT_TASK_MIN_DELAY_MS;
    config.task_max_delay_ms = ESP_LV_ADAPTER_DEFAULT_TASK_MAX_DELAY_MS;
    config.task_core_id = MUSE_UI_CORE;
    config.task_priority = MUSE_UI_PRIORITY;
    if (esp_lv_adapter_init(&config) != ESP_OK) return nullptr;
    esp_lv_adapter_display_config_t adapter{};
    adapter.panel = panel;
    adapter.panel_io = io;
    adapter.profile.interface = ESP_LV_ADAPTER_PANEL_IF_OTHER;
    adapter.profile.rotation = ESP_LV_ADAPTER_ROTATE_0;
    adapter.profile.hor_res = adapter.profile.ver_res = size;
    adapter.profile.buffer_height = 32;
    adapter.profile.require_double_buffer = true;
    auto display = esp_lv_adapter_register_display(&adapter);
    if (!display || esp_lv_adapter_start() != ESP_OK) return nullptr;
    touchStart(display, touch);
    return display;
}

esp_err_t audioInit(esp_codec_dev_handle_t* speaker, esp_codec_dev_handle_t* mic) {
    *mic = nullptr;
    i2s_chan_handle_t output;
    i2s_chan_config_t tx = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_1, I2S_ROLE_MASTER);
    tx.auto_clear = true;
    if (i2s_new_channel(&tx, &output, nullptr) != ESP_OK) return ESP_FAIL;
    i2s_std_config_t standard{};
    standard.clk_cfg = I2S_STD_CLK_DEFAULT_CONFIG(16000);
    standard.slot_cfg = I2S_STD_PHILIPS_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_STEREO);
    standard.gpio_cfg.mclk = standard.gpio_cfg.din = I2S_GPIO_UNUSED;
    standard.gpio_cfg.bclk = gpio_num_t(speakerClock);
    standard.gpio_cfg.ws = gpio_num_t(speakerWord);
    standard.gpio_cfg.dout = gpio_num_t(speakerData);
    if (i2s_channel_init_std_mode(output, &standard) != ESP_OK || i2s_channel_enable(output) != ESP_OK) return ESP_FAIL;
    i2s_chan_config_t rx = I2S_CHANNEL_DEFAULT_CONFIG(I2S_NUM_0, I2S_ROLE_MASTER);
    if (i2s_new_channel(&rx, nullptr, &input) != ESP_OK) return ESP_FAIL;
    i2s_pdm_rx_config_t pdm{};
    pdm.clk_cfg = I2S_PDM_RX_CLK_DEFAULT_CONFIG(16000);
    pdm.slot_cfg = I2S_PDM_RX_SLOT_DEFAULT_CONFIG(I2S_DATA_BIT_WIDTH_16BIT, I2S_SLOT_MODE_MONO);
    pdm.slot_cfg.slot_mask = I2S_PDM_SLOT_RIGHT;
    pdm.gpio_cfg.clk = gpio_num_t(micClock);
    pdm.gpio_cfg.din = gpio_num_t(micData);
    if (i2s_channel_init_pdm_rx_mode(input, &pdm) != ESP_OK) return ESP_FAIL;
    audio_codec_i2s_cfg_t channel{};
    channel.port = I2S_NUM_1;
    channel.tx_handle = output;
    dummy_codec_cfg_t amp{};
    amp.gpio_if = audio_codec_new_gpio();
    amp.pa_pin = -1;
    esp_codec_dev_cfg_t codec{};
    codec.dev_type = ESP_CODEC_DEV_TYPE_OUT;
    codec.codec_if = dummy_codec_new(&amp);
    codec.data_if = audio_codec_new_i2s_data(&channel);
    if (!codec.codec_if || !codec.data_if) return ESP_ERR_NO_MEM;
    *speaker = esp_codec_dev_new(&codec);
    return *speaker ? ESP_OK : ESP_ERR_NO_MEM;
}

esp_err_t readMic(int16_t* mono, size_t frames) {
    if (!talos_recording() || !talos_mic_enabled() || talos_sleeping()) return ESP_ERR_INVALID_STATE;
    if (!micOn) {
        if (i2s_channel_enable(input) != ESP_OK) return ESP_FAIL;
        micOn = true;
    }
    size_t bytes = 0;
    auto result = i2s_channel_read(input, mono, frames * 2, &bytes, 80);
    return result == ESP_OK && bytes == frames * 2 ? ESP_OK : ESP_FAIL;
}

unsigned buttons() { return muse_gpio_button_poll(&button); }
}

extern "C" void talos_mic_stop() {
    if (micOn) i2s_channel_disable(input);
    micOn = false;
}

extern "C" const muse_board_t* muse_board_get() {
    static const muse_board_t device = [] {
        muse_board_t b{};
        b.name = "GaaSify Talos V1.2";
        b.width = b.height = board::size;
        b.touch = b.touch_talk = true;
        b.no_ring = true;
        b.diagonal_in = 1.3f;
        b.talk_button = "KEY1";
        b.talk_hint = {LV_ALIGN_RIGHT_MID, -8, 0};
        b.frame_ms = 50;
        b.init = init;
        b.display_start = displayStart;
        b.display_lock = [](int ms) { return esp_lv_adapter_lock(ms) == ESP_OK; };
        b.display_unlock = esp_lv_adapter_unlock;
        b.set_brightness = brightness;
        b.audio_init = audioInit;
        b.mic_read = readMic;
        b.audio_power = [](bool on) { gpio_set_level(gpio_num_t(board::speakerEnable), !on); };
        b.poll_buttons = buttons;
        return b;
    }();
    return &device;
}
