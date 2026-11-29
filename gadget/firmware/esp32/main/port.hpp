// What every ESP32 board shares: NVS storage, Wi-Fi as a station, the USB console.
#pragma once
#include <atomic>
#include <mutex>
#include <string>

#include "botkins/gadget.hpp"
#include "nvs.h"

namespace port {

/** The core's few named values, as blobs in the NVS namespace "botkins". */
class NvsStorage : public botkins::Storage {
 public:
  bool begin();
  bool load(const char* name, std::string& value) override;
  void save(const char* name, const std::string& value) override;
  void erase(const char* name) override;

 private:
  std::mutex mutex_;
  nvs_handle_t handle_ = 0;
  bool open_ = false;
};

/** Reads the Wi-Fi network an earlier firmware saved (NVS namespace "hgadget"), read-only. */
bool earlier_wifi(std::string& ssid, std::string& password);

/** Wi-Fi as a station: "off", "joining", "on" or "failed", and it rejoins by itself. */
class WifiNetwork : public botkins::Network {
 public:
  /** Starts the driver with no network (the radio is on: the chip's random numbers are true ones from here). */
  bool begin();
  void join(const std::string& ssid, const std::string& password) override;
  const char* state() override;
  std::string address() override;
  /** The access point's RSSI in dBm while on the network; 0 otherwise. */
  int signal() override;
  /** The network the address came from, while on one. */
  std::string joined_ssid() override;
  bool start_scan() override;
  bool scanning() override;
  std::vector<botkins::ScannedNetwork> scan_results(uint32_t* generation = nullptr) override;

 private:
  static void on_event(void* self, const char* base, int32_t id, void* data);
  void retry_later();
  bool begin_scan_now(int* err_out = nullptr);
  std::mutex mutex_;
  std::string ssid_, password_;
  std::string connected_;  // the network the station last connected to, from its "connected" event
  std::atomic<int> state_{0};  // 0 off, 1 joining, 2 on, 3 failed
  std::atomic<bool> scanning_{false};
  std::atomic<bool> scan_pending_{false};
  std::atomic<bool> resume_after_scan_{false};
  std::vector<botkins::ScannedNetwork> scanned_;
  uint32_t scan_gen_ = 0;
  std::string address_;
  int failures_ = 0;
  void* timer_ = nullptr;
};

/** Reads lines from the USB-Serial-JTAG port, hands each to `gadget.console()` and prints the answer. */
void start_console(botkins::Gadget& gadget);

/** Free internal heap and PSRAM, now, the least since `heap reset` and the least since boot, as one log line. */
void log_heap(const char* when);
/** The console's `tasks`: each task's least stack left since it started, and whether its stack is internal RAM or PSRAM. */
void log_tasks();
/** The console's `heap tasks`: each task's internal RAM, now and the most since it started; only in a build with CONFIG_HEAP_TASK_TRACKING. */
void log_heap_tasks();
/** The console's `heap reset`: the least free memory counts again from now (the least since boot is kept). */
void heap_reset();
/** The least free memory with `caps` (MALLOC_CAP_INTERNAL or MALLOC_CAP_SPIRAM) since boot. */
size_t least_since_boot(uint32_t caps);

/** The console's `socket <url> [subprotocol|-] [first message]`: opens a WebSocket there on a thread of its own and logs how each step went (websocket.cpp). */
void probe_socket(const std::string& args);

}  // namespace port
