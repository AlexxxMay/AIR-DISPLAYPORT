// AIR-DISPLAYPORT — Android wrapper around the shared web UI.
//
// The UI is the same TypeScript bundle that runs in the Electron app; the
// native layer only adds what a browser cannot do on a phone:
//   * MediaProjection capture + MediaCodec H.264 (low latency surface→WS)
//   * UDP discovery on the Wi-Fi subnet
//   * EncryptedSharedPreferences for pair tokens
//   * foreground service so the stream survives a locked screen

plugins {
    id("com.android.application") version "8.7.3"
    id("org.jetbrains.kotlin.android") version "2.0.21"
}

android {
    namespace = "app.airdisplayport.stream"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.airdisplayport.stream"
        minSdk = 26
        targetSdk = 35
        versionCode = 1
        versionName = "0.0.1"
        resConfigs("ru", "en")
    }

    signingConfigs {
        create("release") {
            // Populate from env or ~/.gradle/gradle.properties to produce a
            // signed APK. Without it the release build stays unsigned and the
            // debug keystore is used for `assembleDebug`.
            val store = System.getenv("AIRDP_KEYSTORE") ?: project.findProperty("airdp.keystore") as String?
            val storePass = System.getenv("AIRDP_KEYSTORE_PASS") ?: project.findProperty("airdp.keystorePass") as String?
            val keyAlias = System.getenv("AIRDP_KEY_ALIAS") ?: project.findProperty("airdp.keyAlias") as String?
            val keyPass = System.getenv("AIRDP_KEY_PASS") ?: project.findProperty("airdp.keyPass") as String?
            if (store != null && storePass != null && keyAlias != null && keyPass != null) {
                storeFile = file(store)
                storePassword = storePass
                this.keyAlias = keyAlias
                keyPassword = keyPass
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // A release APK must be signed to install at all. Use the release
            // keystore when it is configured (CI secret or ~/.gradle), and fall
            // back to the debug key for sideload builds: that keeps `npm run
            // android:release` producing an installable file on a fresh clone.
            signingConfig = signingConfigs.getByName("release").storeFile?.let {
                signingConfigs.getByName("release")
            } ?: signingConfigs.getByName("debug")
            // Signing configs are resolved after the default config block, so
            // read the storeFile lazily. (Checked again below.)
            applicationIdSuffix = ""
        }
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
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
        resources.excludes += setOf("META-INF/*.kotlin_module")
    }
    buildFeatures {
        buildConfig = true
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    // onBackPressedDispatcher + OnBackPressedCallback (MainActivity back handling).
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("androidx.security:security-crypto:1.1.0-alpha06")
    // Minimal WebSocket client for the native sender (no big dependencies).
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
}
