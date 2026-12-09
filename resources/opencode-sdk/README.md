# Native OpenCode assets (macOS arm64)

This lockfile is for the ChatGPT OpenCode worker on Apple Silicon, not
Electron Main, the renderer or the separate OpenCode ACP connection. The
stock SDK owns model turns, tools and conversation state. Desktop keeps
account credentials in the model gateway; the direct worker operates in the
selected working copy. Do not treat the working directory as a filesystem
security boundary. Intel packaging does not enable or stage this SDK.

To reproduce the ARM64 release configuration in a clean build directory on
Apple Silicon with Node 24:

```sh
export GOGA_BUILD_NATIVE_OPENCODE=1 GOGA_BUILD_DIRECT_OPENCODE=1
node scripts/prepare-opencode-native.mjs
npm run build
npm run package:release -- --arm64
```

Preparation verifies the pinned ripgrep archive, installs the locked SDK,
compiles the shell carrier, signs the native executables and seals the
resource tree. Pass the pinned ripgrep archive as an argument for offline
archive staging; npm still needs its locked packages in the cache or registry.
Neither the SDK nor these tools are fetched when the user starts the app.

For auditing individual steps:

1. Install this exact lock in a disposable directory with
   `npm ci --ignore-scripts --omit=dev` on Apple Silicon. Do not resolve new
   dependencies during a package build or on an end user's machine.
2. Stage that module directory and `src/native/opencode-sdk-worker.mjs` with
   `scripts/stage-opencode-sdk-assets.mjs` into an clean build's
   `dist-electron` resource directory. Include the compiled
   `opencode-shell-client` from `src/native/opencode-shell-client.c` for Bash
   acceptance. The stager excludes the disabled GitLab provider and its nested
   dependencies. Keep package licenses with the staged assets.
3. Sign and verify the native executables, then rerun the stager with `--seal`
   and the staged SDK root. Embed the resulting exact SHA-256 in Main **at
   build time** and compile Main before packaging. Never edit the
   resources or sign a child again after sealing.
4. The existing packaging hook copies the verified asset tree outside ASAR and
   omits the Linux Docker guest for a native build. Verify the
   outer application signature and run acceptance from that bundle without
   Docker. The old OpenCode connection runtime is independent.

Run the worker regression with the same staged assets, before a live test:

```sh
node scripts/assistant-smoke/opencode-sdk-denial-smoke.mjs \
  "$STAGED_SDK_ROOT/worker.mjs" "$STAGED_SDK_ROOT/node_modules"
```

It uses synthetic model responses to check that a nonzero Bash result and a
subsequent ineligible tool request do not interrupt the turn or replay Bash.

Before publishing a change to the default route, check a signed build and a
real ChatGPT conversation. The automated release gate sends two messages
through the mounted app with a local model fixture; it does not log in to
ChatGPT and is not a replacement for the live-account check.
