# OR-Tools WASM build via Emscripten.
# Works on both x86 and ARM64 (Apple Silicon).
FROM ubuntu:24.04 AS env

ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y \
  git cmake build-essential python3 nodejs npm \
  xz-utils curl \
  && rm -rf /var/lib/apt/lists/*

# Install Emscripten SDK
RUN git clone https://github.com/emscripten-core/emsdk.git /opt/emsdk && \
    cd /opt/emsdk && \
    ./emsdk install latest && \
    ./emsdk activate latest

ENV PATH="/opt/emsdk:/opt/emsdk/upstream/emscripten:/opt/emsdk/node/20.18.0_64bit/bin:${PATH}"
ENV EMSDK=/opt/emsdk
RUN emcc -v

# Install binaryen for wasm-opt
RUN apt-get update && apt-get install -y binaryen && rm -rf /var/lib/apt/lists/*

# Add the library src to our build env
FROM env AS devel
WORKDIR /home/project
COPY . .

ARG CMAKE_BUILD_PARALLEL_LEVEL
ENV CMAKE_BUILD_PARALLEL_LEVEL=${CMAKE_BUILD_PARALLEL_LEVEL:-4}

FROM devel AS build
RUN . /opt/emsdk/emsdk_env.sh && \
    emcmake cmake -S. -Bbuild \
    -DCMAKE_BUILD_TYPE=Release -DBUILD_DEPS=ON \
    -DBUILD_TESTING=OFF \
    -DBUILD_EXAMPLES=OFF \
    -DUSE_COINOR=OFF \
    -DUSE_GLPK=OFF \
    -DUSE_HIGHS=OFF \
    -DUSE_PDLP=OFF \
    -DUSE_SCIP=OFF
RUN . /opt/emsdk/emsdk_env.sh && \
    cmake --build build --target ortools_wasm -j ${CMAKE_BUILD_PARALLEL_LEVEL}

# Report WASM artifact sizes
RUN echo "=== WASM Artifacts ===" && \
    find build -name "ortools_wasm*" -ls && \
    WASM_FILE=$(find build -name "ortools_wasm.wasm" -print -quit) && \
    MJS_FILE=$(find build -name "ortools_wasm.mjs" -print -quit) && \
    echo "--- Size Report ---" && \
    ls -lh "$WASM_FILE" "$MJS_FILE" && \
    RAW_GZIP=$(gzip -c "$WASM_FILE" | wc -c) && \
    echo "WASM gzipped: $(echo "$RAW_GZIP" | awk '{printf "%.2f MB\n", $1/1048576}')" && \
    MJS_GZIP=$(gzip -c "$MJS_FILE" | wc -c) && \
    echo "MJS gzipped: $(echo "$MJS_GZIP" | awk '{printf "%.2f MB\n", $1/1048576}')" && \
    TOTAL=$((RAW_GZIP + MJS_GZIP)) && \
    echo "Total gzipped: $(echo "$TOTAL" | awk '{printf "%.2f MB\n", $1/1048576}')"

FROM build AS test
RUN cd build && ctest -V
