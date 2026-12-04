# Offline candidate source archive

From a Git checkout with local objects and Node 22.16.0, run:

    node tools/export-offline-candidate.mjs <full lowercase commit SHA>

The command never uses the current branch name, index or worktree as source. It asks Git for the explicitly requested commit, checks the commit recorded in the tar header, then writes a SHA-256 and byte count to `manifest.json`. The JSON printed to stdout also identifies the fresh temporary directory containing the tar and manifest. Keep both files together if copying them. Committed `.gitattributes` may exclude committed files, and submodule contents are not included. The exporter ignores user/system attributes and refuses nonempty or non-regular repository `info/attributes` at preflight. It creates fresh bare Git metadata (matching the source object format, with an empty template) inside the temporary evidence directory and reads the existing local object database from there. A later change to source `info/attributes` cannot affect that archive; private metadata is removed before reporting evidence. Use a stable, trusted checkout and local objects; this does not isolate concurrent object deletion, all Git configuration or archive implementation differences. Repeatability is verified for the same local Git version and configuration. An identical commit does not guarantee identical tar bytes across platforms or Git configurations. Record the checksum of the single archive actually handed off, not a checksum from a separately generated CI archive.

An independent reader should verify the tar's SHA-256 against a trusted copy of the manifest and compare the embedded commit with the reviewed commit:

- Linux: `sha256sum <archive>`
- PowerShell: `Get-FileHash -Algorithm SHA256 <archive>`
- Embedded commit: supply the tar to `git get-tar-commit-id` on stdin.

Test the export using `node --test tools/export-offline-candidate.test.mjs` (requires Git and tar). The test exports a pinned commit despite a later commit, changed working file and untracked data, then reads the result and checks reproducible bytes.

This is source-only integrity evidence, not a signed release, a hosted CI result, an installation, or an approval to deploy. The archive can include anything committed in the supplied tree; never export a commit containing credentials, real inventory or tenant data. Rerun normal lab acceptance in a fresh extracted directory and record its outcome separately. To roll back this tooling, revert its commit; no runtime data or schema changes.
