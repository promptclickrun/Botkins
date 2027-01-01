#include <jni.h>
#include <neutts.h>
#include <string>
#include <vector>
#include <algorithm>
#include <cstdint>

struct Sink {
    JNIEnv *env;
    jobject module;
    jmethodID play;
};

static int output(const float *samples, size_t count, void *context) {
    auto &sink = *static_cast<Sink *>(context);
    auto env = sink.env;
    while (count) {
        jshort pcm[4096];
        int n = std::min<size_t>(4096, count);
        for (int i = 0; i < n; i++) pcm[i] = std::clamp(samples[i], -1.f, 1.f) * 32767;
        auto part = env->NewShortArray(n);
        if (!part) return 0;
        env->SetShortArrayRegion(part, 0, n, pcm);
        auto ok = env->CallBooleanMethod(sink.module, sink.play, part);
        env->DeleteLocalRef(part);
        if (env->ExceptionCheck() || !ok) return 0;
        samples += n;
        count -= n;
    }
    return 1;
}

extern "C" JNIEXPORT jboolean JNICALL
Java_app_botkins_audio_NeuModule_synthesize(JNIEnv *env, jobject self, jobjectArray args, jshortArray reference) {
    std::string values[6];
    if (env->GetArrayLength(args) != 6) return false;
    for (int i = 0; i < 6; i++) {
        auto bytes = static_cast<jbyteArray>(env->GetObjectArrayElement(args, i));
        values[i].resize(env->GetArrayLength(bytes));
        env->GetByteArrayRegion(bytes, 0, values[i].size(), reinterpret_cast<jbyte *>(values[i].data()));
        if (values[i].empty() || values[i].find('\0') != std::string::npos) return false;
    }
    auto &[dir, data, path, lang, words, text] = values;
    const char *endpoint = neutts_telemetry_url();
    if (!endpoint || *endpoint || neutts_telemetry_enabled()) return false;
    auto opts = neutts_options_default();
    opts.data_dir = data.c_str();
    opts.n_threads = 2;
    opts.telemetry = 0;
    opts.neural_engine = NEUTTS_NEURAL_ENGINE_OFF;
    neutts_model *model = nullptr;
    if (neutts_model_open((dir + "/neutts-backbone-q8_0.gguf").c_str(),
                          (dir + "/neutts-decoder-q8_0.gguf").c_str(), &opts, &model) != NEUTTS_OK) return false;
    auto status = NEUTTS_OK;
    if (reference) {
        const auto count = env->GetArrayLength(reference);
        if (count < 32000 || count > 320000) {
            neutts_model_close(model);
            return false;
        }
        std::vector<jshort> pcm(count);
        env->GetShortArrayRegion(reference, 0, pcm.size(), pcm.data());
        std::vector<float> audio;
        for (auto value : pcm) audio.push_back(value / 32768.f);
        status = neutts_voice_create(model, (dir + "/neutts-voice-encoder-q8_0.gguf").c_str(), audio.data(),
                                     audio.size(), 16000, words.c_str(), lang.c_str(), path.c_str());
    }
    neutts_voice *voice = nullptr;
    if (status == NEUTTS_OK) status = neutts_voice_open(model, path.c_str(), words.c_str(), lang.c_str(), &voice);
    if (status == NEUTTS_OK) {
        Sink sink{env, self, env->GetMethodID(env->GetObjectClass(self), "play", "([S)Z")};
        status = sink.play ? neutts_synthesize_stream(model, voice, text.c_str(), lang.c_str(), 0, output, &sink, nullptr) : NEUTTS_ERR_INVALID_ARG;
        neutts_voice_close(voice);
    }
    neutts_model_close(model);
    return status == NEUTTS_OK;
}
