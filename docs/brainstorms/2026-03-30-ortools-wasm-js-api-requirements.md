---
date: 2026-03-30
topic: ortools-wasm-js-api
---

# OR-Tools WASM with JS/TS API

## Problem Frame

OR-Tools is a powerful C++ optimization library with Python/Java/.NET bindings but no path for edge/serverless runtimes. The goal is to run OR-Tools (CP-SAT + GLOP) inside Cloudflare Durable Objects (dynamic workers) — enabling optimization-as-a-service at the edge without managing dedicated solver infrastructure.

OR-Tools already has an experimental Emscripten build (`cmake/docker/web/Dockerfile`) that compiles the C++ core to WASM. The missing piece is a JS/TS API layer and packaging compatible with the Cloudflare Workers runtime (V8 isolates).

## Requirements

**Solver API**
- R1. Expose a `solveCpModel` function that accepts serialized `CpModelProto` bytes and returns serialized `CpSolverResponse` bytes
- R2. Expose a `solveLinearModel` function that accepts serialized `MPModelProto` bytes and returns serialized `MPSolutionResponse` bytes
- R3. Support solver parameters (time limits, num workers, etc.) via serialized `SatParameters` / solver-specific config bytes
- R4. GLOP must be available as the LP backend (built-in, no external solver deps)

**Cloudflare Workers Compatibility**
- R5. WASM module must be importable in Cloudflare Workers (static import or `WebAssembly.instantiate`)
- R6. Solve must complete within Durable Object CPU time limits (30s default, extendable) — expose time limit parameter
- R7. Total WASM module size must fit within Cloudflare Workers limits (check current limits during planning)

**Packaging & Distribution**
- R8. Distribute as an npm package with TypeScript type declarations
- R9. Ship protobuf definitions (.proto files or pre-generated JS/TS types) for CpModelProto, CpSolverResponse, MPModelProto, MPSolutionResponse, and SatParameters so consumers can construct/parse models
- R10_. WASM binary must be importable as an ES module (Cloudflare Workers convention)

**Build Infrastructure**
- R11. Build on the existing Emscripten Docker infrastructure (`cmake/docker/web/`)
- R12. Add Embind C++ wrapper as the bridge between JS and OR-Tools C++ API
- R13. CI workflow for automated WASM builds (extend existing `amd64_web.yml`)

## Success Criteria

- A Cloudflare Durable Object can import the WASM module, send a serialized CpModelProto, and receive a valid CpSolverResponse
- Same for MPModelProto → MPSolutionResponse via GLOP
- Module loads and executes within Cloudflare Workers resource limits
- The package builds reproducibly via the Docker-based Emscripten toolchain

## Scope Boundaries

- No Python/Pyodide integration — JS/TS API only
- No third-party solver backends (SCIP, HiGHS, COIN-OR, GLPK) — GLOP only for LP
- No programmatic model-builder API in JS (models arrive as protobuf bytes)
- No streaming/incremental solve progress callbacks (solve is fire-and-forget, return result)
- No multi-threading within WASM (Cloudflare Workers don't support SharedArrayBuffer) — single-threaded solve only
- No browser-specific features (Web Workers, DOM, etc.) — target is V8 isolate runtime

## Key Decisions

- **JS/TS API instead of Pyodide**: Eliminates Python runtime overhead (~10MB+), avoids pybind11/SWIG-to-WASM complexity, results in a smaller and simpler package
- **Protobuf-in/protobuf-out instead of programmatic API**: Models are defined elsewhere; the Durable Object is a solver execution engine only. Minimal JS API surface, no need to replicate the model-builder in JS
- **Embind over ccall/cwrap**: Embind provides cleaner JS interop, automatic memory management for typed arrays, and better TypeScript ergonomics
- **Cloudflare Durable Objects as target runtime**: V8 isolate with WASM support, stateful edge compute, no browser APIs needed

## Dependencies / Assumptions

- Emscripten toolchain can compile OR-Tools + protobuf + abseil to WASM (validated by existing experimental build)
- Consumers use protobuf-js or similar to serialize models before passing to the solver
- Single-threaded WASM solve performance is acceptable for the target problem sizes (CP-SAT without multi-threading will be slower than native)
- Cloudflare Workers WASM module size and memory limits are sufficient for OR-Tools (needs verification during planning)

## Outstanding Questions

### Resolve Before Planning
(none)

### Deferred to Planning
- [Affects R3][Needs research] Which SatParameters fields are meaningful in single-threaded WASM mode? (e.g., `num_workers` is irrelevant)
- [Affects R9][Technical] Should we ship pre-generated protobuf-js types, or just the .proto files and let consumers generate their own?
- [Affects R12][Technical] Exact Embind API design — should solve functions accept/return `Uint8Array` directly or use Emscripten's `HEAPU8` with pointer+length?
- [Affects R7][Needs research] What's the actual WASM binary size for CP-SAT + GLOP + protobuf + abseil? Does it fit Cloudflare Workers limits?
- [Affects R5][Needs research] Current Cloudflare Workers WASM module size limits, memory limits, and WASM import patterns for Durable Objects
- [Affects R10_][Technical] Emscripten output format — ES module (`-sEXPORT_ES6`) vs CommonJS, and compatibility with Cloudflare's wrangler bundler

## Next Steps

-> `/ce:plan` for structured implementation planning
