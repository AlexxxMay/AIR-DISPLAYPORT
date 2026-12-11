# AIR-DISPLAYPORT release shrinking rules.

# The WebView bridge methods are called by name from JavaScript through
# reflection in the Android WebView runtime: never rename or strip them.
-keepclassmembers class app.airdisplayport.stream.NativeBridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepclassmembers class app.airdisplayport.stream.BridgeApi {
    @android.webkit.JavascriptInterface <methods>;
    public java.lang.String call(java.lang.String, java.lang.String);
}
-keepclassmembers class app.airdisplayport.stream.MainActivity {
    @android.webkit.JavascriptInterface <methods>;
}

# Kotlin metadata is not needed at runtime.
-dontwarn kotlin.**
-dontwarn kotlinx.**

# OkHttp / Okio
-dontwarn okhttp3.**
-dontwarn okio.**
-dontwarn org.conscrypt.**
-dontwarn org.bouncycastle.**
-dontwarn org.openjsse.**

# AndroidX security-crypto uses reflection into the keystore provider.
-keep class androidx.security.crypto.** { *; }
-keep class com.google.crypto.tink.** { *; }

# Tink pulls in an optional Google API client (remote keysets) that we never
# use. R8 fails the release build on the missing class, so suppress it: nothing
# in this app calls KeysDownloader.
-dontwarn com.google.api.client.http.**
-dontwarn com.google.api.client.util.**
-dontwarn com.google.auth.**
-dontwarn com.google.errorprone.annotations.**
-dontwarn javax.annotation.**
-dontwarn com.google.protobuf.**
-dontwarn org.joda.time.**
-dontwarn org.bouncycastle.**
-dontwarn org.conscrypt.**

# Keep the JSON models we build reflectively (none) but keep org.json.
-keep class org.json.** { *; }

# MediaCodec is a platform API, keep anything we name in a Bundle.
-keep class android.media.** { *; }
