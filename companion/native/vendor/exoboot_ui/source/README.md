# Preferred sources for the imported Exoboot UI

This bundle preserves the original repository-relative layout and exact bytes
from `Garyu-tt/exoboot` commit
`12c5ad8fd2e63def425c6a6b42ca98fda6c80d8e`.
Every imported path, upstream source path, byte count and SHA-256 is recorded in
`../SOURCE_MANIFEST.json`. The upstream generators have not been edited.

The 132 upstream files include both Python generators, all 118 SVG inputs in
`../generated/vectors.manifest.json`, their ordering manifest and artwork
notices, canonical `tokens.json`, and the auxiliary inputs read by the original
presentation generator. Original theme/brand headers and GPL text preserve
their provenance. Auxiliary Exoboot route/web inputs are generation inputs;
the native EmergMesh application does not register their firmware controls or
ship an Exoboot web interface.

`regenerate.py` is an original EmergMesh packaging helper under GPL-2.0-only.
It loads the unchanged generators and selects the three outputs used here.
Python 3.9 or later and its standard library are sufficient. Python is a
development dependency only.

## Verify the pinned bundle

From `companion/native`:

```sh
python3 -X utf8 vendor/exoboot_ui/source/regenerate.py --check
```

On Windows, use `python -X utf8` in the same command. Check mode verifies the
imported-file digests and regenerates into a temporary directory, then compares
the exact bytes of `vectors.h`, `vectors.manifest.json` and `tokens.h` with
`vendor/exoboot_ui/generated`. It does not modify checked-in files.

## Regenerate after an intentional edit

Edit the SVG, ordering manifest or token model in this bundle, then run:

```sh
python3 -X utf8 vendor/exoboot_ui/source/regenerate.py --output build/exoboot-generated
```

This writes only the three generated files to the explicit output directory.
It reports which imported digests changed. Review the diff before adopting the
new files in `vendor/exoboot_ui/generated`, and update the provenance manifest
to identify your changes. The unchanged bundle reproduces these hashes:

| Output | SHA-256 |
| --- | --- |
| `vectors.h` | `afc44f6e335f329d845eb01dbda647ef4b79c54aac4d084642c0d20fd225cfdc` |
| `vectors.manifest.json` | `e9fe16c20a050bead8c15f3f63bf667c5a27dd41ea4986a37f951e5d81440d3d` |
| `tokens.h` | `ba36e26d90e723ef2d1e050093abb387855f0b54a2211824acc0c267646b5b04` |

For standalone vector regeneration, the unchanged tool also accepts:

```sh
python3 -X utf8 vendor/exoboot_ui/source/tools/design/compile_vectors.py --output build/exoboot-vectors
```

The wrapper evaluates `generate_design.py.outputs()` in memory to obtain the
token header without writing that upstream tool's additional web outputs.
No network access, package installation, native compilation or connection to
an Exoboot/EmergMesh device is involved.
