#include "cast_streamer.h"

#include <napi/native_api.h>

namespace {

int32_t getInt(napi_env env, napi_value v, int32_t fallback)
{
    int32_t out = fallback;
    if (v != nullptr) {
        napi_get_value_int32(env, v, &out);
    }
    return out;
}

int64_t getInt64(napi_env env, napi_value v, int64_t fallback)
{
    int64_t out = fallback;
    if (v != nullptr) {
        napi_get_value_int64(env, v, &out);
    }
    return out;
}

napi_value Start(napi_env env, napi_callback_info info)
{
    size_t argc = 4;
    napi_value args[4] = {nullptr};
    napi_get_cb_info(env, info, &argc, args, nullptr, nullptr);
    const int32_t width = getInt(env, argc > 0 ? args[0] : nullptr, 720);
    const int32_t height = getInt(env, argc > 1 ? args[1] : nullptr, 1280);
    const int64_t bitrate = getInt64(env, argc > 2 ? args[2] : nullptr, 6000000);
    const int32_t fps = getInt(env, argc > 3 ? args[3] : nullptr, 30);
    const int32_t rc = CastStreamer::instance().start(width, height, bitrate, fps);
    napi_value result;
    napi_create_int32(env, rc, &result);
    return result;
}

napi_value Stop(napi_env env, napi_callback_info info)
{
    (void)info;
    CastStreamer::instance().stop();
    napi_value undefined;
    napi_get_undefined(env, &undefined);
    return undefined;
}

napi_value Status(napi_env env, napi_callback_info info)
{
    (void)info;
    CastStatus st = CastStreamer::instance().status();
    napi_value obj;
    napi_create_object(env, &obj);

    napi_value v;
    napi_get_boolean(env, st.listening, &v);
    napi_set_named_property(env, obj, "listening", v);
    napi_get_boolean(env, st.streaming, &v);
    napi_set_named_property(env, obj, "streaming", v);
    napi_create_uint32(env, st.frames, &v);
    napi_set_named_property(env, obj, "frames", v);
    napi_create_int64(env, static_cast<int64_t>(st.bytes), &v);
    napi_set_named_property(env, obj, "bytes", v);
    napi_create_double(env, st.fps, &v);
    napi_set_named_property(env, obj, "fps", v);
    napi_create_int32(env, st.width, &v);
    napi_set_named_property(env, obj, "width", v);
    napi_create_int32(env, st.height, &v);
    napi_set_named_property(env, obj, "height", v);
    napi_create_int32(env, st.lastError, &v);
    napi_set_named_property(env, obj, "lastError", v);
    return obj;
}

napi_value Init(napi_env env, napi_value exports)
{
    napi_property_descriptor desc[] = {
        {"start", nullptr, Start, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"stop", nullptr, Stop, nullptr, nullptr, nullptr, napi_default, nullptr},
        {"status", nullptr, Status, nullptr, nullptr, nullptr, napi_default, nullptr},
    };
    napi_define_properties(env, exports, sizeof(desc) / sizeof(desc[0]), desc);
    return exports;
}

} // namespace

static napi_module castModule = {
    .nm_version = 1,
    .nm_flags = 0,
    .nm_filename = nullptr,
    .nm_register_func = Init,
    .nm_modname = "cast",
    .nm_priv = nullptr,
    .reserved = {0},
};

extern "C" __attribute__((constructor)) void RegisterCastModule(void)
{
    napi_module_register(&castModule);
}
