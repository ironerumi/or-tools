# ortools-wasm

OR-Tools CP-SAT and GLOP solvers compiled to WASM for Cloudflare Durable Objects.

## Usage

```ts
import { createSolver } from 'ortools-wasm';
import wasmModule from 'ortools-wasm/solver.wasm';

// Initialize once per DO lifecycle
const solver = await createSolver(wasmModule);

// Solve a CP-SAT model (protobuf bytes in, protobuf bytes out)
const responseBytes = solver.solveCpModel(modelBytes);

// Solve with custom parameters
const responseBytes = solver.solveCpModelWithParams(modelBytes, paramsBytes);

// Solve a linear model via GLOP
const responseBytes = solver.solveLinearModel(mpModelBytes);
```

## wrangler.toml

```toml
[durable_objects]
[[durable_objects.bindings]]
name = "SOLVER"
class_name = "SolverDO"

[limits]
cpu_ms = 300000  # 5 minutes max
```

## Important Constraints

**Durable Objects only.** Cold start + WASM instantiation takes ~50-200ms, making this unsuitable for stateless Workers with 10-50ms CPU budgets.

**Memory limit.** WASM heap is capped at 96 MB (within CF's 128 MB isolate limit). Practical limit: ~5K-10K variables for combinatorial problems.

**Single-threaded with interleaved search.** CP-SAT runs full portfolio search (LNS, feasibility jump, RINS/RENS) interleaved on a single thread via `SequentialLoop`. Performance is ~1-3x native for most problems. Large scheduling/routing problems may see more degradation.

**CPU cost.** 5 minutes of DO CPU costs ~$0.75+ at CF pricing. Set time limits in SatParameters to control costs.

**Isolate crash risk.** Internal solver assertions (`CHECK`/`LOG(FATAL)`) can kill the DO isolate. Input validation catches structural errors, but solver-internal bugs during search are an accepted residual risk. Design your DO to survive isolate restarts.

## Proto Definitions

Proto files are shipped in `proto/` for generating types with `protobuf-es` or your toolchain of choice:

- `cp_model.proto` - CpModelProto, CpSolverResponse
- `sat_parameters.proto` - SatParameters
- `linear_solver.proto` - MPModelProto, MPSolutionResponse
- `optional_boolean.proto` - dependency of linear_solver.proto

## API

| Function | Input | Output |
|----------|-------|--------|
| `solveCpModel(bytes)` | CpModelProto | CpSolverResponse |
| `solveCpModelWithParams(bytes, params)` | CpModelProto + SatParameters | CpSolverResponse |
| `solveLinearModel(bytes)` | MPModelProto | MPSolutionResponse |
| `solverVersion()` | - | string |
| `getMemoryUsage()` | - | number (bytes) |

## License

Apache-2.0
