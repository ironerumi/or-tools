// Convenience wrapper for loading OR-Tools WASM in Cloudflare Workers.
//
// Usage in a CF Worker / Durable Object:
//
//   import { createSolver } from 'ortools-wasm';
//   import wasmModule from 'ortools-wasm/solver.wasm';
//
//   const solver = await createSolver(wasmModule);
//   const response = solver.solveCpModel(modelBytes);

import createSolverModule from './solver.mjs';

/**
 * Initialize the OR-Tools WASM solver.
 *
 * @param {WebAssembly.Module} wasmModule - Pre-compiled WASM module
 *   (from `import wasmModule from 'ortools-wasm/solver.wasm'`)
 * @returns {Promise<SolverModule>} Initialized solver with solveCpModel,
 *   solveCpModelWithParams, solveLinearModel, solverVersion, getMemoryUsage
 */
export async function createSolver(wasmModule) {
  const module = await createSolverModule({
    instantiateWasm(imports, callback) {
      const instance = new WebAssembly.Instance(wasmModule, imports);
      callback(instance);
      return instance.exports;
    },
  });

  return {
    /** Solve CP-SAT model. Input/output: serialized protobuf bytes. */
    solveCpModel: (modelBytes) => module.solveCpModel(modelBytes),

    /** Solve CP-SAT model with custom SatParameters. */
    solveCpModelWithParams: (modelBytes, paramsBytes) =>
      module.solveCpModelWithParams(modelBytes, paramsBytes),

    /** Solve linear model via GLOP. Input: MPModelProto bytes. */
    solveLinearModel: (modelBytes) => module.solveLinearModel(modelBytes),

    /** Returns the CP-SAT solver version string. */
    solverVersion: () => module.solverVersion(),

    /** Returns current WASM heap size in bytes. */
    getMemoryUsage: () => module.getMemoryUsage(),
  };
}
