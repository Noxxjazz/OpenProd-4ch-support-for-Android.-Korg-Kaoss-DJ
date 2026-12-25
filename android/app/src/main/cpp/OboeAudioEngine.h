#pragma once

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <vector>
#include <oboe/Oboe.h>

struct AudioEngineStatus {
    bool running = false;
    int32_t deviceId = 0;
    int32_t channels = 0;
    int32_t sampleRate = 0;
    int32_t requestedSampleRate = 48000;
    std::string api = "None";
    std::string sharingMode = "Shared";
    std::string performanceMode = "LowLatency";
    int32_t framesPerBurst = 0;
    int32_t bufferSizeFrames = 0;
    int32_t ringFillFrames = 0;
    int32_t ringCapacityFrames = 0;
    int32_t xRuns = 0;
    double latencyMs = 0.0;
    std::string lastError;
};

class OboeAudioEngine : public oboe::AudioStreamDataCallback,
                        public oboe::AudioStreamErrorCallback {
public:
    static constexpr int32_t kChannels = 4;
    static constexpr int32_t kRingCapacityFrames = 32768; // power of 2 (~682 ms @ 48 kHz)
    static constexpr int32_t kRingMask = kRingCapacityFrames - 1;

    OboeAudioEngine();
    ~OboeAudioEngine() override;

    bool start(int32_t deviceId, int32_t sampleRate, bool tryExclusive, int32_t targetLatencyMs);
    void stop();
    void setActive(bool active);
    void pushInterleaved(const float* data, int32_t frames);
    void triggerTestTone(int32_t pair); // 0 = Ch 0-1 (Master), 1 = Ch 2-3 (Headphones)
    AudioEngineStatus getStatus() const;

    void setErrorListener(std::function<void(const std::string&)> cb) {
        std::lock_guard<std::mutex> lock(errCbMutex_);
        errorListener_ = std::move(cb);
    }

    // oboe::AudioStreamDataCallback
    oboe::DataCallbackResult onAudioReady(
        oboe::AudioStream* audioStream,
        void* audioData,
        int32_t numFrames) override;

    // oboe::AudioStreamErrorCallback
    void onErrorAfterClose(oboe::AudioStream* audioStream, oboe::Result error) override;

private:
    bool openStreamLocked(int32_t deviceId, int32_t sampleRate, bool tryExclusive);
    void updateLatencyLocked();

    mutable std::mutex streamMutex_;
    std::shared_ptr<oboe::AudioStream> stream_;

    mutable std::mutex errCbMutex_;
    std::function<void(const std::string&)> errorListener_;

    // Lock-free SPSC ring buffer (producer: WebView audio thread, consumer: Oboe callback).
    std::vector<float> ring_;
    std::atomic<uint64_t> writeFrames_{0};
    std::atomic<uint64_t> readFrames_{0};
    std::atomic<bool> priming_{true};
    std::atomic<bool> active_{false};
    std::atomic<int32_t> targetPrefillFrames_{2400}; // 50 ms default @ 48 kHz
    std::atomic<int32_t> highWaterFrames_{9600};     // 200 ms soft cap
    std::atomic<int32_t> xRuns_{0};

    // Built-in test tone generator (3 short 660 Hz beeps on Master or Headphones pair).
    std::atomic<int32_t> tonePair_{-1};
    std::atomic<int32_t> toneSamplesLeft_{0};
    int32_t toneTotalSamples_ = 48000;
    double tonePhase_ = 0.0;

    // Status snapshot fields protected by streamMutex_.
    int32_t requestedDeviceId_ = 0;
    int32_t requestedSampleRate_ = 48000;
    int32_t actualDeviceId_ = 0;
    int32_t actualChannels_ = 0;
    int32_t actualSampleRate_ = 0;
    int32_t framesPerBurst_ = 0;
    int32_t bufferSizeFrames_ = 0;
    double latencyMs_ = 0.0;
    std::string apiName_ = "None";
    std::string sharingModeName_ = "Shared";
    std::string perfModeName_ = "LowLatency";
    std::string lastError_;
    bool running_ = false;
};
