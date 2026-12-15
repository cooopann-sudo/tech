import java.util.Properties

plugins {
    alias(libs.plugins.android.application)
    alias(libs.plugins.kotlin.android)
    alias(libs.plugins.kotlin.compose)
    alias(libs.plugins.ksp)
    alias(libs.plugins.hilt)
}

// google-services.json 이 있을 때만 플러그인 적용 → 키가 없어도 빌드는 된다 (명세서 18장)
val hasGoogleServices = file("google-services.json").exists()
if (hasGoogleServices) apply(plugin = libs.plugins.google.services.get().pluginId)

val localProps = Properties().apply {
    val f = rootProject.file("local.properties")
    if (f.exists()) f.inputStream().use { load(it) }
}
fun prop(name: String, default: String = ""): String =
    (localProps.getProperty(name) ?: System.getenv(name) ?: default).trim()
fun quoted(v: String) = "\"" + v.replace("\\", "\\\\").replace("\"", "\\\"") + "\""

android {
    namespace = "com.friendloc.app"
    compileSdk = 36

    defaultConfig {
        // 패키지명은 NAVER Cloud Platform·Firebase 에 등록한 값과 같아야 한다
        applicationId = "com.friendloc.app"
        minSdk = 26
        targetSdk = 36
        versionCode = 1
        versionName = "1.0.0"

        buildConfigField("boolean", "FIREBASE_CONFIGURED", hasGoogleServices.toString())
        buildConfigField("String", "NAVER_MAP_CLIENT_ID", quoted(prop("NAVER_MAP_CLIENT_ID")))
        buildConfigField("String", "PRIVACY_POLICY_URL", quoted(prop("PRIVACY_POLICY_URL")))
        buildConfigField("String", "LOCATION_TERMS_URL", quoted(prop("LOCATION_TERMS_URL")))
        buildConfigField("String", "ACCOUNT_DELETION_URL", quoted(prop("ACCOUNT_DELETION_URL")))
        buildConfigField("boolean", "USE_FIREBASE_EMULATOR", prop("USE_FIREBASE_EMULATOR", "false"))
        buildConfigField("String", "FIREBASE_EMULATOR_HOST", quoted(prop("FIREBASE_EMULATOR_HOST", "10.0.2.2")))
        /** 서버 functions/src/config.ts 의 POLICY.CONSENT_VERSION 과 같아야 한다 */
        buildConfigField("String", "CONSENT_VERSION", quoted("2026-12-15"))
    }

    signingConfigs {
        val storeFilePath = prop("RELEASE_STORE_FILE")
        if (storeFilePath.isNotEmpty()) {
            create("release") {
                storeFile = file(storeFilePath)
                storePassword = prop("RELEASE_STORE_PASSWORD")
                keyAlias = prop("RELEASE_KEY_ALIAS")
                keyPassword = prop("RELEASE_KEY_PASSWORD")
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            signingConfig = signingConfigs.findByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    buildFeatures {
        compose = true
        buildConfig = true
    }
    packaging {
        resources.excludes += "/META-INF/{AL2.0,LGPL2.1}"
    }
}

kotlin {
    jvmToolchain(17)
}

dependencies {
    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.viewmodel.compose)
    implementation(libs.androidx.lifecycle.service)
    implementation(libs.androidx.navigation.compose)
    implementation(libs.androidx.hilt.navigation.compose)

    implementation(platform(libs.compose.bom))
    implementation(libs.compose.ui)
    implementation(libs.compose.ui.tooling.preview)
    implementation(libs.compose.material3)
    implementation(libs.compose.material.icons)
    debugImplementation(libs.compose.ui.tooling)

    implementation(libs.hilt.android)
    ksp(libs.hilt.compiler)

    implementation(platform(libs.firebase.bom))
    implementation(libs.firebase.auth)
    implementation(libs.firebase.functions)
    implementation(libs.firebase.appcheck.playintegrity)
    debugImplementation(libs.firebase.appcheck.debug)

    implementation(libs.play.services.location)
    implementation(libs.kotlinx.coroutines.play.services)
    implementation(libs.naver.map)

    testImplementation(libs.junit)
}
