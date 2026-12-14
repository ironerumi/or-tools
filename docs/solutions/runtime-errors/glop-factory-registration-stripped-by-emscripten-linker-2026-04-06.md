---
title: GLOP factory registration stripped by Emscripten linker
date: 2026-04-06
category: runtime-errors
module: ortools-wasm
problem_type: runtime_error
component: tooling
severity: high
symptoms:
  - "Check failed: entry != nullptr No factory registered for problem type glop"
  - "WASM process hangs after CHECK failure corrupts state"
  - "CP-SAT works fine but LP calls crash on any model including empty"
root_cause: wrong_api
resolution_type: code_fix
tags:
  - emscripten
  - wasm
  - linker-dead-stripping
  - static-initializer
  - glop
  - lp-solver
  - factory-pattern
---

# GLOP factory registration stripped by Emscripten linker

## Problem

GLOP LP solver crashed at runtime in the OR-Tools WASM/Emscripten build because Emscripten's linker (with LTO) stripped the static initializer that registers GLOP into the solver factory, so `SolveMPModel()` found no registered factory for problem type `glop`.

## Symptoms

- **Fatal error**: `Check failed: entry != nullptr No factory registered for problem type glop` when calling `solver.solveLinearModel()` on any valid model (including empty).
- **Garbage bytes test passed** — protobuf parse error caught before the factory lookup, masking the deeper issue.
- **Production LP test hung** — CHECK failure corrupted WASM process state, causing it to spin indefinitely.
- **CP-SAT worked fine** — it calls `SolveWithParameters()` directly, bypassing the factory.

## What Didn't Work

- **Initial assumption that the wrapper was sufficient**: Wiring `SolveMPModel()` in embind compiled and linked without error. The problem only manifested at runtime because static initializer stripping is a link-time/load-time issue invisible at compile time.
- **Relying on the garbage bytes test as a signal**: That test passed (protobuf parse rejects before factory lookup), giving false confidence that the LP path was functional.

## Solution

In `ortools/wasm/solver_embind.cc`, replace the generic factory-based `SolveMPModel()` with the direct `GlopSolveProto()` call.

**Before:**
```cpp
#include "ortools/linear_solver/solve_mp_model.h"
// ...
MPSolutionResponse response =
    operations_research::SolveMPModel(std::move(request));
```

**After:**
```cpp
#include "ortools/linear_solver/proto_solver/glop_proto_solver.h"
// ...
MPSolutionResponse response =
    operations_research::GlopSolveProto(std::move(request));
```

Same `LazyMutableCopy<MPModelRequest>` signature — drop-in replacement.

## Why This Works

`glop_interface.cc` registers GLOP into the `MPSolverInterfaceFactoryRepository` via a file-scope static initializer (`kRegisterGlop` at line 439). Since nothing in the WASM executable directly references any symbol from that translation unit, Emscripten's linker (especially with `-flto`) discards it entirely. The factory map stays empty at runtime, and the `CHECK(entry != nullptr)` fires.

`GlopSolveProto()` (in `glop_proto_solver.h`) directly instantiates the GLOP solver internals — it never touches the factory registry. This eliminates the dependency on static initializer side effects surviving the link step. It also removes an unnecessary layer of indirection for a build that only ever needs GLOP as its LP backend.

## Prevention

- **Never rely on static-initializer registration patterns in Emscripten/WASM builds.** Emscripten aggressively strips unreferenced translation units, especially under LTO. Always use direct function calls to solver backends.
- **Test the actual solver path, not just parse rejection.** The garbage-bytes test gave false confidence. The empty-model-returns-OPTIMAL test is the real smoke test for factory wiring.
- **If a feature depends on a symbol linked purely for side effects** (static init, `__attribute__((constructor))`, etc.), either force-link it with `-Wl,--whole-archive`, call an explicit init function, or avoid the pattern altogether.
- **GLOP unbounded-status quirk**: `glop_proto_solver.cc:66-103` intentionally maps `INFEASIBLE_OR_UNBOUNDED` to `MPSOLVER_INFEASIBLE`. Tests must accept both statuses for technically unbounded models.

## Related Issues

- `docs/solutions/runtime-errors/` — first entry for this category in this repo
- `docs/plans/2026-03-30-001-feat-wasm-js-api-cloudflare-plan.md` — plan references `SolveMPModel()` as LP entry point; now replaced by `GlopSolveProto()`
- `docs/solutions/2026-03-31-emscripten-cf-workers-dynamic-execution.md` — separate Emscripten issue (dynamic execution blocked by CF Workers)
- GitHub #1670 — original feature request for browser-friendly OR-Tools WASM (closed, 2022)
