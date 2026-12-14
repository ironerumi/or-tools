---
title: Emscripten WASM in Cloudflare Workers — eliminating eval/new Function
date: 2026-03-31
tags: [emscripten, cloudflare-workers, wasm, embind]
---

# Problem

Emscripten's Embind generates invoker functions via `new Function()` at runtime. Cloudflare Workers blocks all dynamic code generation (`eval`, `new Function`), causing `EvalError: Code generation from strings disallowed for this context`.

Additionally, Emscripten's default environment detection (`ENVIRONMENT_IS_NODE`) misidentifies CF Workers with `nodejs_compat_v2` as Node.js, causing `createRequire(import.meta.url)` to fail.

# Solution

Two Emscripten link flags:

```cmake
-sDYNAMIC_EXECUTION=0    # switch-based dispatch instead of new Function()
-sENVIRONMENT=web,worker # strips Node.js detection code entirely
```

# Key Insights

- `-sDYNAMIC_EXECUTION=0` generates switch-based dispatch at compile time. Handles all Embind edge cases (destructors, class methods, overloads).
- `-sENVIRONMENT=web,worker` strips `createRequire` and Node.js-specific code paths. A residual `ENVIRONMENT_IS_NODE` variable declaration remains but evaluates to `false` in CF Workers (no `globalThis.process`).
- Node.js tests still pass with `ENVIRONMENT=web,worker` as long as you use the `instantiateWasm` override pattern (bypasses Emscripten's default WASM loading which is environment-dependent).
- These flags are preferable to downstream runtime patches (replacing `createJsInvoker`, forcing `ENVIRONMENT_IS_NODE=false`) which break on WASM updates.
