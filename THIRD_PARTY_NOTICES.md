# Third-party notices / provenance

This package is an independent wrapper around components shipped with the installed DeepSeek Harness (DSH) desktop app. The binaries under `bin/dsh-cua-windows/` are copied unmodified from:

- Product: DeepSeek Harness `0.3.0-rc.5` (installed under `%LOCALAPPDATA%\Programs\DeepSeek Harness`)
- npm package: `@deepseek-ai/dsh-cua-windows` version `0.3.0-rc.5`
- Package metadata declares: **license MIT**, repository `https://github.com/deepseek-ai/deepseek-harness`, directory `packages/computer-use/cua-windows`
- Source file: `resources/app.asar.unpacked/dsh/node_modules/@deepseek-ai/dsh-cua-windows/native/bin/win-x64/`
- Original helper SHA-256 (also used by the client as the `runtimeKey`):
  `155ea54dac1120a497b1f49a3ba3bc3f6be4c2e5fb63e5edcb326c34269372a7`
- Omitted from the copy: `*.pdb` debug symbols and `dsh-cua-windows.log` runtime log.

The wrapper source (`src/*.mjs`, `scripts/*.mjs`) was written independently, using only Node.js built-ins. The JSONL protocol details and parameter shapes were derived from the installed DSH packages `@deepseek-ai/dsh-cua` and `@deepseek-ai/dsh-cua-windows` (same version, MIT per their package metadata).

The copied native payload also contains .NET runtime helper assemblies and third-party libraries, including (file names as shipped):

- `dsh-cua-windows.exe`, `CuaProtocol.dll`
- `Humanizer.dll`
- `Json.More.dll`, `JsonPointer.Net.dll`, `JsonSchema.Net.dll`
- `Microsoft.WindowsAPICodePack*.dll`
- `System.Buffers.dll`, `System.CommandLine.dll`, `System.Collections.Immutable.dll`, `System.ComponentModel.Annotations.dll`, `System.IO.Pipelines.dll`, `System.Memory.dll`, `System.Numerics.Vectors.dll`, `System.Runtime.CompilerServices.Unsafe.dll`, `System.Text.Encodings.Web.dll`, `System.Text.Json.dll`, `System.Threading.Tasks.Extensions.dll`
- `Microsoft.Bcl.AsyncInterfaces.dll`
- satellite resource assemblies under `cs/`, `de/`, `es/`, `fr/`, `it/`, `ja/`, `ko/`, `pl/`, `pt-BR/`, `ru/`, `tr/`, `zh-Hans/`, `zh-Hant/`

Those DLLs are included as part of the DSH native CUA payload and remain subject to their own licenses and copyrights (e.g. MIT for .NET runtime libraries and many third-party libraries). They were not rebuilt, signed, or modified here. If you redistribute this package publicly, review the upstream DSH license and the transitive NuGet package licenses yourself. The author of this wrapper is not affiliated with DeepSeek.

The DSH documentation/source repositories are referenced only for attribution:
`https://github.com/deepseek-ai/deepseek-harness`

## Inspiration & ported algorithms (`Lenfaa/sayhand`)

Portions of the v0.4.0 visual grounding, streaming action parser, and frame settle subsystems in `src/crops.mjs`, `src/deepseek-responses.mjs`, and `src/settle.mjs` were ported from or inspired by **`Lenfaa/sayhand`**:

- Repository: `https://github.com/Lenfaa/sayhand`
- `src/crops.mjs`: Ported `kept(w, h)` lossless 42x42 tokenization resizing, `show_press` 400x300 crosshair crop, and `look_closer` region magnification from `sayhand/src/crops.rs` and `sayhand/src/frame.rs`.
- `src/deepseek-responses.mjs`: Ported incremental JSON parsing for DeepSeek `/responses` streaming tool/action output and lenient action normalization from `sayhand/src/action.rs`.
- `src/settle.mjs`: Ported `FrameStore::settle` / `Settle::patient` post-action screen settling heuristics from `sayhand/src/frame.rs`.
