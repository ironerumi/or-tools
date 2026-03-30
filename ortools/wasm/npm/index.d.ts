export interface SolverModule {
  /**
   * Solve CP-SAT model. Input: serialized CpModelProto. Output: serialized CpSolverResponse.
   * Returns a Latin-1 string where each char code is a byte value (due to EMBIND_STD_STRING_IS_UTF8=0).
   * Convert with: new Uint8Array(result.length).map((_, i) => result.charCodeAt(i))
   */
  solveCpModel(modelBytes: Uint8Array | string): string;

  /** Solve CP-SAT with custom params. Input: CpModelProto + SatParameters bytes. */
  solveCpModelWithParams(modelBytes: Uint8Array | string, paramsBytes: Uint8Array | string): string;

  /** Solve linear model via GLOP. Input: serialized MPModelProto. Output: serialized MPSolutionResponse. */
  solveLinearModel(modelBytes: Uint8Array | string): string;

  /** Returns the CP-SAT solver version string. */
  solverVersion(): string;

  /** Returns current WASM heap size in bytes. */
  getMemoryUsage(): number;
}

/**
 * Initialize the OR-Tools WASM solver.
 * @param wasmModule Pre-compiled WebAssembly.Module from `import mod from 'ortools-wasm/solver.wasm'`
 */
export function createSolver(wasmModule: WebAssembly.Module): Promise<SolverModule>;
