import com.android.build.api.artifact.ScopedArtifact
import com.android.build.api.variant.ScopedArtifacts

// A release (R8) app that takes the runtime from Maven by its coordinates and checks it on a device. It logs each
// check under the tag NSExactTest and shows the TextView the JS made.
plugins {
    id("com.android.application")
}

android {
    namespace = "org.nativescript.exact.runtimetest"
    compileSdk { version = release(37) { minorApiLevel = 2 } }

    defaultConfig {
        applicationId = "org.nativescript.exact.runtimetest"
        minSdk = 29
        targetSdk = 36
        versionCode = 1
        versionName = "0.1.0"
        ndk { abiFilters += "arm64-v8a" }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"))
            // Installable without a release key; this app is never distributed.
            signingConfig = signingConfigs.getByName("debug")
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
}

val metadataGenerator by configurations.creating {
    isCanBeConsumed = false
    attributes { attribute(Usage.USAGE_ATTRIBUTE, objects.named(Usage.JAVA_RUNTIME)) }
}

dependencies {
    metadataGenerator(project(":metadata-generator"))
    implementation("org.nativescript.exact:runtime:${providers.gradleProperty("runtimeVersion").getOrElse("0.1.0")}")
}

// The Mac's hermesc from the same pinned release as the runtime's VM (Cargo's cache, filled by any Exact build for
// the Mac); the Android bundle's own bin/hermesc is a Linux binary.
val hermesc = providers.gradleProperty("hermesc").map { file(it) }.getOrElse(file(
    "${System.getProperty("user.home")}/.cargo/hermes-lean-sys/hermes-vanilla-d412d3bd8512-v7/" +
        "19eb7756be608f262acf88964a4710e4399211ce1e9923e1228380368d7aa650/bin/hermesc"))

abstract class CompileBytecode : DefaultTask() {
    @get:InputFile @get:PathSensitive(PathSensitivity.NONE) abstract val compiler: RegularFileProperty
    @get:InputFile @get:PathSensitive(PathSensitivity.RELATIVE) abstract val source: RegularFileProperty
    @get:OutputDirectory abstract val outputDir: DirectoryProperty
    @get:javax.inject.Inject abstract val exec: ExecOperations

    @TaskAction
    fun compile() {
        exec.exec {
            commandLine(compiler.get().asFile, "-emit-binary", "-O",
                "-out", outputDir.get().asFile.resolve("bytecode.hbc"), source.get().asFile)
        }
    }
}

androidComponents {
    onVariants { variant ->
        val task = tasks.register<CompileBytecode>("compileBytecode${variant.name.replaceFirstChar { it.uppercase() }}") {
            compiler.set(hermesc)
            source.set(file("src/main/js/bytecode.js"))
        }
        variant.sources.assets?.addGeneratedSourceDirectory(task, CompileBytecode::outputDir)
    }
}

/**
 * The three .dat files describing every class this app's JS can name: the SDK at compileSdk, the runtime AAR and this
 * app's own classes. Unfiltered, as scripts/nsx-android.mjs's are not: these checks name classes from strings.
 */
abstract class GenerateMetadata : DefaultTask() {
    @get:InputFile @get:PathSensitive(PathSensitivity.NONE) abstract val androidJar: RegularFileProperty
    @get:InputFiles @get:PathSensitive(PathSensitivity.RELATIVE) abstract val libraryJars: ConfigurableFileCollection
    @get:InputFiles @get:PathSensitive(PathSensitivity.RELATIVE) abstract val classJars: ListProperty<RegularFile>
    @get:InputFiles @get:PathSensitive(PathSensitivity.RELATIVE) abstract val classDirs: ListProperty<Directory>
    @get:Classpath abstract val generatorClasspath: ConfigurableFileCollection
    @get:OutputDirectory abstract val outputDir: DirectoryProperty
    @get:Internal abstract val workDir: DirectoryProperty
    @get:javax.inject.Inject abstract val exec: ExecOperations

    @TaskAction
    fun generate() {
        val work = workDir.get().asFile.apply { deleteRecursively(); mkdirs() }
        val out = outputDir.get().asFile.resolve("nativescript-metadata").apply { deleteRecursively(); mkdirs() }
        val classes = classDirs.get().map { it.asFile }.filter { it.exists() }
        val inputs = listOf(androidJar.get().asFile) + libraryJars.files + classJars.get().map { it.asFile } + classes
        // The generator takes its arguments as files in its working directory.
        work.resolve("mdg-java-dependencies.txt").writeText(inputs.joinToString("\n") { it.absolutePath } + "\n")
        work.resolve("mdg-java-out.txt").writeText(
            classes.flatMap { dir -> dir.walk().filter { it.extension == "class" }.toList() }
                .joinToString("\n") { it.absolutePath } + "\n")
        work.resolve("mdg-output-dir.txt").writeText(out.absolutePath + "\n")
        exec.javaexec {
            classpath = generatorClasspath
            mainClass.set("com.telerik.metadata.Generator")
            workingDir = work
        }.assertNormalExitValue()
    }
}

androidComponents {
    onVariants { variant ->
        val name = variant.name.replaceFirstChar { it.uppercase() }
        val task = tasks.register<GenerateMetadata>("generateNativeScriptMetadata$name") {
            androidJar.set(androidComponents.sdkComponents.sdkDirectory.map { it.file("platforms/android-37.2/android.jar") })
            libraryJars.from(variant.runtimeConfiguration.incoming.artifactView {
                attributes { attribute(Attribute.of("artifactType", String::class.java), "android-classes-jar") }
            }.files)
            generatorClasspath.from(metadataGenerator)
            workDir.set(layout.buildDirectory.dir("intermediates/nativescript-metadata-work/${variant.name}"))
        }
        variant.artifacts.forScope(ScopedArtifacts.Scope.PROJECT)
            .use(task)
            .toGet(ScopedArtifact.CLASSES, GenerateMetadata::classJars, GenerateMetadata::classDirs)
        variant.sources.assets?.addGeneratedSourceDirectory(task, GenerateMetadata::outputDir)
    }
}
