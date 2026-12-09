#!/bin/sh
# Builds build/phone-setup.apk (README, "Phone number") with the Android SDK
# command-line tools: aapt2, javac, d8, apksigner from build-tools, and the
# platform's android.jar. No Gradle. Signed with the standard Android debug key (made if missing), so
# rebuilds install over each other.
set -eu
cd "$(dirname "$0")"
SDK=${ANDROID_HOME:-$HOME/Android/Sdk}
BT=$SDK/build-tools/${ANDROID_BUILD_TOOLS:-37.0.0}
JAR=$SDK/platforms/${ANDROID_PLATFORM:-android-36}/android.jar
KS=${ANDROID_KEYSTORE:-$HOME/.android/debug.keystore}
VERSION_CODE=4
VERSION_NAME=2.1

for f in "$BT/aapt2" "$BT/d8" "$BT/zipalign" "$BT/apksigner" "$JAR"; do
  [ -e "$f" ] || { echo "missing $f: install build-tools;37.0.0 and platforms;android-36 with sdkmanager (or set ANDROID_HOME)" >&2; exit 1; }
done
command -v javac >/dev/null || { echo "no javac: install a JDK 17+" >&2; exit 1; }

rm -rf build && mkdir -p build/classes build/dex
"$BT/aapt2" link --manifest AndroidManifest.xml -I "$JAR" \
  --min-sdk-version 33 --target-sdk-version 36 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME" -o build/unsigned.apk
javac -nowarn -Xlint:-options -source 11 -target 11 -cp "$JAR" -d build/classes $(find src -name '*.java')
"$BT/d8" --release --min-api 33 --lib "$JAR" --output build/dex $(find build/classes -name '*.class')
(cd build/dex && zip -q -j ../unsigned.apk classes.dex)
"$BT/zipalign" -f -p 4 build/unsigned.apk build/aligned.apk
if [ ! -f "$KS" ]; then
  mkdir -p "$(dirname "$KS")"
  keytool -genkeypair -keystore "$KS" -storepass android -keypass android -alias androiddebugkey \
    -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=Android Debug,O=Android,C=US" >/dev/null
fi
"$BT/apksigner" sign --ks "$KS" --ks-pass pass:android --key-pass pass:android --ks-key-alias androiddebugkey \
  --out build/phone-setup.apk build/aligned.apk
rm -f build/unsigned.apk build/aligned.apk build/phone-setup.apk.idsig
echo "built $(pwd)/build/phone-setup.apk"
echo "install: adb install -r build/phone-setup.apk"
