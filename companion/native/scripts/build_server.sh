#!/bin/sh
set -eu
project_dir=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
: "${EM_DEPS:?Set EM_DEPS to the isolated, pinned Exoboot dependency directory}"
llvm_dir=llvm-mingw-20261117-ucrt-ubuntu-22.04-x86_64
cmake_dir=cmake-3.31.12-linux-x86_64
ninja_dir=ninja
python3 "$project_dir/scripts/verify_dependencies.py" "$EM_DEPS" \
  --build-layout "$llvm_dir" "$cmake_dir" "$ninja_dir"
export EXO_TOOLCHAIN="$EM_DEPS/$llvm_dir"
export SOURCE_DATE_EPOCH=1797120000
export LC_ALL=C.UTF-8
cmake_path="$EM_DEPS/$cmake_dir/bin/cmake"
"$cmake_path" -S "$project_dir" -B "$project_dir/build/windows-x64" -G Ninja \
  -DCMAKE_MAKE_PROGRAM="$EM_DEPS/$ninja_dir/ninja" \
  -DCMAKE_TOOLCHAIN_FILE="$project_dir/cmake/windows-x64.cmake" \
  -DCMAKE_BUILD_TYPE=MinSizeRel -DBUILD_TESTING=ON -DEM_BUILD_INSTALLER=ON \
  -DCMAKE_CXX_FLAGS="-ffile-prefix-map=$project_dir=." \
  -DCMAKE_C_FLAGS="-ffile-prefix-map=$project_dir=."
"$cmake_path" --build "$project_dir/build/windows-x64" --parallel 2
python3 "$project_dir/scripts/package.py" "$project_dir/build/windows-x64" "$project_dir/dist"
