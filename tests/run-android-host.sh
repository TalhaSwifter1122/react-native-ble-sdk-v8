#!/bin/sh
set -eu

: "${V8_HOST_CLASSPATH:?Set V8_HOST_CLASSPATH to the OkHttp, Okio, Kotlin stdlib and org.json JARs}"
repository=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
output=$(mktemp -d)
trap 'rm -rf "$output"' EXIT
sources="$repository/android/src/main/java/com/reactnativeblesdkv8"
classpath="$V8_HOST_CLASSPATH:$repository/android/libs/blesdk_2301.jar"
javac --release 17 -cp "$classpath" -d "$output" \
    "$sources/BandPacket.java" "$sources/PacketWindow.java" "$sources/NativeBandUploader.java" \
    "$repository/tests/AndroidReliabilityTest.java"
java -cp "$output:$classpath" com.reactnativeblesdkv8.AndroidReliabilityTest
