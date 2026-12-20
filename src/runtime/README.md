# Runtime manager

`RuntimeManager` is the control-layer entry point for first-run checks and
managed installation. It returns host paths for persistence, while
`RuntimeComponentHealth` contains only UI-safe details.

## Integration

```ts
const runtime = new RuntimeManager(() => state.settings);

const inspection = await runtime.inspect();
// inspection.components is compatible with redactedState(...).components.
// inspection.runtimePatch is internal. Merge it only after user confirmation.

const install = await runtime.install({
  component: "ffmpeg", // or "python"
  installDirectory: selectedToolsDirectory,
  downloadDirectory: selectedDownloadDirectory,
  archivePath: optionalVerifiedLocalArchive,
  mode: "install", // or "repair"
  signal,
  onProgress(event) {
    // event: phase, percent, transferredBytes, totalBytes, message
  },
});
```

After `install()` succeeds, the caller persists `runtimePatch` through the
normal state repository. `installDirectory` must also be stored as
`settings.directories.tools`; this is what lets later checks rediscover the
managed binaries. Never return `inspection.resolved` or absolute paths through
the remote web status endpoint.

The QQ component is supplied by the host plugin. Inspect reports the base
placeholder; the host should replace the `qq` entry with the live service
status before calling `redactedState`.

## Managed packages

The built-in manifest pins Windows x64 FFmpeg 9.0.2 and Python 3.11.9 base.
Python is deliberately a base runtime: it does not imply that `torch`,
`faiss`, RVC, MSST, or model weights are installed. Those remain explicit user
imports with their own dependency and license decisions until curated,
asset-specific manifests are available.

RVC and MSST remain explicit installs because their Python dependencies and
model weights need asset-specific licensing and manifest decisions. The
manager performs a bounded, symlink-free scan below the selected tools
directory and configured discovery roots, recognizes common FFmpeg/MSST/RVC
layouts, and proposes a settings patch. Missing GPU drivers, MSST, and RVC are
given official download/import actions rather than being advertised as
one-click packages.

## Safety properties

- HTTPS release URLs and redirect origins are allowlisted.
- Every archive is size-checked and SHA-256 verified before ZIP parsing.
- ZIP extraction rejects traversal, absolute paths, symlinks, duplicates,
  ZIP64/encrypted entries, unusual compression ratios and CRC failures.
- Downloads live in a `.part` file under the user-selected directory and resume
  with validated HTTP ranges.
- Installed trees are staged, tested with `shell: false`, and swapped with a
  backup journal. Interrupted or failed activation rolls back.
- Cancellation and network failures preserve resumable downloads; checksum
  failures delete corrupt downloads.
