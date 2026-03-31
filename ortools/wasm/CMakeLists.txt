# Embind WASM module for OR-Tools (CP-SAT + GLOP).
# Build: emcmake cmake -S. -Bbuild [flags] && cmake --build build --target ortools_wasm

if(NOT EMSCRIPTEN)
  message(FATAL_ERROR "ortools/wasm requires Emscripten (use emcmake cmake)")
endif()

set(CMAKE_EXECUTABLE_SUFFIX ".mjs")

add_executable(ortools_wasm solver_embind.cc)

target_link_libraries(ortools_wasm PRIVATE ${PROJECT_NAMESPACE}::${PROJECT_NAME})

# Embind + Emscripten link flags
target_link_options(ortools_wasm PRIVATE
  -lembind
  -sMODULARIZE=1
  -sEXPORT_ES6=1
  -sEXPORT_NAME=createSolverModule
  # CF Workers: web+worker only, strip Node.js detection (createRequire etc.)
  -sENVIRONMENT=web,worker
  # Eliminate new Function()/eval() — CF Workers blocks dynamic code generation
  -sDYNAMIC_EXECUTION=0
  -sFILESYSTEM=0
  -sINVOKE_RUN=0
  -sEXIT_RUNTIME=0
  # Memory
  -sALLOW_MEMORY_GROWTH=1
  -sINITIAL_MEMORY=16777216   # 16 MB
  -sMAXIMUM_MEMORY=100663296  # 96 MB
  # Binary data via std::string
  -sEMBIND_STD_STRING_IS_UTF8=0
  # Production flags
  -sASSERTIONS=0
  -sABORTING_MALLOC=0
)

# Compile flags for size optimization
target_compile_options(ortools_wasm PRIVATE
  -Os
  -fno-exceptions
  -DEIGEN_NO_DEBUG
)

# LTO must be in both compile and link flags
target_compile_options(ortools_wasm PRIVATE -flto)
target_link_options(ortools_wasm PRIVATE -flto)
