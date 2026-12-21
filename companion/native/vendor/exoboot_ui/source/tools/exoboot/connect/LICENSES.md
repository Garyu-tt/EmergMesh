# Connect source and artwork notices

Connect source is provided under the repository's GPL-2.0-only terms. Preserve the root `LICENSE` and these notices with source distributions.

The two chevron paths in `assets/connect.svg` are exact copies of the established Exoboot geometry in `design/exoboot-vector-r01/svg/brand/exoboot.svg`, asset commit `cf9ff9b9ada756b3314d289116637a037e3af9f6`, originally from `bdk/exo_brand_mark.h` at `46b741f4f51efd6525c22e1aa53caa2538a34815` (GPL-2.0-only). Connect adds a small line and two endpoint circles, retaining the project cyan/mint family and transparent background. This new Connect treatment does not replace the original Exoboot or Zephyr marks.

`assets/connect.ico` is generated only from this SVG by `scripts/generate_icon.py`; source and derivative hashes are in `assets/connect-icon.json`. Every target resolution is rasterized directly from vector geometry, not resized from a small bitmap. Runtime icons use the same canonical geometry through the shared R02 Direct2D renderer.

The shared R01/R02 vector package and its artwork provenance are documented in `design/exoboot-vector-r01/LICENSES.md`. In particular, the retained Zephyr wind comes from Lucide v0.456.0 under ISC. Connect uses the common semantic UI symbols and does not relicense or remove their source notices.

Portable Windows releases must also include the exact LLVM-MinGW/UCRT/C++ support-library notices from the pinned server toolchain used for the build. No claim of a signed Microsoft/Exoboot installer or Toast activation registration is made by this source tree.
