# Canada Post Claim Runner

This unreleased **v0.4.8** reliability branch is based on v0.4.7 on main (commit `c291ca7fbffac508e1170f8d9aca2810616cfa08`). It does not publish or replace any public release artifacts. See [baseline provenance](docs/PRODUCT_BASELINE.md).

Independent local software for auditing Canada Post shipments and submitting selected late-delivery tickets under operator supervision. It is not affiliated with or endorsed by Canada Post. Canada Post decides eligibility and refunds.

## Two-step workflow

1. **Import and identify late shipments.** Import EST shipment history, then finish the tracking audit.
2. **Submit selected claims.** Review the protected candidate queue, select records, and supervise the built-in browser, including login or CAPTCHA when required.

Settings, History and Results support these two steps. Internal source identifiers retain older step2/tracking and step3/submission names.

A late candidate requires an authoritative original Delivery Standard and a successful-delivery date after it. Revised estimates never become original standards. Missing or contradictory evidence requires review. An earlier failed delivery attempt does not replace the successful-delivery date in this rule. Policy guidance is advisory; it does not predict approval.

Only a complete promoted tracking run can supply the immutable, revalidated submission queue. Submitted, duplicate and uncertain attempts remain protected. Uncertain submissions are never retried automatically.

## Local improvements

- Explicit business ownership with separate local profiles; no silent historical reassignment.
- Outstanding claims retained beyond the rolling import window, recent tracking checkpoints and verified delivered-evidence caching.
- Searchable, filtered, sorted History with incremental loading and contextual verified resolution.
- Claim History and evidence focus on submission status; refund decisions and payments are managed by Canada Post. Historical financial records remain compatible with schema 9 but are no longer exposed through the application.
- Optional app-only Step 1 audit schedules (EST import followed by tracking) and encrypted local backups with integrity verification and retention; disabled by default. Manual encrypted backup and restore are available independently of the backup schedule.
- SHA-256 update protection plus independent signature-verification infrastructure awaiting production trust-key enrollment.
- English and Canadian French. No demo mode, mandatory cloud service or email integration.

Financial recovery, manual outcome entry and report export have been retired. Intelligence 360 and email synchronization are not planned. Verified deadline coverage, production signing credentials, portal/commercial authorization and qualified legal review remain gates. See the [operating guide](OPERATING_GUIDE.md), [architecture](docs/ARCHITECTURE.md), and [commercial readiness](docs/COMMERCIAL_READINESS.md).

The complete requirement audit, test evidence, blockers and manual checklist are in [the improvement handoff](docs/PRODUCT_IMPROVEMENT_REPORT.md).

## Development and non-visual validation

Use a supported Node version with `node:sqlite` (minimum 22.5; validation used Node 26). Install locked dependencies with `npm ci`. `npm start` launches Electron and is an operator action; the improvement pass did not run it.

```bash
npm run test:nonvisual
npm run lint
npm run format:check
npm run typecheck
npm run secret-scan
npm run release:audit
npm audit --omit=dev
```

The non-visual runner blocks external network connections and application/browser launches, uses synthetic fixtures and loopback services, and excludes browser/Electron suites. It covers migrations, account checks, interruption recovery, queue/duplicate safeguards, refund deduplication, backups, localization and update integrity. The existing `npm test`, accessibility and Electron suites include browser/application checks; run those separately when authorized. Type checking retains the repository's limited checked-JavaScript scope.

## Storage, builds and release gates

SQLite schema 9 owns shipment, run, claim and financial evidence. Migration takes a verified backup before changing existing databases and commits only after integrity checks. Credentials use the existing OS-keyring/device encryption; backups exclude credentials and sessions. See [privacy and retention draft](docs/PRIVACY_AND_RETENTION.md), [backup handling](docs/BACKUP_HANDLING.md), and [database recovery](docs/DATABASE_MIGRATIONS.md).

For a local Linux test package, `npm run package:linux` uses `--publish never`. Packaging does not authorize launch or publication. Never zip a live profile or working directory into a release. Existing release branch/source guards, public-asset allowlists and manual approval gates remain intact. See [release procedures](docs/RELEASE_PROCESS.md), [signature migration](docs/RELEASE_SIGNATURES.md) and [MANUAL_RELEASE_GATES.md](MANUAL_RELEASE_GATES.md).

Historical development reports are indexed under [docs/archive](docs/archive/README.md); they are not current operating instructions.
