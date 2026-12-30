#ifndef WEBHDC_CAST_STREAMER_H
#define WEBHDC_CAST_STREAMER_H

#include <atomic>
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <thread>

#include <multimedia/player_framework/native_avscreen_capture.h>
#include <multimedia/player_framework/native_avscreen_capture_base.h>
#include <multimedia/player_framework/native_avcodec_videoencoder.h>
#include <multimedia/player_framework/native_avcodec_base.h>
#include <multimedia/player_framework/native_avbuffer.h>
#include <multimedia/player_framework/native_avbuffer_info.h>
#include <multimedia/player_framework/native_avformat.h>

struct CastStatus {
    bool listening;
    bool streaming;
    uint32_t frames;
    uint64_t bytes;
    double fps;
    int32_t width;
    int32_t height;
    int32_t lastError;
};

// WebHDC Cast：AVScreenCapture（surface 输出）→ H.264 编码 → unix abstract socket `webhdc_cast`。
// 浏览器侧通过 hdc 的 `localabstract:webhdc_cast` forward 拿到裸字节流。
class CastStreamer {
public:
    static CastStreamer &instance();

    int start(int32_t width, int32_t height, int64_t bitrate, int32_t fps);
    void stop();
    CastStatus status();
    void onEncodedBuffer(OH_AVCodec *codec, uint32_t index, OH_AVBuffer *buffer);
    void markInterrupted(int32_t code);

private:
    CastStreamer() = default;
    ~CastStreamer();
    CastStreamer(const CastStreamer &) = delete;
    CastStreamer &operator=(const CastStreamer &) = delete;

    void acceptLoop();
    int setupPipelineLocked();
    void teardownPipelineLocked();
    int setupEncoderLocked(OHNativeWindow **windowOut);
    int setupCaptureLocked(OHNativeWindow *window);
    bool sendLocked(const uint8_t *data, size_t len);
    bool sendStreamHeaderLocked();

    std::atomic<bool> running_{false};
    std::atomic<bool> streaming_{false};
    std::atomic<uint64_t> frames_{0};
    std::atomic<uint64_t> bytes_{0};
    std::atomic<int32_t> lastError_{0};

    std::thread acceptThread_;
    int listenFd_ = -1;
    int clientFd_ = -1;
    std::mutex writeMutex_;
    std::mutex pipelineMutex_;
    std::mutex listenMutex_;

    OH_AVCodec *encoder_ = nullptr;
    OH_AVScreenCapture *capture_ = nullptr;
    OHNativeWindow *encoderWindow_ = nullptr;

    int32_t width_ = 720;
    int32_t height_ = 1280;
    int64_t bitrate_ = 6'000'000;
    int32_t fps_ = 30;

    // 瞬时 fps 统计（status() 里按 500ms 窗口计算）
    std::mutex statMutex_;
    uint64_t statFrames_ = 0;
    int64_t statTimeMs_ = 0;
    double statFps_ = 0;
};

#endif // WEBHDC_CAST_STREAMER_H
