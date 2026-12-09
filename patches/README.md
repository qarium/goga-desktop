# YAML highlighting correction

`lezer-yaml-1.0.4.patch` fixes the ready-made @lezer/yaml parser used by
@codemirror/lang-yaml. In block context, a leading `-` or `?` is an indicator
only when followed by a YAML separator. Otherwise it must take the existing
plain-key detection branch. The previous dispatch skipped it, rejected valid
`->Type:` keys and desynchronized the following quoted signature.

Only those two dispatch conditions change, in both ESM and CommonJS exports.
No source rewriting, regex signature parsing, schema interpretation, new YAML
engine or synchronous whole-document CST pass is introduced. The original
incremental parser, highlighting tags, license and other behavior are kept.

Upstream source: https://github.com/lezer-parser/yaml/blob/main/src/tokens.js
Upstream version:1.0.4 (MIT; Marijn Haverbeke and contributors).

`npm ci` applies this patch through `postinstall` using the standard macOS/Linux
`/usr/bin/patch` tool. Version and before/after SHA256 are checked, and a failed
or partial application fails the install, rather than silently using a broken
or unknown parser. Repeated application is a no-op. No network is needed.

When upgrading @lezer/yaml, first verify the indicator-key regressions. Remove
this patch and its install hook when the upstream correction is available;
otherwise review the new source and regenerate the patch/hashes explicitly.

# macOS build: bound the signing walk

`electron-osx-sign-1.3.3.patch` fixes descriptor exhaustion during discovery
of nested binaries in macOS bundles with many resources (e.g. Pyright stubs).
Upstream `@electron/osx-sign` 1.3.3 (BSD-2-Clause) starts every sibling scan
concurrently, recursively. Its `isbinaryfile` 4.0.10 path overload starts a
close but resolves without waiting for it.

The patch walks entries sequentially, in the original sibling and bundle
postorder. It supplies the same first 512 bytes and actual bytes-read count to
the same binary classifier, closing the handle in `finally` before continuing.
Nothing is excluded: bundle discovery, .cstemp handling, codesign targets and
signature checks are unchanged. Only the build dependency is patched, not any
shipped runtime or user data.

`npm ci` applies the local patch alongside the YAML patch after verifying the
versions and SHA-256 of the patch and original/patched signer file. The macOS
afterPack hook checks the patch is already present, including standalone builds
that did not run install scripts. On a signer update, first verify the low-FD
walk and identical signing targets; remove this patch when no longer necessary.
