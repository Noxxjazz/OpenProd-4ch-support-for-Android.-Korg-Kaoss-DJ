cmake_minimum_required(VERSION 3.22.1)
project(openprod_audio LANGUAGES CXX)

find_package(oboe REQUIRED CONFIG)

add_library(openprod_audio SHARED
    OboeAudioEngine.cpp
    jni_bridge.cpp
)

target_compile_options(openprod_audio PRIVATE -Wall -Wextra -Wno-unused-parameter)

target_link_libraries(openprod_audio
    oboe::oboe
    log
)
