---
title: "feat: Add WASM build with JS/TS API for Cloudflare Workers"
type: feat
status: active
date: 2026-03-30
origin: docs/brainstorms/2026-03-30-ortools-wasm-js-api-requirements.md
deepened: 2026-03-30
---

# feat: Add WASM build with JS/TS API for Cloudflare Workers

## Overview

Add an Embind-based JS/TS API to the existing experimental Emscripten build, producing an npm-distributable WASM package that runs OR-Tools (CP-SAT + GLOP) inside Cloudflare Durable Objects.

## Problem Frame

OR-Tools has no path for edge/serverless runtimes. The existing experimental Emscripten build (`cmake/docker/web/Dockerfile`) compiles the C++ core to WASM but exposes no JavaScript API. This plan adds the Embind wrapper, CF Workers-compatible packaging, and build infrastructure to close that gap. (see origin: `docs/brainstorms/2026-03-30-ortools-wasm-js-api-requirements.md`)

## Requirements Trace

- R1. `solveCpModel(bytes) -> bytes` via Embind
- R2. `solveLinearModel(bytes) -> bytes` via Embind (GLOP backend)
- R3. Solver parameters via serialized SatParameters / MPModelRequest fields
- R4. GLOP as LP backend (no external solver deps)
- R5. WASM importable in CF Workers (`import mod from "./solver.wasm"`)
- R6. Time limit parameter; solve within DO CPU limits (up to 5 min configurable)
- R7. Total bundle fits CF Workers limits (10 MB gzip'd on paid plan)
- R8. npm package with TypeScript declarations
- R9. Ship protobuf definitions for model construction
- R10. ES module output compatible with wrangler
- R11. Build on existing Emscripten Docker infrastructure
- R12. Embind C++ wrapper
- R13. CI workflow for automated WASM builds

## Scope Boundaries

- No Python/Pyodide integration
- No third-party solvers (SCIP, HiGHS, COIN-OR, GLPK)
- No programmatic model-builder API in JS — protobuf-in/protobuf-out only
- No streaming/progress callbacks
- No multi-threading (CF Workers lack SharedArrayBuffer)
- No browser-specific features
- `-fno-exceptions` likely safe for solver core (uses `absl::Status`), but Eigen3 (used by GLOP) and protobuf may use exceptions in edge cases — test incrementally
- **Suitable for Durable Objects only** — cold start + WASM instantiation cost (~50-200ms) makes this unsuitable for stateless Workers with 10-50ms CPU budgets

## Context & Research

### Relevant Code and Patterns

- **CP-SAT entry point**: `operations_research::sat::Solve(CpModelProto)` and `SolveWithParameters(CpModelProto, SatParameters)` in `ortools/sat/cp_model_solver.h`
- **LP entry point**: `operations_research::SolveMPModel(LazyMutableCopy<MPModelRequest>)` in `ortools/linear_solver/solve_mp_model.h`
- **MPModelRequest**: wraps `MPModelProto` + `SolverType` enum in `ortools/linear_solver/linear_solver.proto:410`; use `GLOP_LINEAR_PROGRAMMING = 2`
- **Proto files**: `ortools/sat/cp_model.proto` (CpModelProto, CpSolverResponse), `ortools/sat/sat_parameters.proto`, `ortools/linear_solver/linear_solver.proto` (MPModelRequest, MPSolutionResponse)
- **Existing WASM build**: `cmake/docker/web/Dockerfile` — `emcmake cmake` with `BUILD_DEPS=ON`, all third-party solvers OFF
- **Docker Make targets**: `cmake/Makefile` lines 685-722 (`web_env`, `web_devel`, `web_build`, `web_test`)
- **Dependencies built**: abseil-cpp, protobuf, re2, zlib, bzip2, eigen3 (all via FetchContent)
- **Library target**: `ortools::ortools` aggregates all components in `cmake/cpp.cmake`
- **No existing Embind bindings** in the repository

### External References

- **CF Workers limits**: 10 MB gzip'd bundle (paid), 128 MB memory, 30s-5min CPU for DOs
- **CF Workers WASM import**: `import wasmModule from "./solver.wasm"` yields pre-compiled `WebAssembly.Module`
- **Emscripten + CF Workers**: Must use `instantiateWasm` override — Emscripten's default `fetch()`-based loader fails in Workers
- **No `eval()` in CF Workers**: `protobuf.js` is broken — use `protobuf-es` (by Buf) instead
- **Embind binary strings**: Use `-sEMBIND_STD_STRING_IS_UTF8=0` so `std::string` round-trips raw bytes
- **Emscripten ES modules**: `-sMODULARIZE=1 -sEXPORT_ES6=1` produces factory-function ES module
- **Emscripten `--emit-tsd`**: Auto-generates TypeScript declarations from Embind registrations

## Key Technical Decisions

- **`std::string` for byte I/O, not `emscripten::val` or raw pointers**: With `EMBIND_STD_STRING_IS_UTF8=0`, `std::string` params/returns auto-convert to/from `Uint8Array`/`ArrayBuffer`. Simpler than manual heap management, safe memory lifecycle, negligible copy cost for protobuf payloads.

- **Separate `.wasm` file, not `-sSINGLE_FILE`**: CF Workers natively import `.wasm` files. `SINGLE_FILE` base64-encodes the WASM (+33% size), wasting the tight 10 MB gzip'd budget. Consumers use the `instantiateWasm` override pattern to wire the two together.

- **`protobuf-es` for JS-side proto types**: The only protobuf JS library that works in CF Workers without `eval()` hacks. Ship both `.proto` files and pre-generated `protobuf-es` types.

- **Embind wrapper hides `MPModelRequest` wrapping**: The JS API for linear solving accepts `MPModelProto` bytes. The C++ Embind layer wraps them in an `MPModelRequest` with `solver_type = GLOP_LINEAR_PROGRAMMING` internally, so consumers don't need to know about `MPModelRequest`.

- **`-fno-exceptions`**: OR-Tools solver core uses `absl::Status`, not exceptions. Add `EIGEN_NO_DEBUG` compile definition to prevent Eigen assertion failures from calling `std::terminate()` under `-fno-exceptions`. If protobuf-lite link issue surfaces, fall back to exceptions-enabled.

- **`-fno-rtti` dropped**: The existing CMake (`cmake/cpp.cmake:709`) links `protobuf::libprotobuf` (full protobuf), which uses `dynamic_cast` in its reflection system. `-fno-rtti` will fail at link time. Switching to protobuf-lite is a separate, larger task. Drop `-fno-rtti` from compile flags.

- **Memory cap at 96 MB (tuning knob, not fixed)**: CF Workers have 128 MB total (JS + WASM). Set `-sINITIAL_MEMORY=16777216` (16 MB) for small cold-start allocation, `-sMAXIMUM_MEMORY=100663296` (96 MB) as growth cap. Actual usable heap depends on code/data section sizes — measure with real workloads and adjust.

- **Input validation before solve**: `ParseFromString()` on malformed input returns `false` and leaves proto partially initialized. Passing a bad proto to `Solve()` can hit internal `CHECK()`/`LOG(FATAL)` → `abort()` → kills the entire CF Worker isolate. The Embind wrapper must validate parse success and optionally run `ValidateCpModel()` (from `ortools/sat/cp_model_checker.h`) before calling the solver.

- **No explicit `num_workers` override needed**: The codebase already forces single-threaded mode at compile time — `ortools/port/os.h` sets `ORTOOLS_TARGET_OS_SUPPORTS_THREADS=0` when `__EMSCRIPTEN__` is defined, and `AdaptGlobalParameters()` defaults `num_workers=1`. The Embind wrapper should instead set `log_to_stdout=false` (avoid `console.log` noise in CF Workers) and `log_to_response=true` (so callers can get logs in the response proto if desired).

- **Investigate `interleave_search` bypass (highest-impact performance opportunity)**: The `#if ORTOOLS_TARGET_OS_SUPPORTS_THREADS` guard at `cp_model_solver.cc:3037` gates the *call site* to `SolveCpModelParallel()`, not the function bodies themselves. `LaunchSubsolvers()` at line 803 does not have a threads guard and supports `interleave_search` mode (`sat_runner.cc:245-256`), which runs LNS, feasibility jump, RINS/RENS, and portfolio search *sequentially interleaved on one thread*. If the Embind wrapper bypasses `SolveCpModel()` and directly sets up subsolvers + calls `LaunchSubsolvers()` with `interleave_search=true`, the WASM build could recover full portfolio search capability. This would change the performance story from "pure B&B only (10-100x degradation)" to "full interleaved portfolio search (1-3x degradation)". Investigate feasibility in Unit 1.

- **`abort()` from solver internals is an accepted residual risk**: `ValidateCpModel()` catches structural input errors (~5% of the 2,647 CHECK/DCHECK invocations across 175 files). Internal invariant violations during search (numerical issues, propagation bugs) can still trigger `abort()` → isolate death. This cannot be fully mitigated. The Durable Object must be designed to survive isolate restarts — persistent state must not rely on in-memory state surviving a solve call.

## Open Questions

### Resolved During Planning

- **SatParameters in single-threaded mode (R3)**: Most fields remain meaningful. The codebase already forces single-threaded mode at compile time (`__EMSCRIPTEN__` → `ORTOOLS_TARGET_OS_SUPPORTS_THREADS=0`). No explicit `num_workers` override needed in the wrapper. The wrapper should set `log_to_stdout=false` and `log_to_response=true` as defaults.

- **Pre-generated types vs .proto files (R9)**: Ship both. Pre-generated `protobuf-es` types for zero-config consumers; `.proto` files for those using their own toolchain. `protobuf-es` is the only library that works in CF Workers without `eval()`.

- **Embind API design (R12)**: Use `std::string` with `EMBIND_STD_STRING_IS_UTF8=0`. Functions accept/return raw bytes as `Uint8Array` on the JS side.

- **CF Workers WASM import pattern (R5)**: Use `import wasmModule from "./solver.wasm"` + `instantiateWasm` override in the Emscripten factory call. The npm package provides a helper wrapper.

- **ES module format (R10)**: `-sMODULARIZE=1 -sEXPORT_ES6=1 -sEXPORT_NAME=createSolverModule`. Output as `.mjs`.

### Deferred to Implementation

- **Actual WASM binary size (R7)**: Estimated 8-18 MB uncompressed, 4-8 MB gzip'd. Cannot know until built. If >10 MB gzip'd: (a) aggressive `wasm-opt -Oz`, (b) CF Static Assets (25 MB limit), (c) **create a minimal CMake link target** that links only sat/ and glop/ sources instead of the monolithic `ortools::ortools` (which pulls in routing, graph, old constraint solver — all dead code), (d) request CF limit increase. Measure in Unit 3.
- **`-fno-exceptions` + Eigen3**: Solver core is exception-free, but Eigen (used by GLOP for LP relaxation) uses exceptions for assertion failures. Adding `EIGEN_NO_DEBUG` suppresses these. Test with numerically degenerate LP instances. If issues persist, drop `-fno-exceptions`.
- **`-fno-rtti` resolved**: Full protobuf is linked (`cmake/cpp.cmake:709`). `-fno-rtti` dropped. Consider switching to protobuf-lite in a future optimization pass for ~200-500KB binary size savings.
- **`emmalloc` vs `dlmalloc`**: `emmalloc` is smaller but less capable. Test whether OR-Tools' allocation patterns work with it. Default to `dlmalloc` if issues arise.
- **`abort()` from solver-internal CHECK failures**: Internal `CHECK()`/`LOG(FATAL)` (2,647 instances across 175 files) call `abort()`, which becomes WASM `unreachable` under `-fno-exceptions` — kills the isolate with no diagnostic. `ValidateCpModel()` covers ~5% of this surface (structural input errors only). **This is an accepted residual risk.** Mitigations: input validation, `-sABORTING_MALLOC=0`, and designing the DO to survive isolate restarts.
- **`interleave_search` bypass feasibility**: Investigate whether the Embind wrapper can bypass `SolveCpModel()` and call `LaunchSubsolvers()` directly with `interleave_search=true`. The function bodies are not guarded by `ORTOOLS_TARGET_OS_SUPPORTS_THREADS` — only the call site in `SolveCpModel` is. If feasible, this recovers full portfolio search on a single thread. If not (e.g., compile errors from thread-dependent subsolver registration), fall back to `Solve()` with documented degradation.
- **`instantiateWasm` pattern freshness**: CF Workers may have native ESM WASM import support by 2026 that bypasses the need for `instantiateWasm`. Verify during implementation — the wrapper should still work but could be simplified.

## High-Level Technical Design

> *This illustrates the intended approach and is directional guidance for review, not implementation specification. The implementing agent should treat it as context, not code to reproduce.*

```
Data flow (JS consumer -> WASM solver -> JS consumer):

  JS (CF Worker / Durable Object)          WASM (Emscripten)
  ================================         ==================
  1. Build CpModelProto using
     protobuf-es, serialize to bytes
                    |
                    v
  2. solver.solveCpModel(bytes)  ------->  3. Embind auto-converts
     (Uint8Array param)                       Uint8Array -> std::string
                                           4. ParseFromString -> CpModelProto
                                              (return error if parse fails)
                                           5. ValidateCpModel(model)
                                              (return error if invalid)
                                           6. Set log_to_stdout=false
                                           7. Solve(model) or
                                              SolveWithParameters(model, params)
                                           8. SerializeToString -> std::string
                                           9. Embind auto-converts
  10. result (ArrayBuffer)       <-------     std::string -> ArrayBuffer
  11. Deserialize CpSolverResponse
      using protobuf-es

Module initialization (once per DO lifecycle):

  import createSolverModule from '@anthropic/ortools-wasm/solver.mjs';
  import wasmBinary from '@anthropic/ortools-wasm/solver.wasm';

  const solver = await createSolverModule({
    instantiateWasm: (imports, callback) => {
      const instance = new WebAssembly.Instance(wasmBinary, imports);
      callback(instance);
      return instance.exports;
    }
  });
```

## Implementation Units

- [ ] **Unit 1: Embind C++ Wrapper**

**Goal:** Create the C++ bridge that exposes CP-SAT and GLOP solve functions to JavaScript via Emscripten Embind.

**Requirements:** R1, R2, R3, R4, R6, R12

**Dependencies:** None — this is the foundational unit.

**Files:**
- Create: `ortools/wasm/solver_embind.cc`
- Create: `ortools/wasm/CMakeLists.txt`
- Reference: `ortools/sat/cp_model_solver.h` (Solve, SolveWithParameters)
- Reference: `ortools/linear_solver/solve_mp_model.h` (SolveMPModel)
- Reference: `ortools/sat/cp_model.proto`, `ortools/linear_solver/linear_solver.proto`
- Reference: `ortools/sat/cp_model_checker.h` (ValidateCpModel)

**Approach:**
- `solver_embind.cc` includes Embind headers and OR-Tools solver headers
- Defines wrapper functions that take `std::string` (raw protobuf bytes), parse into proto objects, call the solver, serialize the response back to `std::string`
- **Critical: input validation before solve.** Each wrapper function must:
  1. Check `ParseFromString()` return value — on failure, return a response proto with error status (e.g., `MODEL_INVALID`) immediately, never call the solver
  2. For CP-SAT: call `ValidateCpModel()` from `ortools/sat/cp_model_checker.h` — this catches models that would trigger internal `CHECK()` failures, which would `abort()` and kill the CF Worker isolate
- `solveCpModel(model_bytes)` — parses CpModelProto, validates, calls `Solve()`, returns CpSolverResponse bytes
- `solveCpModelWithParams(model_bytes, params_bytes)` — parses both CpModelProto and SatParameters, sets `log_to_stdout=false` and `log_to_response=true` as defaults (no `num_workers` override needed — already handled by `__EMSCRIPTEN__` platform define), validates model, calls `SolveWithParameters()`
- `solveLinearModel(model_bytes)` — parses MPModelProto, wraps in MPModelRequest with `solver_type = GLOP_LINEAR_PROGRAMMING`, calls `SolveMPModel()`, returns MPSolutionResponse bytes
- `solverVersion()` — returns `CpSatSolverVersion()` string
- `getMemoryUsage()` — returns `emscripten_get_heap_size()` for consumer observability (helps detect approaching 96 MB cap)
- **`interleave_search` investigation**: Attempt to bypass `SolveCpModel()` and directly set up subsolvers + call `LaunchSubsolvers()` with `interleave_search=true` and `num_workers=1`. This would recover LNS, feasibility jump, RINS/RENS on a single thread. Check: (a) does `SolveCpModelParallel()` or its subsolver registration compile without `ORTOOLS_TARGET_OS_SUPPORTS_THREADS`? (b) Can we replicate the subsolver setup from `cp_model_solver.cc:2576-3054` without the threads guard? If compilation fails due to thread-dependent code in subsolver registration, fall back to the standard `Solve()`/`SolveWithParameters()` entry points.
- Register all via `EMSCRIPTEN_BINDINGS(ortools_solver) { ... }`
- `CMakeLists.txt` adds the Embind source as an executable target. **Primary approach: create a minimal CMake link target** that links only sat/, glop/, lp_data/, base/, init/, util/, port/ — avoiding the monolithic `ortools::ortools` which pulls in routing, graph, old constraint_solver (~82K lines), bop, packing, scheduling, set_cover (all dead code). LTO cannot reliably eliminate these due to virtual dispatch, protobuf reflection, and global registrations. Falls back to `ortools::ortools` only if minimal target proves too complex.

**Patterns to follow:**
- Existing pybind11 wrappers (e.g., `ortools/sat/python/cp_model_helper.cc`) for the serialize/deserialize pattern — similar approach but using Embind instead of pybind11

**Test scenarios:**
- Happy path: solveCpModel with a trivial 2-variable model serialized to bytes returns OPTIMAL status in response bytes
- Happy path: solveCpModelWithParams with a time limit parameter completes within the limit
- Happy path: solveLinearModel with a simple LP returns OPTIMAL and correct variable values
- Error path: solveCpModel with empty/malformed bytes returns an error status (not a crash)
- Edge case: solveCpModel with an infeasible model returns INFEASIBLE status
- Edge case: solverVersion returns a non-empty string

**Verification:**
- The `.mjs` + `.wasm` files are produced by the build
- Functions are callable from JavaScript (tested in Unit 5)

---

- [ ] **Unit 2: CMake WASM Build Integration**

**Goal:** Integrate the Embind target into the existing CMake build system so `emcmake cmake` produces the WASM module.

**Requirements:** R5, R10, R11

**Dependencies:** Unit 1 (source files must exist)

**Files:**
- Modify: `CMakeLists.txt` (add conditional include for wasm target when `EMSCRIPTEN` is defined)
- Create: `ortools/wasm/CMakeLists.txt` (may already be created in Unit 1 — extend as needed)

**Approach:**
- In the main `CMakeLists.txt`, add `if(EMSCRIPTEN) add_subdirectory(ortools/wasm) endif()` gated on the `EMSCRIPTEN` variable that emcmake sets
- `ortools/wasm/CMakeLists.txt` defines an `add_executable(ortools_wasm ...)` target (Emscripten executables produce `.mjs` + `.wasm`)
- Link flags include: `-lembind`, `-sMODULARIZE=1`, `-sEXPORT_ES6=1`, `-sEXPORT_NAME=createSolverModule`, `-sENVIRONMENT=worker,node` (web for CF Workers, node for testing in Unit 5), `-sFILESYSTEM=0`, `-sINVOKE_RUN=0`, `-sEXIT_RUNTIME=0`, `-sALLOW_MEMORY_GROWTH=1`, `-sINITIAL_MEMORY=16777216`, `-sMAXIMUM_MEMORY=100663296`, `-sEMBIND_STD_STRING_IS_UTF8=0`, `-sASSERTIONS=0`, `-sABORTING_MALLOC=0`
- Compile flags: `-Os`, `-flto`, `-fno-exceptions`, `-DEIGEN_NO_DEBUG` (note: `-fno-rtti` dropped — full protobuf requires RTTI)
- Set `CMAKE_EXECUTABLE_SUFFIX` to `.mjs`
- Generate TypeScript declarations via `--emit-tsd` as a post-build step

**Patterns to follow:**
- Existing CMake patterns in `cmake/cpp.cmake` for library target linking
- The `if(BUILD_PYTHON)` gating pattern in main CMakeLists.txt for conditional subdirectory inclusion

**Test scenarios:**
- Happy path: `emcmake cmake` + `cmake --build` completes without errors
- Happy path: Build produces `ortools_wasm.mjs` and `ortools_wasm.wasm` in the output directory
- Happy path: `--emit-tsd` produces a `.d.ts` file with the expected function signatures
- Edge case: Non-Emscripten builds (normal cmake) skip the wasm subdirectory entirely

**Verification:**
- Docker-based web build produces `.mjs`, `.wasm`, and `.d.ts` outputs
- Non-WASM builds are unaffected

---

- [ ] **Unit 3: Dockerfile Update and Size Verification**

**Goal:** Update the web Dockerfile to build the Embind WASM target and verify binary size fits CF Workers limits.

**Requirements:** R7, R11

**Dependencies:** Unit 2

**Files:**
- Modify: `cmake/docker/web/Dockerfile`
- Modify: `cmake/Makefile` (if new targets needed)

**Approach:**
- Update the `build` stage to target the new `ortools_wasm` executable instead of (or in addition to) `--target all`
- Add a size verification step: `ls -lh build/ortools/wasm/ortools_wasm.wasm` and `gzip -c build/ortools/wasm/ortools_wasm.wasm | wc -c` to measure compressed size
- Run `wasm-opt -Oz` post-build if binaryen is available (add to env stage)
- Add `wasm-strip` to remove debug info
- If compressed size exceeds 10 MB, execute the fallback plan: (a) create a minimal CMake target linking only sat/ and glop/ sources instead of monolithic `ortools::ortools` (which pulls in routing, graph, old constraint solver — all dead code that LTO may not fully eliminate), (b) `wasm-opt -Oz`, (c) CF Static Assets as escape hatch (25 MB limit), (d) request CF limit increase

**Patterns to follow:**
- Existing Dockerfile stage structure (env -> devel -> build -> test)
- Existing `cmake/Makefile` web_ target naming convention

**Test scenarios:**
- Happy path: Docker build completes and produces .mjs + .wasm files
- Happy path: Compressed WASM size is under 10 MB
- Edge case: If binaryen is not available, build still succeeds (wasm-opt is optional optimization)

**Verification:**
- `make web_build` succeeds and outputs measurable artifacts
- Binary size is logged and documented

---

- [ ] **Unit 4: npm Package Structure**

**Goal:** Create the npm package with JS wrapper, TypeScript types, and protobuf definitions for CF Workers consumers.

**Requirements:** R5, R8, R9, R10

**Dependencies:** Unit 2 (needs .mjs, .wasm, .d.ts outputs)

**Files:**
- Create: `ortools/wasm/npm/package.json`
- Create: `ortools/wasm/npm/index.mjs` (convenience wrapper with `instantiateWasm` helper)
- Create: `ortools/wasm/npm/index.d.ts` (TypeScript declarations for the wrapper)
- Create: `ortools/wasm/npm/proto/` (copy of relevant .proto files)
- Create: `ortools/wasm/npm/README.md`
- Reference: generated `ortools_wasm.mjs`, `ortools_wasm.wasm`, `ortools_wasm.d.ts` from build

**Approach:**
- `package.json` declares the package (name TBD — e.g., `@anthropic/ortools-wasm` or `ortools-wasm`), sets `"type": "module"`, exports both the raw Emscripten output and the convenience wrapper
- `index.mjs` provides a `createSolver(wasmModule)` function that wraps the `instantiateWasm` ceremony — consumers just pass the imported WASM module
- Ship `.proto` files: `cp_model.proto`, `sat_parameters.proto`, `linear_solver.proto`, and `ortools/util/optional_boolean.proto` (transitive import of `linear_solver.proto`)
- Pre-generate `protobuf-es` types as an optional sub-package or peer dependency (pin `@bufbuild/protobuf@>=2.0` — v1 to v2 had breaking API changes; keep the core package dependency-free)
- `README.md` documents:
  - Usage in CF Workers / Durable Objects, including wrangler.toml config for WASM imports
  - **DO-only suitability warning**: cold start + WASM instantiation (~50-200ms) makes this unsuitable for stateless Workers
  - **CP-SAT performance characteristics**: If `interleave_search` bypass works — full portfolio search on single thread (~1-3x native speed), suitable for most problems up to moderate size. If bypass fails — pure B&B only, viable for feasibility checking, small optimization (<1K variables), problems with good hints, and presolve-resolvable problems only. Document whichever case applies after Unit 1.
  - **CPU cost guidance**: long-running solves can cost ~$0.75+ at CF DO pricing for 5 min CPU. Recommend setting time limits in SatParameters
  - Problem size guidance: practical memory limit of ~5K-10K variables for combinatorial problems under 96 MB WASM heap cap

**Patterns to follow:**
- CF Workers WASM package conventions (e.g., `@cloudflare/` packages that ship WASM)

**Test scenarios:**
- Happy path: `npm pack` produces a valid tarball containing .mjs, .wasm, .d.ts, and .proto files
- Happy path: TypeScript compilation succeeds when importing the package
- Edge case: Package works without protobuf-es installed (raw bytes API)

**Verification:**
- Package installs and imports cleanly in a CF Workers project
- TypeScript type-checks pass

---

- [ ] **Unit 5: Integration Test**

**Goal:** Verify end-to-end solve works: JS constructs protobuf, passes to WASM solver, gets valid response.

**Requirements:** R1, R2, R3, R4, R6

**Dependencies:** Unit 3 (needs built artifacts), Unit 4 (needs package structure)

**Files:**
- Create: `ortools/wasm/test/solve_test.mjs` (Node.js test)
- Create: `ortools/wasm/test/test_models.mjs` (helper to construct test protobuf models)

**Approach:**
- Use Node.js (not a browser) to load the WASM module — Node supports `WebAssembly.instantiate` and ES modules
- Use `protobuf-es` or `@bufbuild/protobuf` to construct CpModelProto and MPModelProto from the shipped .proto files
- Test each exported function with known-answer models
- Verify response deserialization produces expected statuses and values

**Test scenarios:**
- Happy path: CP-SAT — solve `x + y = 10, x >= 0, y >= 0, maximize x` → OPTIMAL, x=10
- Happy path: CP-SAT with params — solve with 1-second time limit, verify it respects the limit
- Happy path: Linear solver — solve simple LP via GLOP → OPTIMAL with expected values
- Error path: Pass garbage bytes to solveCpModel → returns error/invalid status, does not crash
- Error path: Pass an infeasible CP model → INFEASIBLE status
- Edge case: Large model that pushes memory — verify no OOM crash (graceful failure or error proto)
- Edge case: Numerically degenerate LP (near-zero coefficients, ill-conditioned matrix) — verify GLOP handles it without triggering Eigen assertions under `-fno-exceptions`
- Integration: Full round-trip — serialize model (protobuf-es) → solve (WASM) → deserialize response (protobuf-es)
- Integration: getMemoryUsage() returns a reasonable number before and after solve

**Verification:**
- All test cases pass in Node.js
- No memory leaks (process doesn't grow unboundedly on repeated solves)

---

- [ ] **Unit 6: CI Workflow**

**Goal:** Automate WASM builds and tests in GitHub Actions.

**Requirements:** R13

**Dependencies:** Unit 3 (Dockerfile), Unit 5 (tests)

**Files:**
- Modify: `.github/workflows/amd64_web.yml`

**Approach:**
- Change from `workflow_dispatch` (manual) to a more useful trigger (e.g., push to main/stable, or keep as workflow_dispatch but document)
- Add a step to extract build artifacts from Docker (copy .mjs, .wasm out of the container)
- Add a Node.js test step that runs `ortools/wasm/test/solve_test.mjs` against the built artifacts
- Optionally: publish size metrics as a CI annotation
- Optionally: upload artifacts to GitHub Actions artifacts for downstream consumption

**Patterns to follow:**
- Existing CI workflow structure in `.github/workflows/`
- Docker-based build pattern already in `amd64_web.yml`

**Test scenarios:**
- Happy path: CI pipeline builds the WASM module and runs tests
- Happy path: CI reports binary size in the log
- Error path: Build failure is caught and reported

**Verification:**
- Workflow passes on a test PR
- Built artifacts are accessible from CI

## System-Wide Impact

- **Interaction graph:** New `ortools/wasm/` directory is self-contained. The Embind wrapper calls into existing `ortools::ortools` library target — no modifications to existing C++ code. The CMake change is additive (`if(EMSCRIPTEN)` guard).
- **Error propagation:** Three failure modes: (1) Parse failure → Embind wrapper returns error proto (safe), (2) Model validation failure → wrapper returns error proto via `ValidateCpModel()` (safe), (3) Solver-internal `CHECK()`/`LOG(FATAL)` → `abort()` → WASM `unreachable` → isolate death (unrecoverable). Input validation is the primary defense against (3). Any `abort()` that gets through kills the DO and loses in-memory state.
- **State lifecycle risks:** Each solve call should be stateless. No global mutable state between calls. The Emscripten module itself is long-lived (instantiated once per DO), but individual solves must not leak state.
- **API surface parity:** This creates a new API surface (JS/TS) that is intentionally minimal (2-3 solve functions). No parity requirement with the Python or C++ APIs.
- **Unchanged invariants:** All existing C++, Python, Java, .NET bindings and build targets are unaffected. The `if(EMSCRIPTEN)` guard ensures non-WASM builds skip the new code entirely.

## Risks & Dependencies

| Risk | Mitigation |
|------|------------|
| WASM binary exceeds CF Workers 10 MB gzip'd limit | Measure early (Unit 3). Primary fallback: create minimal CMake link target (sat/ + glop/ only) instead of monolithic `ortools::ortools`. Secondary: `wasm-opt -Oz`, CF Static Assets (25 MB), limit increase. |
| 128 MB memory limit insufficient for larger problems | Cap WASM at 96 MB, start at 16 MB. Expose `getMemoryUsage()`. Document practical limit (~5K-10K variables for combinatorial problems). Use `-sABORTING_MALLOC=0` so allocation failure returns null instead of aborting. |
| Emscripten glue code incompatible with CF Workers runtime | Use `instantiateWasm` override pattern. Test with miniflare locally. Pin Emscripten version to avoid regressions (e.g., #25892). Use `-sENVIRONMENT=worker,node` for compatibility with both CF Workers and Node.js testing. |
| `-fno-exceptions` + Eigen3 assertion failures | Add `EIGEN_NO_DEBUG` compile define. Test with degenerate LP instances. Fall back to exceptions-enabled if GLOP issues surface. |
| DO activation latency (~1000ms soft limit for first request after cold start) | WASM instantiation + Emscripten init must complete within this budget. Instantiate at module top level (once per DO lifecycle), not per-request. Measure cold-start latency in Unit 5. |
| CF Workers 1 MB response size limit (non-stream) | Large CpSolverResponse with >100K variable values could exceed this. Document max response size; consumers should use streaming responses for large models if needed. |
| CPU cost: 5 min of DO CPU at CF pricing ~$0.75+ per invocation | Document cost implications in README. Recommend time limits in SatParameters to control costs. |
| Solver-internal `CHECK()`/`LOG(FATAL)` kills CF isolate | Validate all inputs before calling solver: check `ParseFromString()` return, run `ValidateCpModel()`. With `-fno-exceptions`, `abort()` → WASM `unreachable` → isolate death with no diagnostic. Input validation is the primary defense. |
| CP-SAT single-threaded performance is structurally degraded | **If `interleave_search` bypass works** (Unit 1 investigation): full portfolio search on single thread, ~1-3x degradation — acceptable for most use cases. **If bypass fails**: pure B&B only, loses LNS/feasibility-jump/RINS/RENS. Feasibility: 2-5x slower. Optimization: 10-100x or timeout for problems where LNS dominates (scheduling, routing). Document clearly which case applies after Unit 1 investigation. |

## Sources & References

- **Origin document:** [docs/brainstorms/2026-03-30-ortools-wasm-js-api-requirements.md](docs/brainstorms/2026-03-30-ortools-wasm-js-api-requirements.md)
- CP-SAT solver API: `ortools/sat/cp_model_solver.h`
- LP solver API: `ortools/linear_solver/solve_mp_model.h`
- Existing WASM build: `cmake/docker/web/Dockerfile`
- CF Workers limits: https://developers.cloudflare.com/workers/platform/limits/
- CF DO limits: https://developers.cloudflare.com/durable-objects/platform/limits/
- Emscripten Embind: https://emscripten.org/docs/porting/connecting_cpp_and_javascript/embind.html
- CF Workers WASM: https://developers.cloudflare.com/workers/runtime-apis/webassembly/javascript/
- protobuf-es: https://github.com/bufbuild/protobuf-es
- Emscripten CF Workers pattern: https://github.com/robertaboukhalil/cf-workers-emscripten

## Session Log — 2026-03-30

### Decisions
| Decision | Chosen | Rejected | Why |
|----------|--------|----------|-----|
| Target runtime | Cloudflare Durable Objects (JS/TS API) | Pyodide (Python in browser) | No Python runtime overhead (~10MB+), simpler packaging, user doesn't need Python specifically |
| interleave_search on Emscripten | Patch `cp_model_solver.cc` to remove `#if ORTOOLS_TARGET_OS_SUPPORTS_THREADS` guards | Accept pure B&B only (10-100x degradation) | The guards are conservative — all subsolver classes compile fine on Emscripten (absl::Mutex stubbed to no-op). Recovers full portfolio search (LNS, feasibility jump, RINS/RENS) via SequentialLoop |
| Link target | Monolithic `ortools::ortools` with LTO | Minimal CMake target (sat/ + glop/ only) | Binary is 6.8 MB raw / 2.5 MB gzip'd — well under 10 MB CF limit. LTO effectively eliminates dead code |
| `-fno-rtti` | Dropped | Enabled | Full protobuf (`libprotobuf`, not lite) uses `dynamic_cast`. Link would fail |
| Embind return type | Latin-1 string (via `EMBIND_STD_STRING_IS_UTF8=0`) | ArrayBuffer | Embind auto-converts std::string to Latin-1 JS string; consumers use `charCodeAt()` to extract bytes |
| `-sENVIRONMENT` | `worker,node` | `web,node` | CF Workers are service workers, not browsers. Perplexity confirmed `worker` is more accurate |
| Docker base | Ubuntu 24.04 + emsdk | Archlinux | Archlinux has no ARM64 images; Ubuntu runs natively on Apple Silicon |

### Files Modified
- `ortools/sat/cp_model_solver.cc` — removed `#if ORTOOLS_TARGET_OS_SUPPORTS_THREADS` guards (lines 1217-2225, 3037-3045) to enable interleave_search on WASM
- `ortools/wasm/solver_embind.cc` — Embind wrapper: solveCpModel, solveCpModelWithParams, solveLinearModel, solverVersion, getMemoryUsage. Input validation via ParseFromString + ValidateCpModel. Default interleave_search=true, log_to_stdout=false
- `ortools/wasm/CMakeLists.txt` — CMake WASM target with Emscripten flags (-Os, -flto, -fno-exceptions, -lembind, -sMODULARIZE=1, -sEXPORT_ES6=1, etc.)
- `CMakeLists.txt` — added `if(EMSCRIPTEN) add_subdirectory(ortools/wasm)` after `include(cpp)`
- `cmake/docker/web/Dockerfile` — rewritten with Ubuntu 24.04 + emsdk (ARM64 compatible), binaryen, size reporting
- `.github/workflows/amd64_web.yml` — CI workflow: build, extract artifacts, run Node.js tests, upload artifacts
- `ortools/wasm/npm/` — package.json, index.mjs (instantiateWasm wrapper), index.d.ts, README.md, proto files (cp_model, sat_parameters, linear_solver, optional_boolean)
- `ortools/wasm/test/solve_test.mjs` — 7 tests: version, memory, empty/garbage input, cafeteria scheduling (INFEASIBLE + OPTIMAL), memory leak check
- `docs/brainstorms/2026-03-30-ortools-wasm-js-api-requirements.md` — requirements doc
- `docs/plans/2026-03-30-001-feat-wasm-js-api-cloudflare-plan.md` — implementation plan

### Session Export
- No session export

### Linear Status
- N/A

## Session Log — 2026-04-06

### Decisions
| Decision | Chosen | Rejected | Why |
|----------|--------|----------|-----|
| LP entry point | `GlopSolveProto()` direct call | `SolveMPModel()` via factory | `SolveMPModel()` relies on factory registration via static initializer in `glop_interface.cc`. Emscripten linker strips unreferenced TUs, removing the registration. `GlopSolveProto()` bypasses the factory entirely — same signature, drop-in replacement |

### Files Modified
- `ortools/wasm/solver_embind.cc` — replaced `#include "ortools/linear_solver/solve_mp_model.h"` with `#include "ortools/linear_solver/proto_solver/glop_proto_solver.h"`, changed `SolveMPModel()` to `GlopSolveProto()`
- `ortools/wasm/test/solve_test.mjs` — added 7 LP test cases (empty, garbage, maximization, minimization, infeasible, unbounded, dual values), MPModelProto encoder helpers, MPSolutionResponse decoder

### Key Finding
GLOP maps `INFEASIBLE_OR_UNBOUNDED` → `MPSOLVER_INFEASIBLE` by design (see `glop_proto_solver.cc:66-103`). Tests accept both statuses for unbounded models.

### Open / Next
- **Integrate into claudeflare app**: copy `ortools_wasm.mjs` + `ortools_wasm.wasm` into the Cloudflare project, wire up the `instantiateWasm` pattern in the DO constructor, test with miniflare
- **Generate protobuf-es types**: run `buf generate` against the shipped `.proto` files to get TypeScript types for constructing CpModelProto/SatParameters in the app
- **Test interleave_search with larger models**: the cafeteria test is small (105 vars). Test with 1000+ variable scheduling models to verify the portfolio search strategy improves solution quality vs pure B&B
- **Measure cold start latency**: instantiate the WASM module in a real DO and measure activation time (target: <1000ms)
- **Consider publishing npm package**: currently the package is local; if reusable, publish to npm as `ortools-wasm`
- **Docker image cleanup**: `ortools:web_build` is 5.16 GB; run `docker image rm ortools:web_build` when done
