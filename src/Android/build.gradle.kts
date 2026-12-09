plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

// 所有非源码数据（构建产物、assets 中转、签名密钥、SDK 路径）统一放
// MK15/Android-build-tools/，src/Android/ 只保留源码。
// 相对路径：src/Android → kakake → MK15 → Android-build-tools
val androidToolsDir = file("../../../Android-build-tools")
layout.buildDirectory.set(file("${androidToolsDir}/android-build"))

// 签名密钥：本地生成，位于工具链目录，禁止入库
val androidKeystore = file("${androidToolsDir}/keystore/Android_kakake-release.jks")
val androidStorePassword = "kakake2026"
val androidKeyAlias = "Android_kakake"
val androidKeyPassword = "kakake2026"

android {
    namespace = "com.xiaoxiao.kakake.android"
    // compileSdk 36 即可覆盖 Android 17：APK 向前兼容，未用 17 专属 API。
    // 升级到 37 仅在需要 Android 17 新 API 时才有意义，且需下载 platform 37。
    compileSdk = 36

    defaultConfig {
        applicationId = "com.xiaoxiao.kakake.android"
        // ⚠️ minSdk 不能低于 30（Android 11）：libnode.so 引用了
        // pthread_cond_clockwait(API30) / memfd_create(API30) / arc4random_buf(API28)，
        // 在 API 26~29 上 dlopen 会因缺符号直接失败。已用 NDK sysroot 符号表验证。
        // 想覆盖 Android 8~10，必须重新用低 API 编译 libnode.so（见下方说明）。
        minSdk = 30
        // targetSdk 36：在 Android 17 上按 Android 16 行为运行，兼容性最稳。
        // 升到 37 会启用 Android 17 新行为（局域网权限/CT 等），需单独适配。
        targetSdk = 36
        versionCode = 4
        // 与根 package.json 的 version 保持一致，不加 -android 等平台后缀。
        // android-build.mjs 每次构建会按 package.json 自动同步这一行。
        versionName = "0.7.1-beta.2"

        ndk {
            abiFilters += listOf("arm64-v8a")
        }
        externalNativeBuild {
            cmake {
                // Node 24 的 V8 头文件用到 C++20 的 concept / requires
            cppFlags += "-std=c++20"
                arguments += "-DANDROID_STL=c++_shared"
            }
        }
    }

    signingConfigs {
        create("release") {
            storeFile = androidKeystore
            storePassword = androidStorePassword
            keyAlias = androidKeyAlias
            keyPassword = androidKeyPassword
        }
    }

    externalNativeBuild {
        cmake {
            path = file("src/main/jni/CMakeLists.txt")
            version = "3.22.1"
        }
    }

    // assets 有两处来源：
    //  - 工具链目录里的 android-assets：构建时从桌面端产物生成的 nodejs-project；
    //  - src/main/assets：源码内的启动页 splash.html（CSS 动画，不参与资源校验）。
    sourceSets {
        getByName("main") {
            assets.setSrcDirs(
                listOf(
                    file("${androidToolsDir}/android-assets"),
                    file("src/main/assets"),
                )
            )
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            isShrinkResources = false
            signingConfig = signingConfigs.getByName("release")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions {
        jvmTarget = "17"
    }

    packaging {
        jniLibs {
            // libnode.so 未压缩：Android 加载 .so 需要页对齐，压缩反而拖慢启动
            useLegacyPackaging = false
        }
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.cardview:cardview:1.0.0")
}
