// Gradle 8.9+ / AGP 8.7
tasks.register<Delete>("clean") {
    delete(rootProject.layout.buildDirectory)
}
