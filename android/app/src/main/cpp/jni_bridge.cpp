#include <jni.h>
#include <memory>
#include <string>
#include "OboeAudioEngine.h"

namespace {
std::unique_ptr<OboeAudioEngine> gEngine;
JavaVM* gVm = nullptr;
jobject gCallbackObj = nullptr;
jmethodID gOnErrorMethod = nullptr;

std::string jsonEscape(const std::string& in) {
    std::string out;
    out.reserve(in.size() + 8);
    for (char c : in) {
        if (c == '"' || c == '\\') {
            out.push_back('\\');
            out.push_back(c);
        } else if (c == '\n' || c == '\r') {
            out.push_back(' ');
        } else {
            out.push_back(c);
        }
    }
    return out;
}

void notifyKotlinError(const std::string& msg) {
    if (!gVm || !gCallbackObj || !gOnErrorMethod) return;
    JNIEnv* env = nullptr;
    bool attached = false;
    if (gVm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) != JNI_OK) {
        if (gVm->AttachCurrentThread(&env, nullptr) != JNI_OK) return;
        attached = true;
    }
    jstring jmsg = env->NewStringUTF(msg.c_str());
    env->CallVoidMethod(gCallbackObj, gOnErrorMethod, jmsg);
    env->DeleteLocalRef(jmsg);
    if (attached) gVm->DetachCurrentThread();
}
} // namespace

extern "C" JNIEXPORT jint JNICALL JNI_OnLoad(JavaVM* vm, void*) {
    gVm = vm;
    return JNI_VERSION_1_6;
}

extern "C" JNIEXPORT void JNICALL
Java_com_openprod_kaossdj_NativeAudioBridge_nativeInit(JNIEnv* env, jobject thiz) {
    if (!gEngine) {
        gEngine = std::make_unique<OboeAudioEngine>();
    }
    if (gCallbackObj) {
        env->DeleteGlobalRef(gCallbackObj);
        gCallbackObj = nullptr;
    }
    gCallbackObj = env->NewGlobalRef(thiz);
    jclass cls = env->GetObjectClass(thiz);
    gOnErrorMethod = env->GetMethodID(cls, "onNativeStreamError", "(Ljava/lang/String;)V");
    gEngine->setErrorListener([](const std::string& err) {
        notifyKotlinError(err);
    });
}

extern "C" JNIEXPORT jboolean JNICALL
Java_com_openprod_kaossdj_NativeAudioBridge_nativeStart(
    JNIEnv*, jobject,
    jint deviceId, jint sampleRate, jboolean tryExclusive, jint targetLatencyMs) {
    if (!gEngine) return JNI_FALSE;
    return gEngine->start(deviceId, sampleRate, tryExclusive == JNI_TRUE, targetLatencyMs) ? JNI_TRUE : JNI_FALSE;
}

extern "C" JNIEXPORT void JNICALL
Java_com_openprod_kaossdj_NativeAudioBridge_nativeStop(JNIEnv*, jobject) {
    if (gEngine) gEngine->stop();
}

extern "C" JNIEXPORT void JNICALL
Java_com_openprod_kaossdj_NativeAudioBridge_nativeSetActive(JNIEnv*, jobject, jboolean active) {
    if (gEngine) gEngine->setActive(active == JNI_TRUE);
}

extern "C" JNIEXPORT void JNICALL
Java_com_openprod_kaossdj_NativeAudioBridge_nativePushPcmBytes(
    JNIEnv* env, jobject, jbyteArray data, jint length) {
    if (!gEngine || !data || length <= 0) return;
    int32_t frames = length / (OboeAudioEngine::kChannels * static_cast<int32_t>(sizeof(float)));
    if (frames <= 0) return;
    jbyte* ptr = env->GetByteArrayElements(data, nullptr);
    if (ptr) {
        gEngine->pushInterleaved(reinterpret_cast<const float*>(ptr), frames);
        env->ReleaseByteArrayElements(data, ptr, JNI_ABORT);
    }
}

extern "C" JNIEXPORT void JNICALL
Java_com_openprod_kaossdj_NativeAudioBridge_nativeTestTone(JNIEnv*, jobject, jint pair) {
    if (gEngine) gEngine->triggerTestTone(pair);
}

extern "C" JNIEXPORT jstring JNICALL
Java_com_openprod_kaossdj_NativeAudioBridge_nativeGetStatusJson(JNIEnv* env, jobject) {
    if (!gEngine) return env->NewStringUTF("{}");
    AudioEngineStatus s = gEngine->getStatus();
    char buf[768];
    snprintf(buf, sizeof(buf),
             "{\"running\":%s,\"deviceId\":%d,\"channels\":%d,\"sampleRate\":%d,"
             "\"requestedSampleRate\":%d,\"api\":\"%s\",\"sharingMode\":\"%s\","
             "\"performanceMode\":\"%s\",\"framesPerBurst\":%d,\"bufferSizeFrames\":%d,"
             "\"ringFillFrames\":%d,\"ringCapacityFrames\":%d,\"xRuns\":%d,"
             "\"latencyMs\":%.2f,\"lastError\":\"%s\"}",
             s.running ? "true" : "false",
             s.deviceId, s.channels, s.sampleRate, s.requestedSampleRate,
             jsonEscape(s.api).c_str(),
             jsonEscape(s.sharingMode).c_str(),
             jsonEscape(s.performanceMode).c_str(),
             s.framesPerBurst, s.bufferSizeFrames,
             s.ringFillFrames, s.ringCapacityFrames,
             s.xRuns, s.latencyMs,
             jsonEscape(s.lastError).c_str());
    return env->NewStringUTF(buf);
}

extern "C" JNIEXPORT void JNICALL
Java_com_openprod_kaossdj_NativeAudioBridge_nativeRelease(JNIEnv* env, jobject) {
    if (gEngine) {
        gEngine->stop();
        gEngine.reset();
    }
    if (gCallbackObj) {
        env->DeleteGlobalRef(gCallbackObj);
        gCallbackObj = nullptr;
        gOnErrorMethod = nullptr;
    }
}
