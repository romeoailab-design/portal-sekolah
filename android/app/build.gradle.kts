plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

val defaultSchoolUrlProp = (project.findProperty("defaultSchoolUrl") as String?)?.trim() ?: ""
val appDisplayNameProp = (project.findProperty("appDisplayName") as String?)?.trim()?.ifEmpty { "EduOS Sekolah" } ?: "EduOS Sekolah"
val dipowagirUrlProp = (project.findProperty("dipowagirSchoolUrl") as String?)?.trim()?.ifEmpty { "https://dipowagir.sch.id" } ?: "https://dipowagir.sch.id"
val dipowagirAppNameProp = (project.findProperty("dipowagirAppName") as String?)?.trim()?.ifEmpty { "EduOS" } ?: "EduOS"

android {
    namespace = "id.eduos.portal"
    compileSdk = 35

    defaultConfig {
        applicationId = "id.eduos.portal"
        minSdk = 24
        targetSdk = 35
        versionCode = 6
        versionName = "1.2.1"
    }

    flavorDimensions += "school"
    productFlavors {
        create("universal") {
            dimension = "school"
            applicationId = "id.eduos.portal"
            resValue("string", "app_name", appDisplayNameProp)
            buildConfigField("String", "DEFAULT_SCHOOL_URL", "\"${defaultSchoolUrlProp.replace("\"", "\\\"")}\"")
        }
        create("dipowagir") {
            dimension = "school"
            applicationId = "id.eduos.portal.dipowagir"
            resValue("string", "app_name", dipowagirAppNameProp)
            buildConfigField("String", "DEFAULT_SCHOOL_URL", "\"${dipowagirUrlProp.replace("\"", "\\\"")}\"")
        }
    }

    signingConfigs {
        val ksPath = System.getenv("ANDROID_KEYSTORE_PATH")
        val ksPass = System.getenv("ANDROID_KEYSTORE_PASSWORD")
        val keyAliasEnv = System.getenv("ANDROID_KEY_ALIAS")
        val keyPassEnv = System.getenv("ANDROID_KEY_PASSWORD")
        if (!ksPath.isNullOrBlank() && !ksPass.isNullOrBlank() && !keyAliasEnv.isNullOrBlank() && !keyPassEnv.isNullOrBlank()) {
            create("release") {
                storeFile = file(ksPath)
                storePassword = ksPass
                keyAlias = keyAliasEnv
                keyPassword = keyPassEnv
            }
        }
    }

    buildTypes {
        debug {
            isMinifyEnabled = false
            applicationIdSuffix = ""
        }
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release") ?: signingConfigs.getByName("debug")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro"
            )
        }
    }

    buildFeatures {
        buildConfig = true
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }
}

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.browser:browser:1.8.0")
    implementation("androidx.swiperefreshlayout:swiperefreshlayout:1.1.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation(platform("com.google.firebase:firebase-bom:33.7.0"))
    implementation("com.google.firebase:firebase-messaging-ktx")
    testImplementation("junit:junit:4.13.2")
}

// Apply Google Services plugin conditionally so local/CI APK builds succeed even before
// google-services.json includes a specific flavor's applicationId.
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}
