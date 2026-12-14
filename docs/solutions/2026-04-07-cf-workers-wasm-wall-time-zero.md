---
title: CpSolverResponse.wall_time is always 0 on Cloudflare Workers
date: 2026-04-07
tags: [cloudflare-workers, wasm, emscripten, cp-sat, timer, abseil]
---

# Problem

`CpSolverResponse.wall_time` returns `0.0` when the WASM module runs on Cloudflare Workers, despite the solve taking ~16s of actual wall time.

# Root Cause

CF Workers freezes `Date.now()` during synchronous execution.

Full call chain from C++ to the frozen clock:

```
WallTimer::Get()
  -> absl::GetCurrentTimeNanos()          [absl/time/clock.cc]
    -> GetCurrentTimeNanosFromSystem()     [get_current_time_posix.inc]
      -> clock_gettime(CLOCK_REALTIME)     [POSIX]
        -> __wasi_clock_time_get()         [Emscripten musl, clock_gettime.c]
          -> Date.now()                    [Emscripten library_wasi.js]
            -> FROZEN in CF Workers
```

CF Workers docs: *"Date.now() returns the time of the last I/O; it does not advance during code execution."* `performance.now()` behaves identically.

Since CP-SAT solving is pure synchronous CPU work (zero I/O), `Date.now()` returns the same value at `Start()` and `Get()`, so `wall_time = (X - X) * 1e-9 = 0.0`.

# Why it cannot be fixed in C++/WASM

Every timing API accessible from WASM bottlenecks through the same frozen JS clock:

| C/C++ API | Emscripten shim | JS backing |
|---|---|---|
| `clock_gettime(CLOCK_REALTIME)` | `__wasi_clock_time_get` | `Date.now()` |
| `clock_gettime(CLOCK_MONOTONIC)` | `__wasi_clock_time_get` | `performance.now()` |
| `gettimeofday()` | `emscripten_get_now` | `Date.now()` |

No Emscripten build flag or abseil configuration can bypass the CF Workers V8 isolate clock freeze.

# Solution

Measure wall time on the JS side, across the synchronous WASM call boundary:

```js
const t0 = Date.now();
const responseBytes = solver.solveCpModel(modelBytes);
const wallTimeMs = Date.now() - t0;
```

`Date.now()` advances between the two calls because returning from synchronous WASM execution constitutes an I/O boundary from the Workers runtime's perspective.

Ignore the `wall_time` field in `CpSolverResponse` — it will always be `0.0` on CF Workers.

# Scope

This affects any WASM module using time measurement on CF Workers, not just OR-Tools. The limitation is fundamental to the CF Workers runtime model.

Standard browser and Node.js environments are unaffected — `Date.now()` advances normally during synchronous execution there.
