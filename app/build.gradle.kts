plugins { id("com.android.application") }

android {
    namespace = "com.narayanmart.examtimecalculator"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.narayanmart.examtimecalculator"
        minSdk = 23
        targetSdk = 35
        versionCode = 1
        versionName = "1.0.0"
    }

    signingConfigs {
        create("release") {
            val storeFilePath = providers.environmentVariable("ANDROID_KEYSTORE_FILE").orNull
                ?.takeIf(String::isNotBlank)
                ?: error("ANDROID_KEYSTORE_FILE must be set for release signing")
            val releaseStoreFile = project.file(storeFilePath).canonicalFile
            check(releaseStoreFile.isFile) { "Release keystore file does not exist: $releaseStoreFile" }
            storeFile = releaseStoreFile

            storePassword = providers.environmentVariable("ANDROID_STORE_PASSWORD").orNull
                ?.takeIf(String::isNotBlank)
                ?: error("ANDROID_STORE_PASSWORD must be set for release signing")
            keyAlias = providers.environmentVariable("ANDROID_KEY_ALIAS").orNull
                ?.takeIf(String::isNotBlank)
                ?: error("ANDROID_KEY_ALIAS must be set for release signing")
            keyPassword = providers.environmentVariable("ANDROID_KEY_PASSWORD").orNull
                ?.takeIf(String::isNotBlank)
                ?: error("ANDROID_KEY_PASSWORD must be set for release signing")

        }
    }

    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("release")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

