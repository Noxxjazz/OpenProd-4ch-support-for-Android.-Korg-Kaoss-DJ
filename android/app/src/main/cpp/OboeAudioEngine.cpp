#include "OboeAudioEngine.h"

#include <algorithm>
#include <cmath>
#include <cstring>
#include <android/log.h>

#define LOG_TAG "OpenProdOboe"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace {
constexpr double kTwoPi = 6.28318530717958647692;

const char* apiToString(oboe::AudioApi api) {
    switch (api) {
        case oboe::AudioApi::AAudio: return "AAudio";
        case oboe::AudioApi::OpenSLES: return "OpenSLES";
        default: return "Unspecified";
    }
}

const char* sharingToString(oboe::SharingMode mode) {
    switch (mode) {
        case oboe::SharingMode::Exclusive: return "Exclusive";
        case oboe::SharingMode::Shared: return "Shared";
        default: return "Unknown";
    }
}

const char* perfToString(oboe::PerformanceMode mode) {
    switch (mode) {
        case oboe::PerformanceMode::LowLatency: return "LowLatency";
        case oboe::PerformanceMode::PowerSaving: return "PowerSaving";
        case oboe::PerformanceMode::None: return "None";
        default: return "Unknown";
    }
}
} // namespace

OboeAudioEngine::OboeAudioEngine()
    : ring_(static_cast<size_t>(kRingCapacityFrames) * kChannels, 0.0f) {}

OboeAudioEngine::~OboeAudioEngine() {
    stop();
}

bool OboeAudioEngine::openStreamLocked(int32_t deviceId, int32_t sampleRate, bool tryExclusive) {
    auto tryOpen = [&](oboe::SharingMode sharing) -> oboe::Result {
        oboe::AudioStreamBuilder builder;
        builder.setDirection(oboe::Direction::Output)
               ->setPerformanceMode(oboe::PerformanceMode::LowLatency)
               ->setSharingMode(sharing)
               ->setFormat(oboe::AudioFormat::Float)
               ->setChannelCount(kChannels)
               ->setSampleRate(sampleRate > 0 ? sampleRate : 48000)
               ->setUsage(oboe::Usage::Media)
               ->setContentType(oboe::ContentType::Music)
               ->setDataCallback(this)
               ->setErrorCallback(this);
        if (deviceId > 0) {
            builder.setDeviceId(deviceId);
        }
        return builder.openStream(stream_);
    };

    oboe::Result res = tryOpen(tryExclusive ? oboe::SharingMode::Exclusive : oboe::SharingMode::Shared);
    if (res != oboe::Result::OK && tryExclusive) {
        LOGI("Exclusive open failed (%s); falling back to Shared", oboe::convertToText(res));
        stream_.reset();
        res = tryOpen(oboe::SharingMode::Shared);
    }
    if (res != oboe::Result::OK || !stream_) {
        lastError_ = std::string("Oboe open failed: ") + oboe::convertToText(res);
        LOGE("%s", lastError_.c_str());
        stream_.reset();
        return false;
    }

    // Double-burst buffer minimizes dropouts on USB HALs without adding runaway latency.
    int32_t burst = std::max(64, stream_->getFramesPerBurst());
    stream_->setBufferSizeInFrames(std::min(burst * 2, stream_->getBufferCapacityInFrames()));

    actualDeviceId_ = stream_->getDeviceId();
    actualChannels_ = stream_->getChannelCount();
    actualSampleRate_ = stream_->getSampleRate();
    framesPerBurst_ = stream_->getFramesPerBurst();
    bufferSizeFrames_ = stream_->getBufferSizeInFrames();
    apiName_ = apiToString(stream_->getAudioApi());
    sharingModeName_ = sharingToString(stream_->getSharingMode());
    perfModeName_ = perfToString(stream_->getPerformanceMode());
    updateLatencyLocked();
    return true;
}

void OboeAudioEngine::updateLatencyLocked() {
    if (!stream_) {
        latencyMs_ = 0.0;
        return;
    }
    auto res = stream_->calculateLatencyMillis();
    if (res) {
        latencyMs_ = res.value();
    } else if (actualSampleRate_ > 0) {
        latencyMs_ = (static_cast<double>(bufferSizeFrames_) * 1000.0) / actualSampleRate_;
    }
}

bool OboeAudioEngine::start(int32_t deviceId, int32_t sampleRate, bool tryExclusive, int32_t targetLatencyMs) {
    stop();

    std::lock_guard<std::mutex> lock(streamMutex_);
    requestedDeviceId_ = deviceId;
    requestedSampleRate_ = sampleRate > 0 ? sampleRate : 48000;
    lastError_.clear();
    xRuns_.store(0, std::memory_order_relaxed);
    writeFrames_.store(0, std::memory_order_relaxed);
    readFrames_.store(0, std::memory_order_relaxed);
    priming_.store(true, std::memory_order_release);

    if (!openStreamLocked(deviceId, requestedSampleRate_, tryExclusive)) {
        running_ = false;
        return false;
    }

    int32_t sr = actualSampleRate_ > 0 ? actualSampleRate_ : 48000;
    int32_t prefill = std::clamp((sr * std::max(20, targetLatencyMs)) / 1000, framesPerBurst_, kRingCapacityFrames / 2);
    targetPrefillFrames_.store(prefill, std::memory_order_relaxed);
    highWaterFrames_.store(std::min(kRingCapacityFrames - 1024, prefill * 4), std::memory_order_relaxed);
    toneTotalSamples_ = sr;

    oboe::Result res = stream_->requestStart();
    if (res != oboe::Result::OK) {
        lastError_ = std::string("Oboe start failed: ") + oboe::convertToText(res);
        LOGE("%s", lastError_.c_str());
        stream_->close();
        stream_.reset();
        running_ = false;
        return false;
    }

    running_ = true;
    LOGI("Started Oboe 4ch: dev=%d ch=%d sr=%d api=%s sharing=%s burst=%d buf=%d prefill=%d",
         actualDeviceId_, actualChannels_, actualSampleRate_,
         apiName_.c_str(), sharingModeName_.c_str(),
         framesPerBurst_, bufferSizeFrames_, prefill);
    return true;
}

void OboeAudioEngine::stop() {
    std::lock_guard<std::mutex> lock(streamMutex_);
    running_ = false;
    if (stream_) {
        stream_->requestStop();
        stream_->close();
        stream_.reset();
    }
    writeFrames_.store(0, std::memory_order_relaxed);
    readFrames_.store(0, std::memory_order_relaxed);
    priming_.store(true, std::memory_order_release);
}

void OboeAudioEngine::setActive(bool active) {
    active_.store(active, std::memory_order_release);
    if (!active) {
        priming_.store(true, std::memory_order_release);
    }
}

void OboeAudioEngine::pushInterleaved(const float* data, int32_t frames) {
    if (!data || frames <= 0) return;
    uint64_t w = writeFrames_.load(std::memory_order_relaxed);
    uint64_t r = readFrames_.load(std::memory_order_acquire);
    uint64_t used = w >= r ? (w - r) : 0;
    if (used >= static_cast<uint64_t>(kRingCapacityFrames)) return;

    int32_t space = kRingCapacityFrames - static_cast<int32_t>(used);
    int32_t take = std::min(frames, space);
    int32_t writeIdx = static_cast<int32_t>(w & kRingMask);
    int32_t firstPart = std::min(take, kRingCapacityFrames - writeIdx);
    int32_t secondPart = take - firstPart;

    std::memcpy(&ring_[static_cast<size_t>(writeIdx) * kChannels],
                data,
                static_cast<size_t>(firstPart) * kChannels * sizeof(float));
    if (secondPart > 0) {
        std::memcpy(&ring_[0],
                    data + static_cast<size_t>(firstPart) * kChannels,
                    static_cast<size_t>(secondPart) * kChannels * sizeof(float));
    }

    writeFrames_.store(w + static_cast<uint64_t>(take), std::memory_order_release);
}

void OboeAudioEngine::triggerTestTone(int32_t pair) {
    if (pair < 0 || pair > 1) return;
    tonePhase_ = 0.0;
    tonePair_.store(pair, std::memory_order_relaxed);
    toneSamplesLeft_.store(toneTotalSamples_, std::memory_order_release);
}

oboe::DataCallbackResult OboeAudioEngine::onAudioReady(
    oboe::AudioStream* audioStream,
    void* audioData,
    int32_t numFrames) {
    auto* out = static_cast<float*>(audioData);
    int32_t ch = audioStream->getChannelCount();
    int32_t totalFloats = numFrames * ch;

    uint64_t w = writeFrames_.load(std::memory_order_acquire);
    uint64_t r = readFrames_.load(std::memory_order_relaxed);
    int64_t avail = static_cast<int64_t>(w - r);

    // Consumer-side drift trim if WebView burst pushes too far ahead.
    int32_t highWater = highWaterFrames_.load(std::memory_order_relaxed);
    int32_t prefill = targetPrefillFrames_.load(std::memory_order_relaxed);
    if (avail > highWater) {
        uint64_t drop = static_cast<uint64_t>(avail - prefill);
        r += drop;
        avail = prefill;
        readFrames_.store(r, std::memory_order_release);
    }

    bool priming = priming_.load(std::memory_order_relaxed);
    if (priming) {
        if (avail >= prefill) {
            priming_.store(false, std::memory_order_release);
            priming = false;
        }
    }

    if (!priming && active_.load(std::memory_order_relaxed) && avail > 0) {
        int32_t copyFrames = static_cast<int32_t>(std::min<int64_t>(numFrames, avail));
        if (ch == kChannels) {
            int32_t readIdx = static_cast<int32_t>(r & kRingMask);
            int32_t firstPart = std::min(copyFrames, kRingCapacityFrames - readIdx);
            int32_t secondPart = copyFrames - firstPart;
            std::memcpy(out,
                        &ring_[static_cast<size_t>(readIdx) * kChannels],
                        static_cast<size_t>(firstPart) * kChannels * sizeof(float));
            if (secondPart > 0) {
                std::memcpy(out + static_cast<size_t>(firstPart) * kChannels,
                            &ring_[0],
                            static_cast<size_t>(secondPart) * kChannels * sizeof(float));
            }
        } else {
            for (int32_t n = 0; n < copyFrames; n++) {
                int32_t readIdx = static_cast<int32_t>((r + n) & kRingMask);
                for (int32_t c = 0; c < ch; c++) {
                    out[n * ch + c] = c < kChannels ? ring_[static_cast<size_t>(readIdx) * kChannels + c] : 0.0f;
                }
            }
        }
        r += static_cast<uint64_t>(copyFrames);
        readFrames_.store(r, std::memory_order_release);

        if (copyFrames < numFrames) {
            std::memset(out + copyFrames * ch, 0, static_cast<size_t>(numFrames - copyFrames) * ch * sizeof(float));
            xRuns_.fetch_add(1, std::memory_order_relaxed);
            priming_.store(true, std::memory_order_release);
        }
    } else {
        std::memset(out, 0, static_cast<size_t>(totalFloats) * sizeof(float));
        if (!priming && active_.load(std::memory_order_relaxed)) {
            xRuns_.fetch_add(1, std::memory_order_relaxed);
            priming_.store(true, std::memory_order_release);
        }
    }

    // Mix optional native test beep (3 short 660 Hz pulses on Ch 0-1 or Ch 2-3).
    int32_t left = toneSamplesLeft_.load(std::memory_order_relaxed);
    if (left > 0) {
        int32_t pair = tonePair_.load(std::memory_order_relaxed);
        int32_t c0 = pair * 2;
        int32_t c1 = c0 + 1;
        double sr = audioStream->getSampleRate() > 0 ? audioStream->getSampleRate() : 48000.0;
        double inc = (kTwoPi * 660.0) / sr;
        int32_t total = toneTotalSamples_;
        for (int32_t n = 0; n < numFrames && left > 0; n++, left--) {
            int32_t elapsed = total - left;
            double posInBeep = std::fmod(static_cast<double>(elapsed) / sr, 0.30);
            float env = 0.0f;
            if (posInBeep < 0.14) {
                env = static_cast<float>(std::min(1.0, posInBeep / 0.008) * std::min(1.0, (0.14 - posInBeep) / 0.012));
            }
            float s = static_cast<float>(std::sin(tonePhase_)) * 0.25f * env;
            tonePhase_ += inc;
            if (tonePhase_ >= kTwoPi) tonePhase_ -= kTwoPi;
            if (c0 < ch) out[n * ch + c0] += s;
            if (c1 < ch) out[n * ch + c1] += s;
        }
        toneSamplesLeft_.store(left, std::memory_order_release);
    }

    return oboe::DataCallbackResult::Continue;
}

void OboeAudioEngine::onErrorAfterClose(oboe::AudioStream* audioStream, oboe::Result error) {
    std::string msg = std::string("Stream closed: ") + oboe::convertToText(error);
    LOGE("%s", msg.c_str());
    {
        std::lock_guard<std::mutex> lock(streamMutex_);
        running_ = false;
        lastError_ = msg;
    }
    std::function<void(const std::string&)> cb;
    {
        std::lock_guard<std::mutex> lock(errCbMutex_);
        cb = errorListener_;
    }
    if (cb) cb(msg);
}

AudioEngineStatus OboeAudioEngine::getStatus() const {
    AudioEngineStatus st;
    std::lock_guard<std::mutex> lock(streamMutex_);
    st.running = running_;
    st.deviceId = actualDeviceId_;
    st.channels = actualChannels_;
    st.sampleRate = actualSampleRate_;
    st.requestedSampleRate = requestedSampleRate_;
    st.api = apiName_;
    st.sharingMode = sharingModeName_;
    st.performanceMode = perfModeName_;
    st.framesPerBurst = framesPerBurst_;
    st.bufferSizeFrames = bufferSizeFrames_;
    uint64_t w = writeFrames_.load(std::memory_order_acquire);
    uint64_t r = readFrames_.load(std::memory_order_acquire);
    st.ringFillFrames = w >= r ? static_cast<int32_t>(w - r) : 0;
    st.ringCapacityFrames = kRingCapacityFrames;
    st.xRuns = xRuns_.load(std::memory_order_relaxed);
    if (stream_) {
        auto lat = stream_->calculateLatencyMillis();
        st.latencyMs = lat ? lat.value() : latencyMs_;
    } else {
        st.latencyMs = latencyMs_;
    }
    st.lastError = lastError_;
    return st;
}
