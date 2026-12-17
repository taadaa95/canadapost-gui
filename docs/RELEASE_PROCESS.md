# Stable release process

Release builds use one normal version stream and never require `RELEASE_CHANNEL`. Source archives use the explicit release allowlist, require a clean Git worktree, scan for prohibited content and secrets, and are re-audited after extraction.

For a reviewed clean commit:

```bash
npm ci
npm run release:guard
npm test
npm run test:dev10
npm run test:updates
npm run test:localization
npm run test:accessibility
npm run lint
npm run lint:dev10
npm run format:check
npm run typecheck
npm run coverage
npm run test:mock-portal
npm run secret-scan
npm run release:audit
npm audit --omit=dev --audit-level=high
npm run release:package
```

`release:guard` rejects a dirty tree, a commit different from `RELEASE_SOURCE_COMMIT`, or a branch other than `feature/product-improvements-v046` by default. This is the historical v0.4.7 packaging branch, not an application update channel. Native package jobs run only on explicit validation dispatch from this branch.

Native GitHub-hosted runners install locked dependencies, rerun tests, build the canonical Linux x64 AppImage, Windows x64 NSIS installer, and macOS universal DMG, audit packaged content, and generate:

- `SHA256SUMS.txt` plus a platform-specific internal copy;
- package-size report;
- CycloneDX SBOM and dependency licence inventory;
- provenance bound to the exact source SHA;
- `releases/v<version>.json` with manual validation still marked pending.

Only the supported platform binaries and one combined `SHA256SUMS.txt` belong in the normal public download set. Legacy per-platform manifests may remain only where an installed Dev 10 updater requires them. Keep internal audit metadata outside the public asset list.

Do not create or publish the GitHub release until Kris manually validates every exact platform binary. A public macOS binary must also be Developer ID signed and notarized. See `MANUAL_RELEASE_GATES.md` and `docs/GITHUB_UPDATES.md`.


## Unreleased product improvement branch

The v0.4.6 package was verified against source `6b33982fec0266a47ba6a0332d6d9a7f00dc36e5`; GitHub main now contains the v0.4.7 baseline. The improvement branch is `feature/product-improvements-v046`. Do not build a supposed v0.4.6 recovery from main. See `PRODUCT_BASELINE.md`. The v0.4.7 candidate migrates the canonical release guard to the improvement branch. Public assets remain unchanged. The v0.4.8 reliability branch is validation-only; review and explicitly authorize any future packaging branch and release metadata changes.

For a non-visual local validation session, use `npm run test:nonvisual`, lint, formatting, type checking, secret scanning and source/package audits. Do not run `npm test`, browser/accessibility suites or packaged smoke launchers when Electron/browser launch is prohibited. A local test build uses `electron-builder --linux AppImage --x64 --publish never`, with a visibly local-test artifact filename. Building and extracting an ASAR is not a signing/notarization result. Manual platform checks remain pending.

The package must include `config/release-trust.json` and all new feature modules. Keep SHA-256 and byte-size verification. Independent release signing requires owner-enrolled public keys, a transition policy, external private-key custody and the migration described in `RELEASE_SIGNATURES.md`. Do not add signature assets to a public release before approving the compatibility migration and updating the release metadata/asset validators together. Current normal public-asset gates remain unchanged. Windows and macOS production credentials and native verification are still required; see `COMMERCIAL_READINESS.md`.
