# Paths of the Android tools (sourced with “.”, after versions.env).
export ANDROID_ROOT="${XDG_DATA_HOME:-$HOME/.local/share}/glacierpane/android"
export JAVA_HOME="$ANDROID_ROOT/jdk-$ANDROID_JDK"
export ANDROID_HOME="$ANDROID_ROOT/sdk"
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export NDK_HOME="$ANDROID_HOME/ndk/$ANDROID_NDK"
export ANDROID_NDK_HOME="$NDK_HOME"
export ANDROID_USER_HOME="$ANDROID_ROOT/user"
export ANDROID_AVD_HOME="$ANDROID_ROOT/avd"
ANDROID_PHONE=glacierpane
ADB="$ANDROID_HOME/platform-tools/adb"
