if(NOT EXISTS "${EM_APP_EXE}")
  message(FATAL_ERROR "Build the native Companion payload before its installer")
endif()
# Resource template uses the same source-root convention as app.rc.in.
set(CMAKE_CURRENT_SOURCE_DIR "${EM_SOURCE_ROOT}")
configure_file("${EM_SOURCE_ROOT}/resources/installer.rc.in" "${EM_OUTPUT}" @ONLY)
# The RC source names the payload file, so an updated EXE may leave its text
# unchanged. windres does not emit dependencies for RCDATA; force its rebuild
# whenever one of this custom command's explicit dependencies changes.
file(TOUCH "${EM_OUTPUT}")
