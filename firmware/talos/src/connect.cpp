#include "connect.h"
#include "board.h"
#include <ArduinoJson.h>
#include <WebServer.h>
#include <WiFi.h>
#include <BLEDevice.h>
#include <BLEScan.h>

namespace talos {
WifiEntry networks[4];
Preferences store;
namespace {
bool saveNetworks(WifiEntry* list, int count) {
  StaticJsonDocument<768> doc;
  doc["v"] = 1;
  auto items = doc.createNestedArray("list");
  for (int i = 0; i < count; i++) {
    auto row = items.createNestedObject();
    row["ssid"] = list[i].ssid; row["password"] = list[i].password;
  }
  String encoded;
  serializeJson(doc, encoded);
  return !doc.overflowed() && store.putString("networks", encoded) == encoded.length();
}
bool readList(JsonArrayConst list, WifiEntry* dest) {
  if (list.isNull() || list.size() > 4) return false;
  unsigned i = 0;
  for (auto item : list) {
    const char* ssid = item["ssid"] | "";
    const char* pass = item["password"] | "";
    if (!validWifi(ssid, pass)) return false;
    for (unsigned j = 0; j < i; j++) if (!strcmp(ssid, dest[j].ssid)) return false;
    strlcpy(dest[i].ssid, ssid, sizeof(dest[i].ssid));
    strlcpy(dest[i].password, pass, sizeof(dest[i].password));
    ++i;
  }
  return true;
}
bool validIdentity(JsonObjectConst data) {
  const String url = data["url"] | "", token = data["token"] | "", cert = data["ca"] | "";
  if (!url.startsWith("https://") || !url.endsWith(".lambda-url.ap-northeast-1.on.aws") ||
      url.length() > 160 || token.length() != 81 || token[16] != '.' ||
      !cert.startsWith("-----BEGIN CERTIFICATE-----") || cert.length() > 3000) return false;
  for (size_t i = 8; i < url.length(); ++i)
    if (!isalnum(url[i]) && url[i] != '.' && url[i] != '-') return false;
  for (size_t i = 0; i < token.length(); ++i)
    if (i != 16 && !strchr("0123456789abcdef", token[i])) return false;
  return true;
}
String escape(const char* value) {
  String result(value);
  result.replace("&", "&amp;"); result.replace("<", "&lt;"); result.replace(">", "&gt;");
  result.replace("\"", "&quot;"); result.replace("'", "&#39;");
  return result;
}
}

bool loadNetworks() {
  if (!store.begin("talos", false)) return false;
  DynamicJsonDocument data(6144);
  if (!deserializeJson(data, store.getString("config")) && validIdentity(data.as<JsonObjectConst>())) {
    apiUrl = data["url"].as<String>(); apiToken = data["token"].as<String>(); ca = data["ca"].as<String>();
    if (!store.isKey("networks") && validWifi(data["ssid"] | "", data["password"] | "")) {
      strlcpy(networks[0].ssid, data["ssid"], sizeof(networks[0].ssid));
      strlcpy(networks[0].password, data["password"], sizeof(networks[0].password));
      if (saveNetworks(networks, 1)) {
        data.remove("ssid"); data.remove("password");
        String migrated;
        serializeJson(data, migrated);
        store.putString("config", migrated);
      }
    }
  }
  data.clear();
  if (deserializeJson(data, store.getString("networks")) || data["v"] != 1 ||
      !readList(data["list"].as<JsonArrayConst>(), networks)) return false;
  networkCount = data["list"].size();
  return networkCount > 0;
}

void usbCommand() {
  if (!Serial.available() || diagnostic) return;
  static String line;
  static bool tooLong = false;
  static uint32_t last = 0;
  if (millis() - last > 2000) { line = ""; tooLong = false; }
  for (int i = 0; Serial.available() && i < 512; ++i) {
    const char c = Serial.read();
    last = millis();
    if (c != '\n') {
      if (line.length() >= 6144) tooLong = true;
      else if (c != '\r') line += c;
      continue;
    }
    if (line == "INFO" && !tooLong) { logMemory("USB"); }
    else if (line == "CLEAR" && !tooLong && digitalRead(board::key) == LOW) {
      store.clear();
      Preferences options;
      if (options.begin("speaker", false)) { options.clear(); options.end(); }
      Serial.println("CLEARED");
      delay(150); ESP.restart();
    } else if (!tooLong && !waiting && !diagnostic && line.startsWith("{")) {
      DynamicJsonDocument data(7168);
      if (!deserializeJson(data, line) && validIdentity(data.as<JsonObjectConst>())) {
        WifiEntry list[4]{};
        const auto items = data["networks"].as<JsonArrayConst>();
        bool ok = items.isNull() || (readList(items, list) && saveNetworks(list, items.size()));
        data.remove("networks");
        String identity;
        serializeJson(data, identity);
        if (ok && store.putString("config", identity) == identity.length()) {
          Serial.println("SAVED"); delay(150); ESP.restart();
        }
      }
      Serial.println("INVALID");
    } else if (line.length()) Serial.println("INVALID");
    line = "";
    tooLong = false;
  }
}

void provision() {
  WiFi.disconnect();
  WiFi.mode(WIFI_AP);
  const uint32_t random = esp_random();
  char ssid[18], code[17];
  snprintf(ssid, sizeof(ssid), "Talos-%04X", unsigned(random & 0xffff));
  snprintf(code, sizeof(code), "%08x%08x", esp_random(), esp_random());
  if (!WiFi.softAP(ssid, code, 1, false, 1)) {
    message = "AP ERROR"; WiFi.mode(WIFI_OFF); return;
  }
  char nonce[17];
  snprintf(nonce, sizeof(nonce), "%08x%08x", esp_random(), esp_random());
  strlcpy(portalName, ssid, sizeof(portalName));
  strlcpy(portalCode, code, sizeof(portalCode));
  link = Link::Portal;
  WebServer server(80);
  bool done = false;
  server.on("/", HTTP_GET, [&]() {
    String html = F("<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width,initial-scale=1'>"
      "<title>Talos Wi-Fi</title><h2>Talos Wi-Fi</h2><p>上から優先。空欄で削除。既存のSSIDはパスワード空欄で維持。</p>"
      "<form method=post action=/save><input type=hidden name=nonce value='");
    html += nonce; html += "'>";
    for (int i = 0; i < 4; i++) {
      html += "<p>" + String(i + 1) + " <input name=s" + String(i) + " placeholder=SSID maxlength=32 value=\"" +
        escape(networks[i].ssid) + "\"><br><input type=password name=p" + String(i) +
        " maxlength=63 placeholder=Password autocomplete=new-password></p>";
    }
    html += "<button>保存して再起動</button></form>";
    server.sendHeader("Cache-Control", "no-store");
    server.sendHeader("Content-Security-Policy", "default-src 'none'; form-action 'self'; frame-ancestors 'none'");
    server.send(200, "text/html; charset=utf-8", html);
  });
  server.on("/save", HTTP_POST, [&]() {
    if (server.hostHeader() != "192.168.4.1" || server.arg("nonce") != nonce) return server.send(403, "text/plain", "Denied");
    WifiEntry list[4]{};
    int count = 0;
    for (int i = 0; i < 4; i++) {
      String name = server.arg("s" + String(i)), password = server.arg("p" + String(i));
      if (!name.length()) continue;
      for (auto& entry : networks) if (!password.length() && name == entry.ssid) password = entry.password;
      if (!validWifi(name.c_str(), password.c_str())) return server.send(400, "text/plain", "Invalid Wi-Fi");
      for (int j = 0; j < count; j++) if (name == list[j].ssid) return server.send(400, "text/plain", "Duplicate");
      strlcpy(list[count].ssid, name.c_str(), sizeof(list[count].ssid));
      strlcpy(list[count++].password, password.c_str(), sizeof(list[0].password));
    }
    if (!saveNetworks(list, count)) return server.send(500, "text/plain", "NVS error");
    server.send(200, "text/plain", "Saved. Restarting.");
    done = true;
  });
  server.begin();
  const auto start = millis();
  while (!done && !closePortal && millis() - start < 180000) {
    server.handleClient();
    delay(15);
  }
  if (done) delay(400);
  server.stop();
  WiFi.softAPdisconnect(true);
  memset(portalCode, 0, sizeof(portalCode));
  memset(portalName, 0, sizeof(portalName));
  link = Link::Offline;
  if (done) ESP.restart();
}

void scanNetworks() {
  WiFi.mode(WIFI_STA);
  int count = WiFi.scanNetworks(false, false, false, 200);
  Serial.printf("Wi-Fi scan: %d APs\n", count);
  WiFi.scanDelete();
  message = count >= 0 ? "SCAN OK" : "SCAN ERROR";
}

void bleTest() {
  if (ESP.getMaxAllocHeap() < 50000) { message = "BLE RAM LOW"; return; }
  BLEDevice::init("");
  auto* scan = BLEDevice::getScan();
  scan->setActiveScan(false);
  auto results = scan->start(2, false);
  Serial.printf("BLE scan: %d devices\n", results.getCount());
  scan->clearResults();
  BLEDevice::deinit(false);
  message = "BLE OK";
}
}
