#!/usr/bin/env bash
set -euo pipefail
src=src/main/java/cn/superagent/mate
if [[ "$1" == test ]]; then
    mkdir -p build/test
    javac -encoding UTF-8 -d build/test "$src/Demo.java" "$src/UUProtocol.java" src/test/*.java
    java -ea -cp build/test cn.superagent.mate.DemoTest
    java -ea -cp build/test cn.superagent.mate.UUProtocolTest
    exit
fi
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}}
bt="$sdk/build-tools/36.0.0"
jar="$sdk/platforms/android-36/android.jar"
out=build/outputs/apk/debug
tmp=build/intermediates
rm -rf "$tmp"
mkdir -p "$out" "$tmp"/{classes,gen,dex}
"$bt/aapt2" compile --dir src/main/res -o "$tmp/res.zip"
"$bt/aapt2" link -I "$jar" --manifest src/main/AndroidManifest.xml --java "$tmp/gen" --debug-mode -o "$tmp/base.apk" "$tmp/res.zip"
javac -encoding UTF-8 --release 11 -cp "$jar" -d "$tmp/classes" "$src"/*.java "$tmp"/gen/cn/superagent/mate/R.java
jar cf "$tmp/code.jar" -C "$tmp/classes" .
"$bt/d8" --min-api 26 --lib "$jar" --output "$tmp/dex" "$tmp/code.jar"
zip -jq "$tmp/base.apk" "$tmp/dex/classes.dex"
"$bt/zipalign" -f 4 "$tmp/base.apk" "$tmp/aligned.apk"
key=mate-debug.keystore
if [[ ! -f "$key" ]]; then
    keytool -genkeypair -keystore "$key" -storepass android -keypass android -alias mate -keyalg RSA -validity 10000 -dname CN=MateDebug
fi
apk="$out/mate-debug.apk"
"$bt/apksigner" sign --ks "$key" --ks-pass pass:android --out "$apk" "$tmp/aligned.apk"
"$bt/apksigner" verify "$apk"
"$bt/zipalign" -c 4 "$apk"
echo "$apk"
