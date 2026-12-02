cmake_minimum_required(VERSION 3.22.1)

project("Android_Kakake_NodeBridge")

# libnode.so 由 android-build.mjs 在构建前从工具链目录硬链接到 jniLibs/<abi>/，
# 这里仅声明为 imported 供桥接库链接。
set(LIBNODE_IMPORTED "${CMAKE_CURRENT_SOURCE_DIR}/../jniLibs/${ANDROID_ABI}/libnode.so")
add_library(node SHARED IMPORTED)
set_target_properties(node PROPERTIES IMPORTED_LOCATION "${LIBNODE_IMPORTED}")

# 头文件属于二进制 SDK 依赖，不在源码树内，统一从 MK15/Android-build-tools 读取
# 从 jni/ 向上 6 层到 MK15 的父目录，再进入 Android-build-tools
set(LIBNODE_INCLUDE "../../../../../../Android-build-tools/libnode/include/node")
include_directories("${LIBNODE_INCLUDE}")

add_library(Android_nodebridge SHARED
        Android_node-lib.cpp)

find_library(log-lib log)

target_link_libraries(Android_nodebridge
        node
        ${log-lib})
