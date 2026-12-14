// Copyright 2026 Google LLC
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

// Embind wrapper exposing OR-Tools CP-SAT and GLOP solvers to JavaScript.
// Designed for Cloudflare Durable Objects (V8 isolates, single-threaded).
//
// API: protobuf-in/protobuf-out via std::string (raw bytes).
// With -sEMBIND_STD_STRING_IS_UTF8=0, std::string auto-converts to/from
// Uint8Array/ArrayBuffer on the JS side.

#include <string>

#include <emscripten/bind.h>
#include <emscripten/emscripten.h>

#include "ortools/linear_solver/linear_solver.pb.h"
#include "ortools/linear_solver/proto_solver/glop_proto_solver.h"
#include "ortools/sat/cp_model.pb.h"
#include "ortools/sat/cp_model_checker.h"
#include "ortools/sat/cp_model_solver.h"
#include "ortools/sat/sat_parameters.pb.h"
#include "ortools/util/lazy_mutable_copy.h"

namespace {

using operations_research::MPModelProto;
using operations_research::MPModelRequest;
using operations_research::MPSolutionResponse;
using operations_research::sat::CpModelProto;
using operations_research::sat::CpSolverResponse;
using operations_research::sat::CpSolverStatus;
using operations_research::sat::SatParameters;

// Returns a CpSolverResponse with MODEL_INVALID status and the given message.
std::string MakeErrorResponse(const std::string& error_message) {
  CpSolverResponse response;
  response.set_status(CpSolverStatus::MODEL_INVALID);
  response.set_solution_info(error_message);
  std::string output;
  response.SerializeToString(&output);
  return output;
}

// Applies default parameter overrides for WASM/CF Workers environment.
void ApplyWasmDefaults(SatParameters* params) {
  // Suppress stdout logging (console.log noise in CF Workers).
  params->set_log_to_stdout(false);
  // Include logs in the response proto so callers can access them.
  params->set_log_to_response(true);
  // Enable interleave_search for full portfolio search on single thread.
  // On Emscripten, DeterministicLoop falls back to SequentialLoop, which
  // runs all subsolvers (LNS, feasibility jump, RINS/RENS) sequentially.
  if (!params->interleave_search()) {
    params->set_interleave_search(true);
  }
}

}  // namespace

// Solve a CP-SAT model. Input: serialized CpModelProto bytes.
// Output: serialized CpSolverResponse bytes.
//
// NOTE: CpSolverResponse.wall_time is always 0 on Cloudflare Workers.
// The internal WallTimer uses absl::GetCurrentTimeNanos() → clock_gettime()
// → Emscripten WASI shim → Date.now(), which CF Workers freezes during
// synchronous execution ("returns the time of the last I/O").
// Measure wall time in JS instead: Date.now() before/after this call.
std::string SolveCpModel(const std::string& model_bytes) {
  CpModelProto model;
  if (!model.ParseFromString(model_bytes)) {
    return MakeErrorResponse("Failed to parse CpModelProto");
  }

  std::string validation_error =
      operations_research::sat::ValidateCpModel(model);
  if (!validation_error.empty()) {
    return MakeErrorResponse("Model validation failed: " + validation_error);
  }

  SatParameters params;
  ApplyWasmDefaults(&params);

  CpSolverResponse response =
      operations_research::sat::SolveWithParameters(model, params);

  std::string output;
  response.SerializeToString(&output);
  return output;
}

// Solve a CP-SAT model with custom parameters.
// Input: serialized CpModelProto bytes + serialized SatParameters bytes.
// Output: serialized CpSolverResponse bytes.
std::string SolveCpModelWithParams(const std::string& model_bytes,
                                   const std::string& params_bytes) {
  CpModelProto model;
  if (!model.ParseFromString(model_bytes)) {
    return MakeErrorResponse("Failed to parse CpModelProto");
  }

  std::string validation_error =
      operations_research::sat::ValidateCpModel(model);
  if (!validation_error.empty()) {
    return MakeErrorResponse("Model validation failed: " + validation_error);
  }

  SatParameters params;
  if (!params.ParseFromString(params_bytes)) {
    return MakeErrorResponse("Failed to parse SatParameters");
  }
  ApplyWasmDefaults(&params);

  CpSolverResponse response =
      operations_research::sat::SolveWithParameters(model, params);

  std::string output;
  response.SerializeToString(&output);
  return output;
}

// Solve a linear model via GLOP. Input: serialized MPModelProto bytes.
// Output: serialized MPSolutionResponse bytes.
std::string SolveLinearModel(const std::string& model_bytes) {
  MPModelProto model_proto;
  if (!model_proto.ParseFromString(model_bytes)) {
    MPSolutionResponse error_response;
    error_response.set_status(
        operations_research::MPSolverResponseStatus::MPSOLVER_MODEL_INVALID);
    error_response.set_status_str("Failed to parse MPModelProto");
    std::string output;
    error_response.SerializeToString(&output);
    return output;
  }

  MPModelRequest request;
  *request.mutable_model() = std::move(model_proto);
  request.set_solver_type(MPModelRequest::GLOP_LINEAR_PROGRAMMING);

  MPSolutionResponse response =
      operations_research::GlopSolveProto(std::move(request));

  std::string output;
  response.SerializeToString(&output);
  return output;
}

// Returns the CP-SAT solver version string.
std::string GetSolverVersion() {
  return operations_research::sat::CpSatSolverVersion();
}

// Returns the current WASM heap size in bytes.
size_t GetMemoryUsage() {
  return EM_ASM_INT({ return wasmMemory.buffer.byteLength; });
}

EMSCRIPTEN_BINDINGS(ortools_solver) {
  emscripten::function("solveCpModel", &SolveCpModel);
  emscripten::function("solveCpModelWithParams", &SolveCpModelWithParams);
  emscripten::function("solveLinearModel", &SolveLinearModel);
  emscripten::function("solverVersion", &GetSolverVersion);
  emscripten::function("getMemoryUsage", &GetMemoryUsage);
}
