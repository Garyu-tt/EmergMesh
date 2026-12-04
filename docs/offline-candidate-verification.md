# Offline candidate verification

Use Node 22.16.0 and local Git. On a stable local copy of the candidate directory, run:

    node tools/verify-offline-candidate.mjs <directory> <trusted full commit> <trusted SHA-256>

Obtain the expected commit and digest through a separately trusted acceptance record, not from the copied manifest itself. This command checks the v1 offline-source-only manifest (at most 4096 bytes), exact archive filename, byte count, SHA-256 and embedded Git tar commit. It refuses malformed evidence (including repeated JSON property names, even if escaped or identical in value), non-regular inputs and mismatches, never extracts files, and prints JSON only on success. Exit 2 indicates invalid CLI arguments; exit 1 indicates verification failure.

This is a read-only integrity check, not a signature, authorization, content audit, safe extraction tool, or proof of production readiness. Use a stable directory under trusted local control, not a concurrently modified hostile filesystem. Run the normal lab acceptance separately. No live data or network is required. Rollback: revert the verifier and its tests; no runtime or storage changes.

Focused acceptance: `node --test tools/verify-offline-candidate.test.mjs`.

## Extract a verified copy on Windows

In a native PowerShell session, use the Windows system tar explicitly. A different tar earlier on PATH can interpret the colon in a drive-letter path as a remote archive. Keep the verified tar and the extracted tree separate, and give tar a fresh, empty destination. Replace both example paths below before running the block: `$archive` must be the absolute path to the exact already verified copy; `$destination` must be the absolute path to a fresh, empty lab directory you have created.

    $archive = 'C:\Lab\verified copy\candidate.tar'
    $destination = 'C:\Lab\empty extraction directory'
    $nativeTar = Join-Path $env:SystemRoot 'System32\tar.exe'
    & $nativeTar -xf $archive -C $destination
    if ($LASTEXITCODE -ne 0) { throw "Candidate extraction failed: $LASTEXITCODE" }

Run the documented acceptance from the resulting EmergMesh directory, not the tools checkout. Do not retry with another tar after a verification failure.
