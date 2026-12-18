#!/bin/sh
set -eu
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
: "${EM_DEPS:?Set EM_DEPS to the isolated, pinned Exoboot dependency directory}"
python3 "$project_dir/scripts/verify_dependencies.py" "$EM_DEPS"
export EXO_TOOLCHAIN="$EM_DEPS/llvm-mingw-20261117-ucrt-ubuntu-22.04-x86_64"
export SOURCE_DATE_EPOCH=1797120000
export LC_ALL=C.UTF-8
cmake_path="$EM_DEPS/cmake-3.31.12-linux-x86_64/bin/cmake"
"$cmake_path" -S "$project_dir" -B "$project_dir/build/windows-x64" -G Ninja \
  -DCMAKE_MAKE_PROGRAM="$EM_DEPS/ninja/ninja" \
  -DCMAKE_TOOLCHAIN_FILE="$project_dir/cmake/windows-x64.cmake" \
  -DCMAKE_BUILD_TYPE=MinSizeRel -DBUILD_TESTING=ON -DEM_BUILD_INSTALLER=ON \
  -DEXOUI_BUILD_TESTS=ON -DEXOUI_BUILD_EXAMPLES=ON -DEXOUI_WARNINGS_AS_ERRORS=ON \
  -DEXOUI_SOURCE_DIR="${EM_EXOUI_SOURCE:-$project_dir/dependencies/exoui}" \
  -DCMAKE_EXE_LINKER_FLAGS="-static -Wl,--dynamicbase -Wl,--nxcompat -Wl,--high-entropy-va -Wl,--no-insert-timestamp" \
  -DCMAKE_CXX_FLAGS="-ffile-prefix-map=$project_dir=." \
  -DCMAKE_C_FLAGS="-ffile-prefix-map=$project_dir=."
"$cmake_path" --build "$project_dir/build/windows-x64" --parallel 2
python3 "$project_dir/scripts/package.py" "$project_dir/build/windows-x64" "$project_dir/dist"
