// Local pipe adapter. stdin: operation, language and reference transcript (UTF-8
// lines), then either 16 kHz PCM16 or a short line of prose. stdout: PCM16 only.
#include <neutts.h>
#include <algorithm>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <iostream>
#include <string>
#include <vector>
#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

static int play(const float* samples, size_t n, void*) {
    int16_t pcm[2048];
    while (n) {
        size_t size = std::min<size_t>(n, 2048);
        for (size_t i = 0; i < size; ++i)
            pcm[i] = static_cast<int16_t>(std::clamp(samples[i], -1.f, 1.f) * 32767);
        if (std::fwrite(pcm, sizeof(*pcm), size, stdout) != size || std::fflush(stdout)) return 0;
        n -= size;
        samples += size;
    }
    return 1;
}

int main(int argc, char** argv) {
#ifdef _WIN32
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    if (argc != 3) return 2;
    std::string op, lang, transcript, text;
    if (!std::getline(std::cin, op) || !std::getline(std::cin, lang) || !std::getline(std::cin, transcript)
        || lang.size() != 2 || transcript.empty() || transcript.size() > 4096) return 2;
    const char *endpoint = neutts_telemetry_url();
    if (!endpoint || *endpoint || neutts_telemetry_enabled()) return 4;
    auto options = neutts_options_default();
    options.telemetry = 0;
    options.data_dir = argv[2];
    options.n_threads = 2;
    options.neural_engine = NEUTTS_NEURAL_ENGINE_OFF;
    neutts_model* model = nullptr;
    if (neutts_model_open("neutts-backbone-q8_0.gguf", "neutts-decoder-q8_0.gguf", &options, &model) != NEUTTS_OK) return 3;
    int status = NEUTTS_ERR_INVALID_ARG;
    if (op == "create") {
        std::vector<float> audio;
        int16_t sample;
        while (audio.size() <= 16000 * 20 && std::cin.read(reinterpret_cast<char*>(&sample), sizeof(sample)))
            audio.push_back(sample / 32768.f);
        if (std::cin.gcount() == 0 && audio.size() >= 16000 * 2 && audio.size() <= 16000 * 20)
            status = neutts_voice_create(model, "neutts-voice-encoder-q8_0.gguf", audio.data(), audio.size(), 16000,
                                         transcript.c_str(), lang.c_str(), argv[1]);
    } else if (op == "speak" && std::getline(std::cin, text) && !text.empty() && text.size() <= 1500) {
        neutts_voice* voice = nullptr;
        status = neutts_voice_open(model, argv[1], transcript.c_str(), lang.c_str(), &voice);
        if (status == NEUTTS_OK) {
            status = neutts_synthesize_stream(model, voice, text.c_str(), lang.c_str(), 0, play, nullptr, nullptr);
            neutts_voice_close(voice);
        }
    }
    neutts_model_close(model);
    return status;
}
