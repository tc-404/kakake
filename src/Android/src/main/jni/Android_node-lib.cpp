// Android 侧 Node.js JNI 桥接。
// 改造自 @flun/nodejs-mobile-react-native 的 native-lib.cpp：
//   - 去掉 React Native 类名与 rn-bridge 依赖（纯 Kotlin 工程用不上）
//   - JNI 方法挂到 com.xiaoxiao.kakake.android.Android_NodeRuntime
//   - 保留 node::Start 调用、连续内存 argv、stdout/stderr 重定向到 logcat
#include <jni.h>
#include <string>
#include <cstring>
#include <cstdlib>
#include <cerrno>
#include <unistd.h>
#include <pthread.h>
#include <android/log.h>
#include "node.h"

// ── stdout/stderr → logcat 重定向 ────────────────────────────────
// 改造自 nodejs-mobile-react-native：去掉 RN 依赖，只保留 logcat 转发。
// 没有它，Node 的未捕获异常信息全部丢失，只能看到 native 层的 exit 栈。
static int pipe_stdout[2], pipe_stderr[2];
static const char *const ADBTAG = "KakakeNode";

static void *android_redirect_thread(void *arg) {
    int fd = *((int *) arg);
    int priority = (fd == pipe_stderr[0]) ? ANDROID_LOG_ERROR : ANDROID_LOG_INFO;
    char buf[2048];
    ssize_t n;
    while ((n = read(fd, buf, sizeof(buf) - 1)) > 0) {
        if (buf[n - 1] == '\n') --n;
        buf[n] = 0;
        __android_log_write(priority, ADBTAG, buf);
    }
    return 0;
}

static void android_start_redirect() {
    setvbuf(stdout, 0, _IONBF, 0);
    setvbuf(stderr, 0, _IONBF, 0);
    pipe(pipe_stdout);
    pipe(pipe_stderr);
    dup2(pipe_stdout[1], STDOUT_FILENO);
    dup2(pipe_stderr[1], STDERR_FILENO);
    pthread_t t1, t2;
    int outFd = pipe_stdout[0], errFd = pipe_stderr[0];
    pthread_create(&t1, 0, android_redirect_thread, &outFd);
    pthread_create(&t2, 0, android_redirect_thread, &errFd);
    pthread_detach(t1);
    pthread_detach(t2);
}

extern "C" int callintoNode(int argc, char *argv[]) {
    return node::Start(argc, argv);
}

#if defined(__arm__)
#define CURRENT_ABI_NAME "armeabi-v7a"
#elif defined(__aarch64__)
#define CURRENT_ABI_NAME "arm64-v8a"
#elif defined(__x86_64__)
#define CURRENT_ABI_NAME "x86_64"
#else
#define CURRENT_ABI_NAME "unknown"
#endif

extern "C" JNIEXPORT jstring JNICALL
Java_com_xiaoxiao_kakake_android_Android_1NodeRuntime_androidGetAbiName(JNIEnv *env, jobject) {
    return env->NewStringUTF(CURRENT_ABI_NAME);
}

// Node 的 libUV 要求 argv 在连续内存上，不能直接用 jstring 指针数组
extern "C" JNIEXPORT jint JNICALL
Java_com_xiaoxiao_kakake_android_Android_1NodeRuntime_androidStartNode(
        JNIEnv *env, jobject, jobjectArray arguments, jstring modulesPath, jboolean redirectOutput, jstring workDir) {
    const char *path = env->GetStringUTFChars(modulesPath, 0);
    setenv("NODE_PATH", path, 1);
    env->ReleaseStringUTFChars(modulesPath, path);

    // 真正的进程 cwd：不能依赖 System.setProperty("user.dir")——
    // 部分 Android 实现（如 MuMu 模拟器）会忽略它，导致 Node 解析 package.json
    // 时工作目录错位、抛 "Invalid package config" 后崩溃。这里直接 chdir()，
    // 是内核级 cwd，任何 Android 版本/模拟器都生效。
    if (workDir) {
        const char *cwd = env->GetStringUTFChars(workDir, 0);
        if (cwd && cwd[0]) {
            if (chdir(cwd) != 0) {
                __android_log_print(ANDROID_LOG_ERROR, "KakakeNode", "chdir(%s) failed: %s", cwd, strerror(errno));
            } else {
                __android_log_print(ANDROID_LOG_INFO, "KakakeNode", "cwd=%s", cwd);
            }
        }
        env->ReleaseStringUTFChars(workDir, cwd);
    }

    const jsize argc = env->GetArrayLength(arguments);
    int total = 0;
    for (jsize i = 0; i < argc; ++i) {
        jstring s = (jstring) env->GetObjectArrayElement(arguments, i);
        total += env->GetStringUTFLength(s) + 1;
        env->DeleteLocalRef(s);
    }

    char *buffer = (char *) calloc(total > 0 ? total : 1, sizeof(char));
    char **argv = (char **) calloc(argc > 0 ? argc : 1, sizeof(char *));
    char *cursor = buffer;
    for (jsize i = 0; i < argc; ++i) {
        jstring s = (jstring) env->GetObjectArrayElement(arguments, i);
        const char *arg = env->GetStringUTFChars(s, 0);
        const jsize len = env->GetStringUTFLength(s);
        memcpy(cursor, arg, len);
        argv[i] = cursor;
        cursor += len + 1;
        env->ReleaseStringUTFChars(s, arg);
        env->DeleteLocalRef(s);
    }

    const char *tag = "KakakeNode";
    if (redirectOutput == JNI_TRUE) {
        android_start_redirect();
    }

    jint result = jint(callintoNode(argc, argv));

    free(argv);
    free(buffer);
    __android_log_write(ANDROID_LOG_INFO, tag, "node::Start returned");
    return result;
}
