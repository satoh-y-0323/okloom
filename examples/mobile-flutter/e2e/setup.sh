#!/usr/bin/env bash
# E2E の道具を、指定したディレクトリの下だけに入れる（sudo は使わない。CI と手元で同じ）。
#
#   bash e2e/setup.sh <置き場所> <android|ios>
#
# android：JDK 17・Flutter・Maestro・Android SDK（platform-tools・emulator・自動テスト用の system image）と AVD「okloom-mobile」
# ios    ：JDK 17（Maestro が使う）・Flutter・Maestro。Xcode と iOS のシミュレーターは入っているものを使う（macOS だけ）
#
# 最後に、道具を使うための環境変数を <置き場所>/env.sh に書く（`. <置き場所>/env.sh` で読む）。
# Linux の Android のエミュレーターは、/dev/kvm に書ける必要がある（入れるのは利用者か CI の手順）。
set -euo pipefail
ROOT="$1"
TARGET="$2"
FLUTTER_VERSION=3.50.2
MAESTRO_VERSION=2.13.0
case "$(uname -s)" in
  Darwin) OS=mac ;;
  Linux) OS=linux ;;
  *) echo "Linux か macOS で動かしてください" >&2; exit 2 ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) ARCH=aarch64 ;;
  *) ARCH=x64 ;;
esac
if [ "$TARGET" = ios ] && [ "$OS" != mac ]; then
  echo "iOS は macOS だけで動かせます" >&2
  exit 2
fi
mkdir -p "$ROOT"/{dl,cache/pub,cache/gradle,android-sdk,avd}
ROOT="$(cd "$ROOT" && pwd)"
cd "$ROOT/dl"
log() { echo "[$(date +%H:%M:%S)] $*"; }
# zip を展開する。unzip がなければ Python で展開し、実行の権限も残す
unzip_to() {
  if command -v unzip > /dev/null; then
    unzip -q "$1" -d "$2"
  else
    python3 - "$1" "$2" <<'PY'
import os, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as archive:
    for info in archive.infolist():
        path = archive.extract(info, sys.argv[2])
        mode = info.external_attr >> 16
        if mode:
            os.chmod(path, mode & 0o7777)
PY
  fi
}

if [ ! -d "$ROOT/jdk" ]; then
  log "JDK 17"
  curl -fsSL -o jdk.tar.gz "https://api.adoptium.net/v3/binary/latest/17/ga/$OS/$ARCH/jdk/hotspot/normal/eclipse"
  rm -rf "$ROOT/jdk-tmp" && mkdir -p "$ROOT/jdk-tmp" && tar -xzf jdk.tar.gz -C "$ROOT/jdk-tmp"
  mv "$ROOT/jdk-tmp"/* "$ROOT/jdk" && rmdir "$ROOT/jdk-tmp"
fi
if [ -d "$ROOT/jdk/Contents/Home" ]; then JAVA_HOME="$ROOT/jdk/Contents/Home"; else JAVA_HOME="$ROOT/jdk"; fi

if [ ! -x "$ROOT/flutter/bin/flutter" ]; then
  log "Flutter $FLUTTER_VERSION"
  if [ "$OS" = mac ]; then
    suffix=""
    [ "$ARCH" = aarch64 ] && suffix="_arm64"
    curl -fsSL -o flutter.zip "https://storage.googleapis.com/flutter_infra_release/releases/stable/macos/flutter_macos${suffix}_${FLUTTER_VERSION}-stable.zip"
    unzip_to flutter.zip "$ROOT"
  else
    curl -fsSL -o flutter.tar.xz "https://storage.googleapis.com/flutter_infra_release/releases/stable/linux/flutter_linux_${FLUTTER_VERSION}-stable.tar.xz"
    tar -xJf flutter.tar.xz -C "$ROOT"
  fi
fi

if [ ! -x "$ROOT/maestro/bin/maestro" ]; then
  log "Maestro $MAESTRO_VERSION"
  curl -fsSL -o maestro.zip "https://github.com/mobile-dev-inc/Maestro/releases/download/cli-${MAESTRO_VERSION}/maestro.zip"
  unzip_to maestro.zip "$ROOT"
fi

ANDROID_HOME="$ROOT/android-sdk"
if [ "$TARGET" = android ]; then
  export JAVA_HOME
  if [ ! -x "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" ]; then
    log "Android の command-line tools"
    if [ "$OS" = mac ]; then tools=commandlinetools-mac-15641748_latest.zip; else tools=commandlinetools-linux-17093898_latest.zip; fi
    curl -fsSL -o cmdline.zip "https://dl.google.com/android/repository/$tools"
    rm -rf "$ROOT/ct-tmp" && mkdir -p "$ROOT/ct-tmp" && unzip_to cmdline.zip "$ROOT/ct-tmp"
    mkdir -p "$ANDROID_HOME/cmdline-tools" && rm -rf "$ANDROID_HOME/cmdline-tools/latest"
    mv "$ROOT/ct-tmp/cmdline-tools" "$ANDROID_HOME/cmdline-tools/latest" && rmdir "$ROOT/ct-tmp"
  fi
  if [ "$ARCH" = aarch64 ]; then abi=arm64-v8a; else abi=x86_64; fi
  # 自動テスト用の軽いイメージ（ATD、Google のサービスなし）。起動の後の重い処理が少ない。CI で Google の API の
  # イメージの端末が途中で adb から切れたことによる（ルートの docs/decisions.md「M7 #235」）
  image="system-images;android-35;aosp_atd;$abi"
  sdkmanager="$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager"
  log "Android SDK の部品"
  # NDK は Flutter（FLUTTER_VERSION）の flutter.ndkVersion。入れておかないと、E2E のビルドの中で Gradle が取ってくる
  (yes || true) | "$sdkmanager" --sdk_root="$ANDROID_HOME" --licenses > /dev/null
  "$sdkmanager" --sdk_root="$ANDROID_HOME" --install "platform-tools" "emulator" "platforms;android-35" "platforms;android-36" "build-tools;35.0.0" "build-tools;36.0.0" "ndk;28.2.13676358" "$image" > "$ROOT/dl/sdkmanager.log"
  log "AVD okloom-mobile"
  ANDROID_AVD_HOME="$ROOT/avd" ANDROID_SDK_ROOT="$ANDROID_HOME" \
    "$ANDROID_HOME/cmdline-tools/latest/bin/avdmanager" create avd -n okloom-mobile -k "$image" -d pixel_6 --force <<< "no" > /dev/null
fi

cat > "$ROOT/env.sh" <<ENV
export JAVA_HOME="$JAVA_HOME"
export ANDROID_HOME="$ANDROID_HOME" ANDROID_SDK_ROOT="$ANDROID_HOME" ANDROID_AVD_HOME="$ROOT/avd"
export PUB_CACHE="$ROOT/cache/pub" GRADLE_USER_HOME="$ROOT/cache/gradle"
export MAESTRO_CLI_NO_ANALYTICS=1 MAESTRO_DISABLE_UPDATE_CHECK=true FLUTTER_SUPPRESS_ANALYTICS=true
export PATH="$JAVA_HOME/bin:$ROOT/flutter/bin:$ROOT/flutter/bin/cache/dart-sdk/bin:$ROOT/maestro/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/emulator:\$PATH"
ENV
. "$ROOT/env.sh"
flutter config --no-analytics > /dev/null
log "flutter precache"
flutter precache "--$TARGET" > /dev/null
flutter --version
log "入れ終わりました。. $ROOT/env.sh で使えます"
