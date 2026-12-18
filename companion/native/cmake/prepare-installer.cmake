if(NOT EXISTS "${EM_APP_EXE}")
  message(FATAL_ERROR "Build the native Companion payload before its installer")
endif()
# Preserve the installed resource-104 filename while embedding the complete
# licenses for the current renderer. A missing notice is a build error.
set(_notice_root "${EM_SOURCE_ROOT}/LICENSES")
file(READ "${_notice_root}/Exoboot-artwork-LICENSES.md" _notice_bundle)
string(REPLACE "\r\n" "\n" _notice_bundle "${_notice_bundle}")
foreach(_notice IN ITEMS ExoUI-MIT.txt Lucide-1.31.0.txt ExoUI-THIRD_PARTY.md Historical-Exoboot-artwork-LICENSES.md)
  if(NOT EXISTS "${_notice_root}/${_notice}")
    message(FATAL_ERROR "Installer license notice is missing: ${_notice}")
  endif()
  file(READ "${_notice_root}/${_notice}" _notice_text)
  string(REPLACE "\r\n" "\n" _notice_text "${_notice_text}")
  string(FIND "${_notice_bundle}" "${_notice_text}" _notice_position)
  if(_notice_position EQUAL -1)
    message(FATAL_ERROR "Installer resource 104 omits the complete notice: ${_notice}")
  endif()
endforeach()
# Resource template uses the same source-root convention as app.rc.in.
set(CMAKE_CURRENT_SOURCE_DIR "${EM_SOURCE_ROOT}")
configure_file("${EM_SOURCE_ROOT}/resources/installer.rc.in" "${EM_OUTPUT}" @ONLY)
# The RC source names the payload file, so an updated EXE may leave its text
# unchanged. windres does not emit dependencies for RCDATA; force its rebuild
# whenever one of this custom command's explicit dependencies changes.
file(TOUCH "${EM_OUTPUT}")
