#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077
export JAVA_HOME="${JAVA_HOME:-/Applications/Android Studio.app/Contents/jbr/Contents/Home}"
SDK="${ANDROID_HOME:-$HOME/Library/Android/sdk}"
export PATH="$JAVA_HOME/bin:$SDK/build-tools/36.0.0:$PATH"
JAR="$SDK/platforms/android-36/android.jar"
mkdir -p build .local
D=$(mktemp -d "$PWD/build/apk.XXXXXX")
mkdir -p "$D/src" "$D/classes"
npm run build
aapt2 compile --dir android/res -o "$D/res.zip"
aapt2 link -I "$JAR" --manifest android/AndroidManifest.xml --java "$D/src" -A dist -o "$D/base.apk" "$D/res.zip"
javac -source 11 -target 11 -classpath "$JAR" -d "$D/classes" android/java/*.java "$D/src/app/holovault/personal/R.java"
d8 --min-api 31 --lib "$JAR" --output "$D" "$D"/classes/app/holovault/personal/*.class
(cd "$D"; zip -q base.apk classes.dex)
zipalign -f 4 "$D/base.apk" "$D/aligned.apk"
if [ ! -f .local/vault.jks ]; then
 openssl rand -hex 32 > .local/vault.pass
 keytool -genkeypair -alias vault -keystore .local/vault.jks -storepass:file .local/vault.pass -keyalg RSA -keysize 3072 -validity 10000 -dname CN=HoloVault
fi
apksigner sign --ks .local/vault.jks --ks-pass file:.local/vault.pass --out HoloVault.apk "$D/aligned.apk"
apksigner verify --verbose HoloVault.apk
