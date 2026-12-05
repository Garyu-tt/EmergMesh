# Offline candidate verification

Use Node 22.16.0 and local Git. On a stable local copy of the candidate directory, run:

    node tools/verify-offline-candidate.mjs <directory> <trusted full commit> <trusted SHA-256>

Obtain the expected commit and digest through a separately trusted acceptance record, not from the copied manifest itself. This command checks the v1 offline-source-only manifest (at most 4096 bytes), exact archive filename, byte count, SHA-256 and embedded Git tar commit. The exporter writes `version` and `bytes` as positive decimal integer tokens; alternate fractional or exponent spellings are refused, including numbers rounded by JSON parsing. It refuses malformed evidence (including repeated JSON property names, even if escaped or identical in value), non-regular inputs and mismatches, never extracts files, and prints JSON only on success. Exit 2 indicates invalid CLI arguments; exit 1 indicates verification failure.

This is a read-only integrity check, not a signature, authorization, content audit, safe extraction tool, or proof of production readiness. Use a stable directory under trusted local control, not a concurrently modified hostile filesystem. Run the normal lab acceptance separately. No live data or network is required. Rollback: revert the verifier and its tests; no runtime or storage changes.

Focused acceptance: `node --test tools/verify-offline-candidate.test.mjs`.

## Extract a verified copy on Linux

Use a POSIX shell on the supported Linux lab platform. Only after the trusted verifier succeeds, assign `archive` and `destination` to the absolute paths of the verified tar and a new, nonexistent extraction directory whose parent already exists. Quote the actual values. Keep the archive outside the destination and use a stable, trusted directory without concurrent writers.

```sh
(
  mkdir -- "$destination" || exit 1
  tar -xf - -C "$destination" < "$archive" || exit 1
  test ! -L "$destination/EmergMesh" || exit 1
  test -d "$destination/EmergMesh" || exit 1
)
```

The expected root must be a real directory, not a symbolic link. Require exit 0 from the entire block before entering `"$destination/EmergMesh"` and running acceptance. The input redirection treats the archive path literally, and non-recursive `mkdir` refuses even an existing empty destination. On failure, do not use any partial tree; retain the verified archive and choose a different fresh destination for a retry. This is not safe extraction of arbitrary archives.

## Extract a verified copy on Windows

In a native PowerShell session, use the Windows system tar explicitly. A different tar earlier on PATH can interpret the colon in a drive-letter path as a remote archive. Keep the verified tar and the extracted tree separate, and give tar a fresh, empty destination. Enter the absolute local drive paths when prompted, without surrounding quotes (for example, `C:\lab\verified copy\candidate.tar` and `C:\lab\extracted candidate`). Spaces, apostrophes, square brackets, and non-ASCII names are literal input characters. Node opens the verified archive as binary input and starts Windows tar in the destination directory, so tar does not have to interpret either absolute path. Choose a new, nonexistent extraction directory whose parent exists. Run only after verification succeeded; do not reuse even an empty destination. Use a trusted, stable lab directory without concurrent writers. Node's non-recursive directory creation fails if another process has already created the destination, but does not protect against later replacement or changes to the archive or parent directory.

    $archive = Read-Host 'Absolute verified archive path'
    $destination = Read-Host 'Absolute new extraction directory path'
    if ($archive -notmatch '^[A-Za-z]:\\' -or $destination -notmatch '^[A-Za-z]:\\') { throw 'Use absolute local drive paths' }
    $nativeTar = Join-Path $env:SystemRoot 'System32\tar.exe'
    if (-not (Test-Path -LiteralPath $archive -PathType Leaf -ErrorAction Stop)) { throw 'Verified archive not found' }
    if (-not (Test-Path -LiteralPath $nativeTar -PathType Leaf -ErrorAction Stop)) { throw 'Windows system tar not found' }
    if (Test-Path -LiteralPath $destination -ErrorAction Stop) { throw 'Choose a new extraction directory' }
    node -e "require('node:fs').mkdirSync(process.argv[1])" -- $destination
    if ($LASTEXITCODE -ne 0) { throw 'Could not exclusively create extraction directory' }
    node -e "const fs=require('node:fs');const cp=require('node:child_process');const [tar,archive,destination]=process.argv.slice(1);const fd=fs.openSync(archive,'r');try{const r=cp.spawnSync(tar,['-xf','-'],{cwd:destination,stdio:[fd,'inherit','inherit'],windowsHide:true});if(r.error)throw r.error;process.exitCode=r.status??1}finally{fs.closeSync(fd)}" -- $nativeTar $archive $destination
    if ($LASTEXITCODE -ne 0) { throw "Candidate extraction failed: $LASTEXITCODE" }
    node -e "const fs=require('node:fs');const p=require('node:path');if(!fs.lstatSync(p.join(process.argv[1],'EmergMesh'),{throwIfNoEntry:false})?.isDirectory())process.exitCode=1" -- $destination
    if ($LASTEXITCODE -ne 0) { throw 'Expected EmergMesh extraction root directory' }

Require the entire block to succeed, including the final check that EmergMesh is a real directory, not a symbolic link or junction. Run the documented acceptance from the resulting EmergMesh directory, not the tools checkout. Do not extract after a verification failure. If extraction fails, do not run acceptance on the partial tree; choose a new destination for any retry.
