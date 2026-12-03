# Native OpenCode assets (macOS arm64)

This private dependency lock is for the isolated OpenCode worker, not Electron
Main, the renderer, or the other assistant connections. The stock SDK owns model
turns, tools, and session storage. The worker gets no account credential,
external network connection, or real workspace mount.

For a **local qualification build**:

```sh
node scripts/prepare-opencode-native.mjs
GOGA_BUILD_NATIVE_OPENCODE=1 npm run build
npm run package:release -- --arm64
```

Use a clean build directory on Apple Silicon with Node 24. The preparation
command installs the locked SDK, verifies the official ripgrep archive,
compiles the shell carrier, and signs and seals the private resources. Pass the
official archive as an argument for offline archive staging; the npm lock
still requires a populated cache or registry access. The manual Release
workflow offers the same candidate without enabling publication or changing
the default release. The application does not download these tools.

For auditing individual steps:

1. Install this exact lock in a disposable directory with
   `npm ci --ignore-scripts --omit=dev` on Apple Silicon. Do not resolve new
   dependencies during a package build or on an end user's machine.
2. Stage that module directory and `src/native/opencode-sdk-worker.mjs` with
   `scripts/stage-opencode-sdk-assets.mjs` into an isolated build's
   `dist-electron` resource directory. Include the compiled
   `opencode-shell-client` from `src/native/opencode-shell-client.c` for Bash
   acceptance. The stager excludes the disabled GitLab provider and its nested
   dependencies. Keep package licenses with the staged assets.
3. Sign and verify the native executables, then rerun the stager with `--seal`
   and the staged SDK root. Embed the resulting exact SHA-256 in Main **in the
   isolated build only** and compile Main before packaging. Never edit the
   resources or sign a child again after sealing.
4. The existing packaging hook copies the verified asset tree outside ASAR and
   omits the Linux Docker guest for a native-qualified build. Verify the
   outer application signature and run acceptance from that bundle without
   Docker. The old OpenCode connection runtime is independent.

Run the worker regression with the same staged assets, before a live test:

```sh
node scripts/assistant-smoke/opencode-sdk-denial-smoke.mjs \
  "$STAGED_SDK_ROOT/worker.mjs" "$STAGED_SDK_ROOT/node_modules"
```

It uses synthetic model responses to check that a nonzero Bash result and a
subsequent ineligible tool request do not interrupt the turn or replay Bash.

The production seal must remain unset until signed-build parity and a real
ChatGPT session have been verified. A signed build is not by itself an
authorization to change the default.
