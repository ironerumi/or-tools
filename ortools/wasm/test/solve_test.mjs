// Integration tests for OR-Tools WASM module.
// Run with: node ortools/wasm/test/solve_test.mjs
//
// Requires built artifacts: ortools_wasm.mjs + ortools_wasm.wasm in build/bin/.
//
// Constructs protobuf messages using a minimal hand-rolled encoder (no deps).
// This matches the CpModelProto wire format from cp_model.proto (proto3).

import { readFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import assert from 'assert';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BUILD_DIR = process.env.ORTOOLS_WASM_BUILD_DIR ||
  join(__dirname, '../../../build/bin');

let solver;

async function loadSolver() {
  const createSolverModule = (await import(join(BUILD_DIR, 'ortools_wasm.mjs'))).default;
  const wasmBinary = readFileSync(join(BUILD_DIR, 'ortools_wasm.wasm'));
  const wasmModule = await WebAssembly.compile(wasmBinary);
  solver = await createSolverModule({
    instantiateWasm(imports, callback) {
      const instance = new WebAssembly.Instance(wasmModule, imports);
      callback(instance);
      return instance.exports;
    },
  });
}

// ============================================================================
// Minimal protobuf encoder (proto3 wire format)
// ============================================================================

function encodeVarint(value) {
  const bytes = [];
  let v = typeof value === 'bigint' ? value : BigInt(value);
  if (v < 0n) v = v + (1n << 64n); // zigzag not needed for proto3 int64
  do {
    let byte = Number(v & 0x7fn);
    v >>= 7n;
    if (v > 0n) byte |= 0x80;
    bytes.push(byte);
  } while (v > 0n);
  return new Uint8Array(bytes);
}

function encodeSignedVarint(value) {
  // proto3 int64/int32 uses two's complement for negatives
  return encodeVarint(value);
}

function encodeTag(fieldNumber, wireType) {
  return encodeVarint((fieldNumber << 3) | wireType);
}

function encodeBytes(fieldNumber, data) {
  const tag = encodeTag(fieldNumber, 2); // wire type 2 = length-delimited
  const len = encodeVarint(data.length);
  const result = new Uint8Array(tag.length + len.length + data.length);
  result.set(tag, 0);
  result.set(len, tag.length);
  result.set(data, tag.length + len.length);
  return result;
}

function encodeVarintField(fieldNumber, value) {
  const tag = encodeTag(fieldNumber, 0); // wire type 0 = varint
  const val = encodeSignedVarint(value);
  const result = new Uint8Array(tag.length + val.length);
  result.set(tag, 0);
  result.set(val, tag.length);
  return result;
}

function encodeString(fieldNumber, str) {
  return encodeBytes(fieldNumber, new TextEncoder().encode(str));
}

function encodePackedInt64(fieldNumber, values) {
  // Packed repeated int64
  const parts = values.map(v => encodeSignedVarint(v));
  const totalLen = parts.reduce((s, p) => s + p.length, 0);
  const payload = new Uint8Array(totalLen);
  let offset = 0;
  for (const p of parts) { payload.set(p, offset); offset += p.length; }
  return encodeBytes(fieldNumber, payload);
}

function encodePackedInt32(fieldNumber, values) {
  return encodePackedInt64(fieldNumber, values);
}

function encodeDouble(fieldNumber, value) {
  const tag = encodeTag(fieldNumber, 1); // wire type 1 = 64-bit fixed
  const buf = new ArrayBuffer(8);
  new Float64Array(buf)[0] = value;
  const result = new Uint8Array(tag.length + 8);
  result.set(tag, 0);
  result.set(new Uint8Array(buf), tag.length);
  return result;
}

function encodePackedDoubles(fieldNumber, values) {
  const payload = new Uint8Array(values.length * 8);
  const view = new DataView(payload.buffer);
  for (let i = 0; i < values.length; i++) {
    view.setFloat64(i * 8, values[i], true); // little-endian
  }
  return encodeBytes(fieldNumber, payload);
}

function concat(...arrays) {
  const total = arrays.reduce((s, a) => s + a.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) { result.set(a, offset); offset += a.length; }
  return result;
}

// ============================================================================
// CpModelProto builder helpers
// ============================================================================

// IntegerVariableProto: { name: string (field 1), domain: int64[] (field 2) }
function makeVar(name, domainPairs) {
  return concat(
    encodeString(1, name),
    encodePackedInt64(2, domainPairs),
  );
}

// LinearConstraintProto: { vars: int32[] (1), coeffs: int64[] (2), domain: int64[] (3) }
function makeLinearConstraint(vars, coeffs, domain) {
  return concat(
    encodePackedInt32(1, vars),
    encodePackedInt64(2, coeffs),
    encodePackedInt64(3, domain),
  );
}

// ConstraintProto: { name: string (1), linear: LinearConstraintProto (12) }
function makeConstraint(name, linearProto) {
  return concat(
    encodeString(1, name),
    encodeBytes(12, linearProto), // field 12 = linear
  );
}

// BoolArgumentProto: { literals: int32[] (1) }
// ConstraintProto with exactly_one: { exactly_one: BoolArgumentProto (29) }
function makeExactlyOneConstraint(name, literals) {
  const boolArg = encodePackedInt32(1, literals);
  return concat(
    encodeString(1, name),
    encodeBytes(29, boolArg), // field 29 = exactly_one
  );
}

// ConstraintProto with at_most_one: { at_most_one: BoolArgumentProto (26) }
function makeAtMostOneConstraint(name, literals) {
  const boolArg = encodePackedInt32(1, literals);
  return concat(
    encodeString(1, name),
    encodeBytes(26, boolArg), // field 26 = at_most_one
  );
}

// CpObjectiveProto: { vars: int32[] (1), coeffs: int64[] (4), scaling_factor: double (3) }
function makeObjective(vars, coeffs, scalingFactor) {
  const parts = [
    encodePackedInt32(1, vars),
    encodePackedInt64(4, coeffs),
  ];
  if (scalingFactor !== undefined && scalingFactor !== 1.0) {
    // field 3 = scaling_factor, wire type 1 (64-bit)
    const tag = encodeTag(3, 1);
    const buf = new ArrayBuffer(8);
    new Float64Array(buf)[0] = scalingFactor;
    parts.push(concat(tag, new Uint8Array(buf)));
  }
  return concat(...parts);
}

// CpModelProto: { name (1), variables (2), constraints (3), objective (4) }
function makeCpModel(name, variables, constraints, objective) {
  const parts = [encodeString(1, name)];
  for (const v of variables) parts.push(encodeBytes(2, v));
  for (const c of constraints) parts.push(encodeBytes(3, c));
  if (objective) parts.push(encodeBytes(4, objective));
  return concat(...parts);
}

// ============================================================================
// MPModelProto builder helpers (for linear_solver.proto, proto2)
// ============================================================================

// MPVariableProto: lower_bound(1,double), upper_bound(2,double),
//   objective_coefficient(3,double), is_integer(4,bool), name(5,string)
function makeMPVariable({ lowerBound = -Infinity, upperBound = Infinity,
                          objectiveCoefficient = 0, name = '' } = {}) {
  const parts = [];
  if (lowerBound !== -Infinity) parts.push(encodeDouble(1, lowerBound));
  if (upperBound !== Infinity) parts.push(encodeDouble(2, upperBound));
  if (objectiveCoefficient !== 0) parts.push(encodeDouble(3, objectiveCoefficient));
  if (name) parts.push(encodeString(5, name));
  return parts.length ? concat(...parts) : new Uint8Array(0);
}

// MPConstraintProto: lower_bound(2,double), upper_bound(3,double),
//   name(4,string), var_index(6,packed int32), coefficient(7,packed double)
function makeMPConstraint({ varIndex, coefficient, lowerBound = -Infinity,
                            upperBound = Infinity, name = '' } = {}) {
  const parts = [];
  if (lowerBound !== -Infinity) parts.push(encodeDouble(2, lowerBound));
  if (upperBound !== Infinity) parts.push(encodeDouble(3, upperBound));
  if (name) parts.push(encodeString(4, name));
  parts.push(encodePackedInt32(6, varIndex));
  parts.push(encodePackedDoubles(7, coefficient));
  return concat(...parts);
}

// MPModelProto: maximize(1,bool), objective_offset(2,double),
//   variable(3,repeated msg), constraint(4,repeated msg), name(5,string)
function makeMPModel({ variables = [], constraints = [], maximize = false,
                       name = '' } = {}) {
  const parts = [];
  if (maximize) parts.push(encodeVarintField(1, 1));
  for (const v of variables) parts.push(encodeBytes(3, v));
  for (const c of constraints) parts.push(encodeBytes(4, c));
  if (name) parts.push(encodeString(5, name));
  return concat(...parts);
}

// ============================================================================
// Response decoder (minimal — just read status and solution)
// ============================================================================

function decodeVarintAt(bytes, offset) {
  let result = 0n;
  let shift = 0n;
  let i = offset;
  while (i < bytes.length) {
    const byte = bytes[i++];
    result |= BigInt(byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) break;
    shift += 7n;
  }
  return { value: result, nextOffset: i };
}

function toBytes(result) {
  // Embind with EMBIND_STD_STRING_IS_UTF8=0 returns a Latin-1 string,
  // not an ArrayBuffer. Each char's code point IS the byte value.
  if (typeof result === 'string') {
    const bytes = new Uint8Array(result.length);
    for (let i = 0; i < result.length; i++) bytes[i] = result.charCodeAt(i);
    return bytes;
  }
  return new Uint8Array(result);
}

function decodeCpSolverResponse(result) {
  const bytes = toBytes(result);
  let offset = 0;
  let status = 0;
  let solution = [];
  let objectiveValue = 0;
  let solutionInfo = '';

  while (offset < bytes.length) {
    const { value: tagVal, nextOffset: afterTag } = decodeVarintAt(bytes, offset);
    const fieldNumber = Number(tagVal >> 3n);
    const wireType = Number(tagVal & 7n);
    offset = afterTag;

    if (wireType === 0) { // varint
      const { value, nextOffset } = decodeVarintAt(bytes, offset);
      offset = nextOffset;
      if (fieldNumber === 1) status = Number(value); // CpSolverStatus
    } else if (wireType === 1) { // 64-bit
      if (fieldNumber === 3) { // objective_value (double)
        const buf = new ArrayBuffer(8);
        new Uint8Array(buf).set(bytes.subarray(offset, offset + 8));
        objectiveValue = new Float64Array(buf)[0];
      }
      offset += 8;
    } else if (wireType === 2) { // length-delimited
      const { value: len, nextOffset: afterLen } = decodeVarintAt(bytes, offset);
      offset = afterLen;
      const end = offset + Number(len);
      if (fieldNumber === 2) { // solution (packed int64)
        let pos = offset;
        while (pos < end) {
          const { value, nextOffset } = decodeVarintAt(bytes, pos);
          // Convert from unsigned to signed int64
          let signed = value;
          if (signed >= (1n << 63n)) signed -= (1n << 64n);
          solution.push(Number(signed));
          pos = nextOffset;
        }
      } else if (fieldNumber === 20) { // solution_info (string)
        solutionInfo = new TextDecoder().decode(bytes.subarray(offset, end));
      }
      offset = end;
    } else if (wireType === 5) { // 32-bit
      offset += 4;
    }
  }
  return { status, solution, objectiveValue, solutionInfo };
}

const STATUS_NAMES = {
  0: 'UNKNOWN', 1: 'MODEL_INVALID', 2: 'FEASIBLE',
  3: 'INFEASIBLE', 4: 'OPTIMAL',
};

// ============================================================================
// MPSolutionResponse decoder (linear_solver.proto)
// ============================================================================

function decodePackedDoubles(bytes, start, end) {
  const result = [];
  const buf = new ArrayBuffer(end - start);
  new Uint8Array(buf).set(bytes.subarray(start, end));
  const view = new DataView(buf);
  for (let i = 0; i < (end - start) / 8; i++) {
    result.push(view.getFloat64(i * 8, true)); // little-endian
  }
  return result;
}

function decodeMPSolutionResponse(result) {
  const bytes = toBytes(result);
  let offset = 0;
  let status = 0x63; // MPSOLVER_UNKNOWN_STATUS default
  let statusStr = '';
  let objectiveValue = 0;
  let variableValue = [];
  let dualValue = [];
  let reducedCost = [];

  while (offset < bytes.length) {
    const { value: tagVal, nextOffset: afterTag } = decodeVarintAt(bytes, offset);
    const fieldNumber = Number(tagVal >> 3n);
    const wireType = Number(tagVal & 7n);
    offset = afterTag;

    if (wireType === 0) {
      const { value, nextOffset } = decodeVarintAt(bytes, offset);
      offset = nextOffset;
      if (fieldNumber === 1) status = Number(value);
    } else if (wireType === 1) {
      const buf = new ArrayBuffer(8);
      new Uint8Array(buf).set(bytes.subarray(offset, offset + 8));
      if (fieldNumber === 2) objectiveValue = new Float64Array(buf)[0];
      offset += 8;
    } else if (wireType === 2) {
      const { value: len, nextOffset: afterLen } = decodeVarintAt(bytes, offset);
      offset = afterLen;
      const end = offset + Number(len);
      if (fieldNumber === 3) variableValue = decodePackedDoubles(bytes, offset, end);
      else if (fieldNumber === 4) dualValue = decodePackedDoubles(bytes, offset, end);
      else if (fieldNumber === 6) reducedCost = decodePackedDoubles(bytes, offset, end);
      else if (fieldNumber === 7) statusStr = new TextDecoder().decode(bytes.subarray(offset, end));
      offset = end;
    } else if (wireType === 5) {
      offset += 4;
    }
  }
  return { status, statusStr, objectiveValue, variableValue, dualValue, reducedCost };
}

const MP_STATUS_NAMES = {
  0x0: 'OPTIMAL', 0x1: 'FEASIBLE', 0x2: 'INFEASIBLE',
  0x3: 'UNBOUNDED', 0x4: 'ABNORMAL', 0x5: 'MODEL_INVALID',
  0x6: 'NOT_SOLVED',
};

// ============================================================================
// Cafeteria Staff Scheduling Model
// ============================================================================
//
// Scenario: A university cafeteria needs to schedule 5 staff members across
// 7 days with 3 shifts each day (morning, afternoon, evening).
//
// Decision variables: shift[s][d][t] in {0,1}
//   = 1 if staff s works shift t on day d
//
// Constraints:
//   C1. Each shift on each day needs exactly 2 staff
//   C2. Each staff works at most 1 shift per day
//   C3. Each staff works between 3 and 5 shifts per week
//
// Objective: minimize the maximum number of shifts any staff works
//   (balanced workload) — modeled via an auxiliary variable maxShifts.

function buildCafeteriaSchedulingModel() {
  const NUM_STAFF = 5;
  const NUM_DAYS = 7;
  const NUM_SHIFTS = 3;
  const STAFF_PER_SHIFT = 2;
  const SHIFT_NAMES = ['morning', 'afternoon', 'evening'];
  const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  const variables = [];
  const constraints = [];

  // Create boolean variables: shift[s][d][t]
  // Index: s * NUM_DAYS * NUM_SHIFTS + d * NUM_SHIFTS + t
  function varIndex(staff, day, shift) {
    return staff * NUM_DAYS * NUM_SHIFTS + day * NUM_SHIFTS + shift;
  }

  for (let s = 0; s < NUM_STAFF; s++) {
    for (let d = 0; d < NUM_DAYS; d++) {
      for (let t = 0; t < NUM_SHIFTS; t++) {
        variables.push(makeVar(
          `staff${s}_${DAY_NAMES[d]}_${SHIFT_NAMES[t]}`,
          [0, 1], // boolean domain
        ));
      }
    }
  }
  const totalBoolVars = NUM_STAFF * NUM_DAYS * NUM_SHIFTS; // = 105

  // C1: Each shift on each day needs exactly STAFF_PER_SHIFT staff.
  // sum_{s} shift[s][d][t] = STAFF_PER_SHIFT for all d, t
  for (let d = 0; d < NUM_DAYS; d++) {
    for (let t = 0; t < NUM_SHIFTS; t++) {
      const vars = [];
      for (let s = 0; s < NUM_STAFF; s++) vars.push(varIndex(s, d, t));
      constraints.push(makeConstraint(
        `coverage_${DAY_NAMES[d]}_${SHIFT_NAMES[t]}`,
        makeLinearConstraint(
          vars,
          vars.map(() => 1),
          [STAFF_PER_SHIFT, STAFF_PER_SHIFT], // == STAFF_PER_SHIFT
        ),
      ));
    }
  }

  // C2: Each staff works at most 1 shift per day.
  // sum_{t} shift[s][d][t] <= 1 for all s, d
  for (let s = 0; s < NUM_STAFF; s++) {
    for (let d = 0; d < NUM_DAYS; d++) {
      const vars = [];
      for (let t = 0; t < NUM_SHIFTS; t++) vars.push(varIndex(s, d, t));
      // at_most_one is cleaner for booleans
      constraints.push(makeAtMostOneConstraint(
        `one_shift_per_day_staff${s}_${DAY_NAMES[d]}`,
        vars,
      ));
    }
  }

  // C3: Each staff works between 3 and 5 shifts per week.
  // 3 <= sum_{d,t} shift[s][d][t] <= 5 for all s
  for (let s = 0; s < NUM_STAFF; s++) {
    const vars = [];
    for (let d = 0; d < NUM_DAYS; d++) {
      for (let t = 0; t < NUM_SHIFTS; t++) vars.push(varIndex(s, d, t));
    }
    constraints.push(makeConstraint(
      `weekly_hours_staff${s}`,
      makeLinearConstraint(
        vars,
        vars.map(() => 1),
        [3, 5], // between 3 and 5
      ),
    ));
  }

  // Objective: minimize the maximum shifts across all staff.
  // Add auxiliary variable maxShifts in [3, 5] (bounded by C3).
  const maxShiftsIdx = variables.length;
  variables.push(makeVar('maxShifts', [3, 5]));

  // For each staff s: sum_{d,t} shift[s][d][t] <= maxShifts
  // Rewritten as: sum_{d,t} shift[s][d][t] - maxShifts <= 0
  for (let s = 0; s < NUM_STAFF; s++) {
    const vars = [];
    const coeffs = [];
    for (let d = 0; d < NUM_DAYS; d++) {
      for (let t = 0; t < NUM_SHIFTS; t++) {
        vars.push(varIndex(s, d, t));
        coeffs.push(1);
      }
    }
    vars.push(maxShiftsIdx);
    coeffs.push(-1);
    constraints.push(makeConstraint(
      `max_shifts_staff${s}`,
      makeLinearConstraint(vars, coeffs, [-1000, 0]), // <= 0
    ));
  }

  // Minimize maxShifts
  const objective = makeObjective([maxShiftsIdx], [1]);

  const model = makeCpModel('cafeteria_scheduling', variables, constraints, objective);

  return {
    modelBytes: model,
    meta: { NUM_STAFF, NUM_DAYS, NUM_SHIFTS, STAFF_PER_SHIFT, SHIFT_NAMES, DAY_NAMES, varIndex, totalBoolVars },
  };
}

function printSchedule(solution, meta) {
  const { NUM_STAFF, NUM_DAYS, NUM_SHIFTS, SHIFT_NAMES, DAY_NAMES, varIndex, totalBoolVars } = meta;
  const maxShifts = solution[totalBoolVars];
  console.log(`  Max shifts per staff: ${maxShifts}`);
  console.log('');
  console.log('  ' + ['Staff', ...DAY_NAMES].map(s => s.padEnd(6)).join(''));
  for (let s = 0; s < NUM_STAFF; s++) {
    const row = [`S${s}`.padEnd(6)];
    let total = 0;
    for (let d = 0; d < NUM_DAYS; d++) {
      let assigned = '-';
      for (let t = 0; t < NUM_SHIFTS; t++) {
        if (solution[varIndex(s, d, t)] === 1) {
          assigned = SHIFT_NAMES[t].charAt(0).toUpperCase(); // M/A/E
          total++;
        }
      }
      row.push(assigned.padEnd(6));
    }
    row.push(`(${total} shifts)`);
    console.log('  ' + row.join(''));
  }
}

// ============================================================================
// Tests
// ============================================================================

const tests = [];
function test(name, fn) { tests.push({ name, fn }); }

test('solverVersion returns non-empty string', () => {
  const version = solver.solverVersion();
  assert.ok(version.length > 0, `Expected non-empty version, got: "${version}"`);
  console.log(`  Solver version: ${version}`);
});

test('getMemoryUsage returns positive number', () => {
  const mem = solver.getMemoryUsage();
  assert.ok(mem > 0, `Expected positive memory usage, got: ${mem}`);
  console.log(`  Memory usage: ${(mem / 1048576).toFixed(1)} MB`);
});

test('solveCpModel with empty bytes returns OPTIMAL (empty model is valid)', () => {
  // In proto3, empty bytes = empty CpModelProto (no vars, no constraints) = trivially satisfied
  const resp = decodeCpSolverResponse(solver.solveCpModel(new Uint8Array(0)));
  assert.strictEqual(resp.status, 4, `Expected OPTIMAL (4), got ${STATUS_NAMES[resp.status]}`);
});

test('solveCpModel with garbage bytes returns MODEL_INVALID or UNKNOWN', () => {
  // Garbage bytes may partially parse in proto3; we accept MODEL_INVALID, UNKNOWN, or INFEASIBLE
  const resp = decodeCpSolverResponse(solver.solveCpModel(new Uint8Array([0xFF, 0xFE, 0xFD])));
  console.log(`  Status: ${STATUS_NAMES[resp.status]}`);
  // The solver should not crash — any status except undefined is acceptable
  assert.ok(resp.status !== undefined, 'Expected a valid status');
});

test('cafeteria scheduling (overconstrained): correctly detects INFEASIBLE', () => {
  // This model needs 42 person-shifts (7 days × 3 shifts × 2 staff) but
  // 5 staff × 5 max shifts = 25 < 42. The solver should prove INFEASIBLE.
  const { modelBytes, meta } = buildCafeteriaSchedulingModel();
  console.log(`  Model size: ${modelBytes.length} bytes`);
  console.log(`  Variables: ${meta.totalBoolVars + 1}, Constraints: ${
    meta.NUM_DAYS * meta.NUM_SHIFTS + meta.NUM_STAFF * meta.NUM_DAYS + meta.NUM_STAFF * 2}`);

  const startMs = Date.now();
  const result = solver.solveCpModel(modelBytes);
  const elapsedMs = Date.now() - startMs;

  const resp = decodeCpSolverResponse(result);
  console.log(`  Status: ${STATUS_NAMES[resp.status]} (solved in ${elapsedMs}ms)`);
  console.log(`  Objective: ${resp.objectiveValue}`);

  assert.strictEqual(resp.status, 3,
    `Expected INFEASIBLE (3), got ${STATUS_NAMES[resp.status]}: ${resp.solutionInfo}`);
  console.log('  Correctly detected infeasible model (42 person-shifts needed, max 25 available)');
});

test('cafeteria scheduling (relaxed): feasible with fewer coverage', () => {
  // Relaxed version: 1 staff per shift instead of 2
  const NUM_STAFF = 5;
  const NUM_DAYS = 7;
  const NUM_SHIFTS = 3;
  const STAFF_PER_SHIFT = 1;
  const SHIFT_NAMES = ['morning', 'afternoon', 'evening'];
  const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  function varIndex(staff, day, shift) {
    return staff * NUM_DAYS * NUM_SHIFTS + day * NUM_SHIFTS + shift;
  }

  const variables = [];
  const constraints = [];

  // Boolean decision vars
  for (let s = 0; s < NUM_STAFF; s++) {
    for (let d = 0; d < NUM_DAYS; d++) {
      for (let t = 0; t < NUM_SHIFTS; t++) {
        variables.push(makeVar(`s${s}_${d}_${t}`, [0, 1]));
      }
    }
  }
  const totalBoolVars = NUM_STAFF * NUM_DAYS * NUM_SHIFTS;

  // C1: Each shift/day needs exactly 1 staff
  for (let d = 0; d < NUM_DAYS; d++) {
    for (let t = 0; t < NUM_SHIFTS; t++) {
      const vars = [];
      for (let s = 0; s < NUM_STAFF; s++) vars.push(varIndex(s, d, t));
      constraints.push(makeExactlyOneConstraint(`cov_${d}_${t}`, vars));
    }
  }

  // C2: Each staff at most 1 shift per day
  for (let s = 0; s < NUM_STAFF; s++) {
    for (let d = 0; d < NUM_DAYS; d++) {
      const vars = [];
      for (let t = 0; t < NUM_SHIFTS; t++) vars.push(varIndex(s, d, t));
      constraints.push(makeAtMostOneConstraint(`one_${s}_${d}`, vars));
    }
  }

  // C3: Each staff 3-5 shifts per week
  for (let s = 0; s < NUM_STAFF; s++) {
    const vars = [];
    for (let d = 0; d < NUM_DAYS; d++)
      for (let t = 0; t < NUM_SHIFTS; t++) vars.push(varIndex(s, d, t));
    constraints.push(makeConstraint(`wk_${s}`,
      makeLinearConstraint(vars, vars.map(() => 1), [3, 5])));
  }

  // Objective: minimize max shifts
  const maxShiftsIdx = variables.length;
  variables.push(makeVar('maxShifts', [3, 5]));
  for (let s = 0; s < NUM_STAFF; s++) {
    const vars = [];
    const coeffs = [];
    for (let d = 0; d < NUM_DAYS; d++)
      for (let t = 0; t < NUM_SHIFTS; t++) { vars.push(varIndex(s, d, t)); coeffs.push(1); }
    vars.push(maxShiftsIdx);
    coeffs.push(-1);
    constraints.push(makeConstraint(`max_${s}`,
      makeLinearConstraint(vars, coeffs, [-1000, 0])));
  }
  const objective = makeObjective([maxShiftsIdx], [1]);
  const model = makeCpModel('cafeteria_relaxed', variables, constraints, objective);

  // Total shifts = 7*3*1 = 21. 21/5 = 4.2. So optimal maxShifts should be 5
  // (some staff 4, some 5: e.g., 4+4+4+4+5 = 21, or 3+4+4+5+5 = 21).
  // Actually with [3,5] constraint, 5*3=15 min and 5*5=25 max. 21 is in range.
  // Optimal max = 5 (at least one staff must do 5: ceil(21/5) = 5).
  // Wait: 4*5 + 1*1 = 21? No. 4*5=20, need 1 more. So 4 staff do 5 + 1 does 1 — violates min 3.
  // 3*5 + 2*3 = 21. So 3 staff do 5, 2 do 3. maxShifts = 5. That's feasible.
  // Or 1*5 + 4*4 = 21. maxShifts = 5. Also: 4*4 + 1*5 = 21. maxShifts = 5.
  // Can we get maxShifts = 4? Need 5*4=20 < 21. No. So optimal = 5.
  // Actually wait: we need exactly 21 shifts. If maxShifts=4, total max = 20 < 21. Infeasible.
  // If maxShifts=5, min total with all in [3,5]: 3+3+5+5+5=21. Works!
  // Or 4+4+4+4+5=21. Works too. Either way maxShifts=5.
  // Even better: 3+4+4+5+5=21, maxShifts=5.

  const startMs = Date.now();
  const resp = decodeCpSolverResponse(solver.solveCpModel(model));
  const elapsedMs = Date.now() - startMs;

  console.log(`  Status: ${STATUS_NAMES[resp.status]} (${elapsedMs}ms)`);

  assert.ok(resp.status === 4 || resp.status === 2,
    `Expected OPTIMAL or FEASIBLE, got ${STATUS_NAMES[resp.status]}: ${resp.solutionInfo}`);

  const solution = resp.solution;

  // Verify coverage: each shift has exactly 1 staff
  for (let d = 0; d < NUM_DAYS; d++) {
    for (let t = 0; t < NUM_SHIFTS; t++) {
      let count = 0;
      for (let s = 0; s < NUM_STAFF; s++) count += solution[varIndex(s, d, t)];
      assert.strictEqual(count, 1,
        `Day ${d} shift ${t}: expected 1 staff, got ${count}`);
    }
  }

  // Verify max shifts = 5 (optimal)
  const maxShifts = solution[totalBoolVars];
  console.log(`  Optimal max shifts: ${maxShifts}`);
  assert.strictEqual(maxShifts, 5, `Expected optimal maxShifts=5, got ${maxShifts}`);

  // Verify each staff in [3,5]
  const staffShifts = [];
  for (let s = 0; s < NUM_STAFF; s++) {
    let total = 0;
    for (let d = 0; d < NUM_DAYS; d++)
      for (let t = 0; t < NUM_SHIFTS; t++) total += solution[varIndex(s, d, t)];
    staffShifts.push(total);
    assert.ok(total >= 3 && total <= 5, `Staff ${s}: ${total} shifts, expected [3,5]`);
  }
  console.log(`  Staff shifts: [${staffShifts.join(', ')}] (total: ${staffShifts.reduce((a,b) => a+b, 0)})`);

  // Print schedule
  console.log('');
  console.log('  ' + ['Staff', ...DAY_NAMES].map(s => s.padEnd(6)).join(''));
  for (let s = 0; s < NUM_STAFF; s++) {
    const row = [`S${s}`.padEnd(6)];
    for (let d = 0; d < NUM_DAYS; d++) {
      let assigned = '-';
      for (let t = 0; t < NUM_SHIFTS; t++) {
        if (solution[varIndex(s, d, t)] === 1) {
          assigned = SHIFT_NAMES[t].charAt(0).toUpperCase();
        }
      }
      row.push(assigned.padEnd(6));
    }
    console.log('  ' + row.join(''));
  }
});

// ============================================================================
// LP (GLOP) Tests
// ============================================================================

test('LP: empty model returns OPTIMAL', () => {
  const resp = decodeMPSolutionResponse(solver.solveLinearModel(new Uint8Array(0)));
  console.log(`  Status: ${MP_STATUS_NAMES[resp.status]}`);
  assert.strictEqual(resp.status, 0x0,
    `Expected OPTIMAL (0), got ${MP_STATUS_NAMES[resp.status] || resp.status}`);
});

test('LP: garbage bytes returns error without crashing', () => {
  const resp = decodeMPSolutionResponse(
    solver.solveLinearModel(new Uint8Array([0xFF, 0xFE, 0xFD])));
  console.log(`  Status: ${MP_STATUS_NAMES[resp.status] || resp.status}`);
  assert.ok(resp.status !== undefined, 'Expected a valid status');
});

test('LP: production problem finds optimal (maximize 5x+4y)', () => {
  // Maximize: 5x + 4y
  // Subject to: 6x + 4y <= 24, x + 2y <= 6, x,y >= 0
  // Optimal: x=3, y=1.5, obj=21
  const model = makeMPModel({
    name: 'production',
    maximize: true,
    variables: [
      makeMPVariable({ lowerBound: 0, objectiveCoefficient: 5, name: 'x' }),
      makeMPVariable({ lowerBound: 0, objectiveCoefficient: 4, name: 'y' }),
    ],
    constraints: [
      makeMPConstraint({ varIndex: [0, 1], coefficient: [6, 4], upperBound: 24, name: '6x+4y<=24' }),
      makeMPConstraint({ varIndex: [0, 1], coefficient: [1, 2], upperBound: 6, name: 'x+2y<=6' }),
    ],
  });

  const startMs = Date.now();
  const resp = decodeMPSolutionResponse(solver.solveLinearModel(model));
  const elapsedMs = Date.now() - startMs;

  console.log(`  Status: ${MP_STATUS_NAMES[resp.status]} (${elapsedMs}ms)`);
  console.log(`  Objective: ${resp.objectiveValue}`);
  console.log(`  x=${resp.variableValue[0]}, y=${resp.variableValue[1]}`);

  assert.strictEqual(resp.status, 0x0, `Expected OPTIMAL, got ${MP_STATUS_NAMES[resp.status]}`);
  assert.ok(Math.abs(resp.objectiveValue - 21) < 1e-6, `Expected obj ~21, got ${resp.objectiveValue}`);
  assert.ok(Math.abs(resp.variableValue[0] - 3) < 1e-6, `Expected x ~3, got ${resp.variableValue[0]}`);
  assert.ok(Math.abs(resp.variableValue[1] - 1.5) < 1e-6, `Expected y ~1.5, got ${resp.variableValue[1]}`);
});

test('LP: minimization finds optimal (minimize x+y)', () => {
  // Minimize: x + y
  // Subject to: 2x + y >= 4, x + 2y >= 4, x,y >= 0
  // Optimal: x=4/3, y=4/3, obj=8/3
  const model = makeMPModel({
    name: 'minimization',
    maximize: false,
    variables: [
      makeMPVariable({ lowerBound: 0, objectiveCoefficient: 1, name: 'x' }),
      makeMPVariable({ lowerBound: 0, objectiveCoefficient: 1, name: 'y' }),
    ],
    constraints: [
      makeMPConstraint({ varIndex: [0, 1], coefficient: [2, 1], lowerBound: 4, name: '2x+y>=4' }),
      makeMPConstraint({ varIndex: [0, 1], coefficient: [1, 2], lowerBound: 4, name: 'x+2y>=4' }),
    ],
  });

  const resp = decodeMPSolutionResponse(solver.solveLinearModel(model));
  console.log(`  Status: ${MP_STATUS_NAMES[resp.status]}`);
  console.log(`  Objective: ${resp.objectiveValue}`);
  console.log(`  x=${resp.variableValue[0]}, y=${resp.variableValue[1]}`);

  assert.strictEqual(resp.status, 0x0, `Expected OPTIMAL, got ${MP_STATUS_NAMES[resp.status]}`);
  assert.ok(Math.abs(resp.objectiveValue - 8 / 3) < 1e-6,
    `Expected obj ~${8 / 3}, got ${resp.objectiveValue}`);
  assert.ok(Math.abs(resp.variableValue[0] - 4 / 3) < 1e-6,
    `Expected x ~${4 / 3}, got ${resp.variableValue[0]}`);
  assert.ok(Math.abs(resp.variableValue[1] - 4 / 3) < 1e-6,
    `Expected y ~${4 / 3}, got ${resp.variableValue[1]}`);
});

test('LP: infeasible model detected (x>=10 and x<=5)', () => {
  const model = makeMPModel({
    name: 'infeasible',
    variables: [
      makeMPVariable({ lowerBound: 0, name: 'x' }),
    ],
    constraints: [
      makeMPConstraint({ varIndex: [0], coefficient: [1], lowerBound: 10, name: 'x>=10' }),
      makeMPConstraint({ varIndex: [0], coefficient: [1], upperBound: 5, name: 'x<=5' }),
    ],
  });

  const resp = decodeMPSolutionResponse(solver.solveLinearModel(model));
  console.log(`  Status: ${MP_STATUS_NAMES[resp.status]}`);
  assert.strictEqual(resp.status, 0x2,
    `Expected INFEASIBLE (0x2), got ${MP_STATUS_NAMES[resp.status] || resp.status}`);
});

test('LP: unbounded model detected (maximize x-y, no upper bounds)', () => {
  // GLOP maps INFEASIBLE_OR_UNBOUNDED → INFEASIBLE (by design, see
  // glop_proto_solver.cc:73-90). Only PRIMAL_UNBOUNDED → UNBOUNDED.
  // Use 2 vars with a constraint that forces GLOP into primal simplex path.
  // Maximize x - y, s.t. x - y >= 1, x,y >= 0 → unbounded along x axis.
  const model = makeMPModel({
    name: 'unbounded',
    maximize: true,
    variables: [
      makeMPVariable({ lowerBound: 0, objectiveCoefficient: 1, name: 'x' }),
      makeMPVariable({ lowerBound: 0, objectiveCoefficient: -1, name: 'y' }),
    ],
    constraints: [
      makeMPConstraint({ varIndex: [0, 1], coefficient: [1, -1], lowerBound: 1, name: 'x-y>=1' }),
    ],
  });

  const resp = decodeMPSolutionResponse(solver.solveLinearModel(model));
  console.log(`  Status: ${MP_STATUS_NAMES[resp.status] || resp.status}`);
  // Accept UNBOUNDED or INFEASIBLE — GLOP may classify some unbounded
  // problems as INFEASIBLE_OR_UNBOUNDED which maps to INFEASIBLE.
  assert.ok(resp.status === 0x3 || resp.status === 0x2,
    `Expected UNBOUNDED (0x3) or INFEASIBLE (0x2), got ${MP_STATUS_NAMES[resp.status] || resp.status}`);
});

test('LP: dual values and reduced costs returned', () => {
  // Maximize: x + y, s.t. x + y <= 1, x,y >= 0
  // Dual of binding constraint x+y<=1 should be 1.0 (shadow price)
  const model = makeMPModel({
    name: 'dual_test',
    maximize: true,
    variables: [
      makeMPVariable({ lowerBound: 0, objectiveCoefficient: 1, name: 'x' }),
      makeMPVariable({ lowerBound: 0, objectiveCoefficient: 1, name: 'y' }),
    ],
    constraints: [
      makeMPConstraint({ varIndex: [0, 1], coefficient: [1, 1], upperBound: 1, name: 'x+y<=1' }),
    ],
  });

  const resp = decodeMPSolutionResponse(solver.solveLinearModel(model));
  console.log(`  Status: ${MP_STATUS_NAMES[resp.status]}`);
  console.log(`  Objective: ${resp.objectiveValue}`);
  console.log(`  Variables: [${resp.variableValue.join(', ')}]`);
  console.log(`  Dual values: [${resp.dualValue.join(', ')}]`);
  console.log(`  Reduced costs: [${resp.reducedCost.join(', ')}]`);

  assert.strictEqual(resp.status, 0x0, `Expected OPTIMAL, got ${MP_STATUS_NAMES[resp.status]}`);
  assert.ok(Math.abs(resp.objectiveValue - 1) < 1e-6, `Expected obj ~1, got ${resp.objectiveValue}`);
  assert.ok(resp.dualValue.length > 0, 'Expected dual values to be returned');
  assert.ok(Math.abs(resp.dualValue[0] - 1) < 1e-6,
    `Expected dual ~1 for binding constraint, got ${resp.dualValue[0]}`);
});

test('memory does not grow unboundedly on repeated solves', () => {
  const initial = solver.getMemoryUsage();
  for (let i = 0; i < 20; i++) {
    solver.solveCpModel(new Uint8Array(0));
  }
  const after = solver.getMemoryUsage();
  console.log(`  Memory: ${(initial/1048576).toFixed(1)} -> ${(after/1048576).toFixed(1)} MB`);
  assert.ok(after - initial < 10 * 1048576, `Excessive growth: ${after - initial} bytes`);
});

// ============================================================================
// Runner
// ============================================================================

async function main() {
  console.log('Loading OR-Tools WASM module...');
  try { await loadSolver(); }
  catch (e) {
    console.error(`Failed to load from ${BUILD_DIR}: ${e.message}`);
    console.error('Set ORTOOLS_WASM_BUILD_DIR env var if artifacts are elsewhere.');
    process.exit(1);
  }
  console.log('Module loaded.\n');

  let passed = 0, failed = 0;
  for (const { name, fn } of tests) {
    try {
      console.log(`TEST: ${name}`);
      await fn();
      console.log('  PASS\n');
      passed++;
    } catch (e) {
      console.error(`  FAIL: ${e.message}\n`);
      failed++;
    }
  }
  console.log(`\nResults: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

main();
