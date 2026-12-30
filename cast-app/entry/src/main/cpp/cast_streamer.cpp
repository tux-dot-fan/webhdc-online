#include "cast_streamer.h"

#include <cerrno>
#include <chrono>
#include <cstring>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

#include <hilog/log.h>

#undef LOG_TAG
#define LOG_TAG "WebHDCCast"
#define LOGI(...) OH_LOG_Print(LOG_APP, LOG_INFO, 0x5748, LOG_TAG, __VA_ARGS__)
#define LOGE(...) OH_LOG_Print(LOG_APP, LOG_ERROR, 0x5748, LOG_TAG, __VA_ARGS__)

namespace {
constexpr const char *kSocketName = "webhdc_cast";
constexpr uint8_t kMagic[4] = {'W', 'H', 'D', 'C'};
constexpr uint8_t kProtocolVersion = 1;
constexpr uint8_t kCodecH264 = 0;
constexpr uint8_t kFlagCodecData = 0x01; // SPS/PPS 等配置
constexpr uint8_t kFlagKeyFrame = 0x02;

int64_t nowMs()
{
    using namespace std::chrono;
    return duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count();
}

void putU32BE(uint8_t *p, uint32_t v)
{
    p[0] = static_cast<uint8_t>((v >> 24) & 0xFF);
    p[1] = static_cast<uint8_t>((v >> 16) & 0xFF);
    p[2] = static_cast<uint8_t>((v >> 8) & 0xFF);
    p[3] = static_cast<uint8_t>(v & 0xFF);
}

void putU64BE(uint8_t *p, uint64_t v)
{
    for (int i = 0; i < 8; ++i) {
        p[i] = static_cast<uint8_t>((v >> (56 - 8 * i)) & 0xFF);
    }
}

// ---- encoder callbacks ----
void OnEncError(OH_AVCodec *, int32_t errorCode, void *userData)
{
    LOGE("encoder error: %{public}d", errorCode);
    if (userData != nullptr) {
        static_cast<CastStreamer *>(userData)->markInterrupted(errorCode);
    }
}

void OnStreamChanged(OH_AVCodec *, OH_AVFormat *, void *) {}

void OnNeedInputBuffer(OH_AVCodec *, uint32_t, OH_AVBuffer *, void *)
{
    // Surface 模式输入，不需要主动送帧
}

void OnNewOutputBuffer(OH_AVCodec *codec, uint32_t index, OH_AVBuffer *buffer, void *userData)
{
    if (userData != nullptr) {
        static_cast<CastStreamer *>(userData)->onEncodedBuffer(codec, index, buffer);
    }
}

// ---- screen capture callbacks ----
void OnCaptureStateChange(OH_AVScreenCapture *, OH_AVScreenCaptureStateCode stateCode, void *userData)
{
    LOGI("capture state: %{public}d", static_cast<int32_t>(stateCode));
    if (userData == nullptr) {
        return;
    }
    auto *self = static_cast<CastStreamer *>(userData);
    switch (stateCode) {
        case OH_SCREEN_CAPTURE_STATE_STARTED:
            break;
        case OH_SCREEN_CAPTURE_STATE_CANCELED:
            self->markInterrupted(1001); // 用户取消授权
            break;
        case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_USER:
            self->markInterrupted(1002);
            break;
        case OH_SCREEN_CAPTURE_STATE_INTERRUPTED_BY_OTHER:
            self->markInterrupted(1003);
            break;
        case OH_SCREEN_CAPTURE_STATE_STOPPED_BY_CALL:
            self->markInterrupted(1004);
            break;
        default:
            break;
    }
}

void OnCaptureError(OH_AVScreenCapture *, int32_t errorCode, void *userData)
{
    LOGE("capture error: %{public}d", errorCode);
    if (userData != nullptr) {
        static_cast<CastStreamer *>(userData)->markInterrupted(errorCode);
    }
}
} // namespace

CastStreamer &CastStreamer::instance()
{
    static CastStreamer s;
    return s;
}

CastStreamer::~CastStreamer()
{
    stop();
}

void CastStreamer::markInterrupted(int32_t code)
{
    lastError_.store(code);
    streaming_.store(false);
}

int CastStreamer::start(int32_t width, int32_t height, int64_t bitrate, int32_t fps)
{
    bool expected = false;
    if (!running_.compare_exchange_strong(expected, true)) {
        LOGI("already listening");
        return 0;
    }
    width_ = width > 0 ? width : 720;
    height_ = height > 0 ? height : 1280;
    bitrate_ = bitrate > 0 ? bitrate : 6'000'000;
    fps_ = fps > 0 ? fps : 30;
    lastError_.store(0);
    frames_.store(0);
    bytes_.store(0);
    LOGI("start listening %{public}dx%{public}d bitrate=%{public}lld fps=%{public}d socket=localabstract:%{public}s",
         width_, height_, static_cast<long long>(bitrate_), fps_, kSocketName);
    acceptThread_ = std::thread([this]() { acceptLoop(); });
    return 0;
}

void CastStreamer::stop()
{
    if (!running_.exchange(false)) {
        return;
    }
    LOGI("stop");
    {
        std::lock_guard<std::mutex> lock(writeMutex_);
        if (clientFd_ >= 0) {
            ::shutdown(clientFd_, SHUT_RDWR);
        }
    }
    {
        std::lock_guard<std::mutex> lock(listenMutex_);
        if (listenFd_ >= 0) {
            ::shutdown(listenFd_, SHUT_RDWR);
        }
    }
    if (acceptThread_.joinable()) {
        acceptThread_.join();
    }
    {
        std::lock_guard<std::mutex> lock(pipelineMutex_);
        teardownPipelineLocked();
    }
    {
        std::lock_guard<std::mutex> lock(writeMutex_);
        if (clientFd_ >= 0) {
            ::close(clientFd_);
            clientFd_ = -1;
        }
    }
    streaming_.store(false);
}

CastStatus CastStreamer::status()
{
    CastStatus st{};
    st.listening = running_.load();
    st.streaming = streaming_.load();
    const uint64_t frames = frames_.load();
    st.frames = static_cast<uint32_t>(frames);
    st.bytes = bytes_.load();
    st.width = width_;
    st.height = height_;
    st.lastError = lastError_.load();

    std::lock_guard<std::mutex> lock(statMutex_);
    const int64_t now = nowMs();
    if (statTimeMs_ == 0) {
        statTimeMs_ = now;
        statFrames_ = frames;
        statFps_ = 0;
    } else if (now - statTimeMs_ >= 500) {
        statFps_ = static_cast<double>(frames - statFrames_) * 1000.0 / static_cast<double>(now - statTimeMs_);
        statTimeMs_ = now;
        statFrames_ = frames;
    }
    st.fps = st.streaming ? statFps_ : 0.0;
    return st;
}

void CastStreamer::acceptLoop()
{
    int fd = ::socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
    if (fd < 0) {
        LOGE("socket() failed: %{public}d", errno);
        lastError_.store(10);
        running_.store(false);
        return;
    }
    sockaddr_un addr{};
    addr.sun_family = AF_UNIX;
    addr.sun_path[0] = '\0';
    const size_t nameLen = std::strlen(kSocketName);
    std::memcpy(addr.sun_path + 1, kSocketName, nameLen);
    const socklen_t addrLen = static_cast<socklen_t>(offsetof(sockaddr_un, sun_path) + 1 + nameLen);
    if (::bind(fd, reinterpret_cast<sockaddr *>(&addr), addrLen) < 0) {
        LOGE("bind() failed: %{public}d", errno);
        ::close(fd);
        lastError_.store(11);
        running_.store(false);
        return;
    }
    if (::listen(fd, 2) < 0) {
        LOGE("listen() failed: %{public}d", errno);
        ::close(fd);
        lastError_.store(12);
        running_.store(false);
        return;
    }
    {
        std::lock_guard<std::mutex> lock(listenMutex_);
        listenFd_ = fd;
    }

    while (running_.load()) {
        int cfd = ::accept(fd, nullptr, nullptr);
        if (cfd < 0) {
            if (running_.load() && errno != EINTR) {
                LOGE("accept() failed: %{public}d", errno);
            }
            continue;
        }
        // 只保留最新的客户端
        {
            std::lock_guard<std::mutex> lock(pipelineMutex_);
            teardownPipelineLocked();
        }
        {
            std::lock_guard<std::mutex> lock(writeMutex_);
            if (clientFd_ >= 0) {
                ::close(clientFd_);
            }
            clientFd_ = cfd;
        }
        // 设置发送超时，避免慢客户端把编码线程卡死
        timeval tv{};
        tv.tv_sec = 0;
        tv.tv_usec = 500 * 1000;
        ::setsockopt(cfd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv));

        LOGI("client connected");
        lastError_.store(0);
        bool ok = sendStreamHeaderLocked();
        int rc = ok ? 0 : -1;
        if (ok) {
            std::lock_guard<std::mutex> lock(pipelineMutex_);
            rc = setupPipelineLocked();
        }
        if (rc != 0) {
            LOGE("pipeline setup failed: %{public}d", rc);
            if (lastError_.load() == 0) {
                lastError_.store(rc);
            }
            std::lock_guard<std::mutex> lock(writeMutex_);
            ::close(clientFd_);
            clientFd_ = -1;
            continue;
        }
        streaming_.store(true);

        // 等待客户端断开
        while (running_.load() && streaming_.load()) {
            uint8_t probe = 0;
            ssize_t r = ::recv(cfd, &probe, 1, MSG_PEEK | MSG_DONTWAIT);
            if (r == 0) {
                LOGI("client closed");
                break;
            }
            if (r < 0 && errno != EAGAIN && errno != EWOULDBLOCK && errno != EINTR) {
                LOGI("recv() error: %{public}d", errno);
                break;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(80));
        }
        streaming_.store(false);
        {
            std::lock_guard<std::mutex> lock(pipelineMutex_);
            teardownPipelineLocked();
        }
        {
            std::lock_guard<std::mutex> lock(writeMutex_);
            if (clientFd_ == cfd) {
                ::close(clientFd_);
                clientFd_ = -1;
            }
        }
        LOGI("client session ended");
    }

    {
        std::lock_guard<std::mutex> lock(listenMutex_);
        if (listenFd_ >= 0) {
            ::close(listenFd_);
            listenFd_ = -1;
        }
    }
    running_.store(false);
}

int CastStreamer::setupPipelineLocked()
{
    if (encoder_ != nullptr || capture_ != nullptr) {
        teardownPipelineLocked();
    }
    OHNativeWindow *window = nullptr;
    int rc = setupEncoderLocked(&window);
    if (rc != 0) {
        return rc;
    }
    return setupCaptureLocked(window);
}

void CastStreamer::teardownPipelineLocked()
{
    streaming_.store(false);
    if (capture_ != nullptr) {
        OH_AVScreenCapture_StopScreenCapture(capture_);
        OH_AVScreenCapture_Release(capture_);
        capture_ = nullptr;
    }
    if (encoder_ != nullptr) {
        OH_VideoEncoder_Stop(encoder_);
        OH_VideoEncoder_Destroy(encoder_);
        encoder_ = nullptr;
    }
    encoderWindow_ = nullptr;
}

int CastStreamer::setupEncoderLocked(OHNativeWindow **windowOut)
{
    encoder_ = OH_VideoEncoder_CreateByMime(OH_AVCODEC_MIMETYPE_VIDEO_AVC);
    if (encoder_ == nullptr) {
        LOGE("OH_VideoEncoder_CreateByMime failed");
        return -21;
    }
    OH_AVCodecCallback cb{};
    cb.onError = OnEncError;
    cb.onStreamChanged = OnStreamChanged;
    cb.onNeedInputBuffer = OnNeedInputBuffer;
    cb.onNewOutputBuffer = OnNewOutputBuffer;
    if (OH_VideoEncoder_RegisterCallback(encoder_, cb, this) != AV_ERR_OK) {
        LOGE("OH_VideoEncoder_RegisterCallback failed");
        return -22;
    }
    OH_AVFormat *fmt = OH_AVFormat_Create();
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_WIDTH, width_);
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_HEIGHT, height_);
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_PIXEL_FORMAT, AV_PIXEL_FORMAT_SURFACE_FORMAT);
    OH_AVFormat_SetDoubleValue(fmt, OH_MD_KEY_FRAME_RATE, static_cast<double>(fps_));
    OH_AVFormat_SetLongValue(fmt, OH_MD_KEY_BITRATE, bitrate_);
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_VIDEO_ENCODE_BITRATE_MODE, CBR);
    OH_AVFormat_SetIntValue(fmt, OH_MD_KEY_I_FRAME_INTERVAL, 2000); // 2s 一个关键帧
    int ret = OH_VideoEncoder_Configure(encoder_, fmt);
    OH_AVFormat_Destroy(fmt);
    if (ret != AV_ERR_OK) {
        LOGE("OH_VideoEncoder_Configure failed: %{public}d", ret);
        return -23;
    }
    // Surface 模式必须在 Prepare 之前取 surface
    if (OH_VideoEncoder_GetSurface(encoder_, windowOut) != AV_ERR_OK || *windowOut == nullptr) {
        LOGE("OH_VideoEncoder_GetSurface failed");
        return -24;
    }
    if ((ret = OH_VideoEncoder_Prepare(encoder_)) != AV_ERR_OK) {
        LOGE("OH_VideoEncoder_Prepare failed: %{public}d", ret);
        return -25;
    }
    if ((ret = OH_VideoEncoder_Start(encoder_)) != AV_ERR_OK) {
        LOGE("OH_VideoEncoder_Start failed: %{public}d", ret);
        return -26;
    }
    encoderWindow_ = *windowOut;
    LOGI("encoder started %{public}dx%{public}d", width_, height_);
    return 0;
}

int CastStreamer::setupCaptureLocked(OHNativeWindow *window)
{
    capture_ = OH_AVScreenCapture_Create();
    if (capture_ == nullptr) {
        LOGE("OH_AVScreenCapture_Create failed");
        return -31;
    }
    OH_AVScreenCaptureConfig config{};
    config.captureMode = OH_CAPTURE_HOME_SCREEN;
    config.dataType = OH_ORIGINAL_STREAM;
    config.audioInfo.micCapInfo.audioSampleRate = 0;
    config.audioInfo.micCapInfo.audioChannels = 0;
    config.audioInfo.innerCapInfo.audioSampleRate = 0;
    config.audioInfo.innerCapInfo.audioChannels = 0;
    config.videoInfo.videoCapInfo.displayId = 0;
    config.videoInfo.videoCapInfo.videoFrameWidth = width_;
    config.videoInfo.videoCapInfo.videoFrameHeight = height_;
    config.videoInfo.videoCapInfo.videoSource = OH_VIDEO_SOURCE_SURFACE_RGBA;

    OH_AVScreenCapture_SetStateCallback(capture_, OnCaptureStateChange, this);
    OH_AVScreenCapture_SetErrorCallback(capture_, OnCaptureError, this);

    int ret = OH_AVScreenCapture_Init(capture_, config);
    if (ret != AV_SCREEN_CAPTURE_ERR_OK) {
        LOGE("OH_AVScreenCapture_Init failed: %{public}d", ret);
        return -32;
    }
    ret = OH_AVScreenCapture_StartScreenCaptureWithSurface(capture_, window);
    if (ret != AV_SCREEN_CAPTURE_ERR_OK) {
        LOGE("OH_AVScreenCapture_StartScreenCaptureWithSurface failed: %{public}d", ret);
        return -33;
    }
    LOGI("capture started");
    return 0;
}

void CastStreamer::onEncodedBuffer(OH_AVCodec *codec, uint32_t index, OH_AVBuffer *buffer)
{
    OH_AVCodecBufferAttr attr{};
    if (OH_AVBuffer_GetBufferAttr(buffer, &attr) != AV_ERR_OK || attr.size <= 0) {
        OH_VideoEncoder_FreeOutputBuffer(codec, index);
        return;
    }
    uint8_t *addr = OH_AVBuffer_GetAddr(buffer);
    if (addr == nullptr) {
        OH_VideoEncoder_FreeOutputBuffer(codec, index);
        return;
    }
    const uint8_t *es = addr + attr.offset;
    const uint32_t esLen = static_cast<uint32_t>(attr.size);

    uint8_t flags = 0;
    if (attr.flags & AVCODEC_BUFFER_FLAGS_CODEC_DATA) {
        flags |= kFlagCodecData;
    }
    if (attr.flags & AVCODEC_BUFFER_FLAGS_SYNC_FRAME) {
        flags |= kFlagKeyFrame;
    }
    frames_.fetch_add(1);
    bytes_.fetch_add(esLen);

    if (streaming_.load()) {
        // 帧包：[be32 payloadLen][u8 flags][be64 ptsUs][ES]
        const uint32_t payloadLen = 9 + esLen;
        uint8_t header[13];
        putU32BE(header, payloadLen);
        header[4] = flags;
        putU64BE(header + 5, static_cast<uint64_t>(attr.pts));
        std::lock_guard<std::mutex> lock(writeMutex_);
        if (clientFd_ >= 0) {
            if (!sendLocked(header, sizeof(header)) || !sendLocked(es, esLen)) {
                LOGI("send failed, drop client");
                streaming_.store(false);
            }
        }
    }
    OH_VideoEncoder_FreeOutputBuffer(codec, index);
}

bool CastStreamer::sendLocked(const uint8_t *data, size_t len)
{
    if (clientFd_ < 0) {
        return false;
    }
    size_t off = 0;
    while (off < len) {
        ssize_t w = ::send(clientFd_, data + off, len - off, MSG_NOSIGNAL);
        if (w <= 0) {
            if (w < 0 && errno == EINTR) {
                continue;
            }
            return false;
        }
        off += static_cast<size_t>(w);
    }
    return true;
}

bool CastStreamer::sendStreamHeaderLocked()
{
    uint8_t hdr[20];
    std::memcpy(hdr, kMagic, 4);
    hdr[4] = kProtocolVersion;
    hdr[5] = kCodecH264;
    hdr[6] = 0; // flags
    hdr[7] = 0; // reserved
    putU32BE(hdr + 8, static_cast<uint32_t>(width_));
    putU32BE(hdr + 12, static_cast<uint32_t>(height_));
    putU32BE(hdr + 16, 0); // rotation
    std::lock_guard<std::mutex> lock(writeMutex_);
    return sendLocked(hdr, sizeof(hdr));
}
