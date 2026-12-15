pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
        // NAVER Maps Android SDK 공식 저장소
        maven("https://repository.map.naver.com/archive/maven")
    }
}
rootProject.name = "FriendLocation"
include(":app")
