# Kotlin local candidate: component-by-component notice inventory

**Engineering evidence, not clearance to distribute.** The SHA-256 of each original JAR, exact embedded notice filenames, Maven license descriptor and available source URL/digest are in [the machine-readable inventory](./kotlin-notice-inputs.json). All 34 Maven artifacts matched the published binary checksum; 33 corresponding source JARs were downloaded and hashed. The other Maven artifact is an empty compatibility JAR. The four non-Central artifacts are attributed individually below. Sources held by a qualification builder are not source delivered to users: ordinary packages exclude Kotlin.

The local app includes the pinned original license report, upstream MIT terms, Fernflower's license statement, the source-roots patch, and Darwin JNI extraction/signing change record. It does not yet include a complete release notice/source pack. “No separate notice entry” means no matched LICENSE/NOTICE/COPYING/about file in the JAR, not that the component is unlicensed.

| Input component | Upstream declaration | Notice retained within JAR or candidate | Sources | Remaining check or delivery |
|---|---|---|---|---|
| annotations-13.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match upstream copyright/NOTICE where applicable; no separate in-JAR full notice. |
| checker-qual-3.43.0.jar | MIT | LICENSE.txt | Pinned source JAR | Retain existing embedded license text. |
| error_prone_annotations-2.28.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match upstream copyright/NOTICE where applicable; no separate in-JAR full notice. |
| exposed-core-0.37.3.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| exposed-dao-0.37.3.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| exposed-jdbc-0.37.3.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| failureaccess-1.0.2.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match upstream copyright/NOTICE where applicable; no separate in-JAR full notice. |
| fernflower-1.0.jar | Apache-2.0 | fernflower-license.txt | Identical vendor binary in fwcd tree, not corresponding source | POM links moving IntelliJ branch, no specific decompiler revision. |
| google-java-format-1.8.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match upstream copyright/NOTICE where applicable; no separate in-JAR full notice. |
| gson-2.10.1.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match upstream copyright/NOTICE where applicable; no separate in-JAR full notice. |
| guava-33.3.0-jre.jar | Apache-2.0 | LICENSE | Pinned source JAR | Retain existing embedded license text. |
| h2-1.4.200.jar | MPL-2.0 or EPL-1.0 | no separate notice entry | Pinned source JAR | Choose applicable source/notice delivery route; no sources in local app. |
| jcommander-1.78.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match upstream copyright/NOTICE where applicable; no separate in-JAR full notice. |
| jline-3.24.1.jar | BSD-3-Clause (manifest) | no separate notice entry | Pinned source JAR | JLine aggregate JAR: retain exact BSD copyright, not just the POM URL. |
| jna-4.2.2.jar | LGPL-2.1 / Apache-2.0 | no separate notice entry | Pinned source JAR | Older stand-alone JNA, not the selected JNI version; preserve dual-license attribution and identify removed native. |
| jsr305-3.0.2.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match upstream copyright/NOTICE where applicable; no separate in-JAR full notice. |
| kotlin-compiler-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Shaded JNA/Jansi traced below; reconcile Kotlin/IntelliJ subcomponents with upstream third-party notices. |
| kotlin-reflect-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlin-sam-with-receiver-compiler-plugin-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlin-script-runtime-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlin-scripting-common-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlin-scripting-compiler-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlin-scripting-compiler-impl-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlin-scripting-jvm-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlin-scripting-jvm-host-unshaded-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlin-stdlib-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlin-stdlib-jdk7-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlin-stdlib-jdk8-2.1.0.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| kotlinx-coroutines-core-jvm-1.6.4.jar | Apache-2.0 | no separate notice entry | Pinned source JAR | Match attributions with versioned upstream report. |
| ktfmt-b5d31d1.jar | Apache-2.0 (fork LICENSE) | no separate notice entry | Pinned fwcd/ktfmt fork source | Exact fork commit declared by fwcd; JAR embeds 0.35-SNAPSHOT. Reconcile fork notices. |
| listenablefuture-9999.0-empty-to-avoid-conflict-with-guava.jar | Apache-2.0 | no separate notice entry | Empty compatibility JAR (0 class files) | Keep Maven metadata with Guava; no implementation to source. |
| org.eclipse.lsp4j-0.21.2.jar | EPL-2.0 | about.html | Pinned source JAR | Signed archive untouched; provide valid EPL-2.0 source availability information and full terms. |
| org.eclipse.lsp4j.jsonrpc-0.21.2.jar | EPL-2.0 | about.html | Pinned source JAR | Signed archive untouched; provide valid EPL-2.0 source availability information and full terms. |
| server-1.3.13.jar | MIT | fwcd-MIT.txt | Pinned fwcd 1.3.13 tree | Modified shared class is supplied separately and marked. |
| shared-1.3.13.jar | MIT | fwcd-MIT.txt | Pinned fwcd 1.3.13 tree | Modified shared class is supplied separately and marked. |
| slf4j-api-1.7.25.jar | MIT | no separate notice entry | Pinned source JAR | Match upstream copyright/NOTICE where applicable; no separate in-JAR full notice. |
| sqlite-jdbc-3.41.2.1.jar | Apache-2.0 | LICENSE, LICENSE.zentus | Pinned source JAR | Retain bundled Zentus/Xerial licenses, Darwin native change notice and SQLite/native component attributions. |
| trove4j-1.0.20200330.jar | LGPL-2.1 | no separate notice entry | Pinned source JAR | Pinned 206-source JAR and version-matched build/template tree; no corresponding-source pack/offer shipped. |

### Additional and embedded components

- **Source-roots overlay:** built from the pinned fwcd MIT tree and the [disclosed patch](./kotlin/source-roots.patch); retain the upstream copyright and modification notice.
- **JetBrains JNA 5.9.0.26** in kotlin-compiler is distinct from stand-alone JNA 4.2.2. Both original Mac JNI members match the official [JetBrains artifact](https://packages.jetbrains.team/maven/p/ij/intellij-dependencies/org/jetbrains/intellij/deps/jna/jna/5.9.0.26/jna-5.9.0.26.pom) byte-for-byte. The POM offers LGPL-2.1-or-later or Apache-2.0. Java sources are pinned. Still assemble the selected terms and libffi/native attributions; a source JAR is not proof of a full native build source pack.
- **Jansi 2.4.0:** both original Darwin slices match the [2.4.0 Maven binary](https://repo.maven.apache.org/maven2/org/fusesource/jansi/jansi/2.4.0/); exact Java sources pinned. Retain Jansi/native attributions and the local extraction/re-signing record.
- **Kotlin compiler shaded classes:** the [2.1.0 third-party notices](https://github.com/JetBrains/kotlin/tree/v2.1.0/license/third_party) cover more than the bundled server's HTML report. Map applicable notices to this specific compiler JAR, not just the top-level Apache license.
- **Trove4J:** the 206-file Java source JAR is pinned. The [upstream revision](https://github.com/JetBrains/intellij-deps-trove4j/tree/c08db9d834c03142d11435369446a978056c0da3) declares version 1.0.20200330 and contains license, templates and build scripts. Its 26 directly checked-in Java files match byte-for-byte; remaining 180 Java files are generated. Verify generation and include an appropriate corresponding-source delivery route and terms.
- **Fernflower:** fwcd's tagged tree contains a byte-identical 1.0 binary, not the decompiler's source. The included POM links the unversioned [IntelliJ decompiler](https://github.com/JetBrains/intellij-community/tree/master/plugins/java-decompiler/engine). Exact source revision not verified.
- **JDK/Gradle** are project prerequisites and are not redistributed. This is not a determination about any user-supplied project dependency.
