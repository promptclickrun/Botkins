// Test double for the upstream C functions. It emits two short silent PCM chunks,
// verifies the privacy options and writes no reference audio to disk.
#include <neutts.h>
#include <chrono>
#include <fstream>
#include <thread>
int neutts_telemetry_enabled() { return 0; }
const char* neutts_telemetry_url() {
#ifdef TEST_REPORTING_ENDPOINT
    return "https://example.invalid";
#else
    return "";
#endif
}
neutts_options neutts_options_default() { return {}; }
neutts_status neutts_model_open(const char*, const char*, const neutts_options* opt, neutts_model**) {
    return opt->telemetry || !opt->data_dir ? NEUTTS_ERR_INVALID_ARG : NEUTTS_OK;
}
void neutts_model_close(neutts_model*) {}
neutts_status neutts_voice_create(neutts_model*, const char*, const float*, size_t, int, const char*, const char*, const char* path) {
    std::ofstream(path) << "synthetic-embedding";
    return NEUTTS_OK;
}
neutts_status neutts_voice_open(neutts_model*, const char*, const char*, const char*, neutts_voice**) { return NEUTTS_OK; }
void neutts_voice_close(neutts_voice*) {}
neutts_status neutts_synthesize_stream(neutts_model*, const neutts_voice*, const char*, const char*, uint64_t,
                                        neutts_audio_callback cb, void* state, neutts_audio** audio) {
    if (audio) return NEUTTS_ERR_INVALID_ARG;
    const float samples[1200] = {};
    if (cb(samples, 1200, state)) {
        std::this_thread::sleep_for(std::chrono::milliseconds(350));
        cb(samples, 1200, state);
    }
    return NEUTTS_OK;
}
