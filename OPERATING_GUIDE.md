# Canada Post Claim Runner operating guide

This guide describes the unreleased **v0.4.8** reliability update based on v0.4.7 on main. No public release artifacts are changed. See [baseline evidence](docs/PRODUCT_BASELINE.md).

The interface has two steps: **1. Import and identify late shipments; 2. Submit selected claims**. Historical internal identifiers still call tracking “step2” and submission “step3”; they are not three user-facing steps.

## Safety model

Only a completed and promoted tracking run can supply the submission queue. A `LATE_CANDIDATE` requires an authoritative successful-delivery date after the selected original Delivery Standard date. Revised estimates do not replace the original standard, and Canada Post makes the final eligibility decision.

Submission uses only Electron's built-in browser. Its queue contains only actionable `LATE_CANDIDATE` records; previously submitted, duplicate, terminal, unresolved, reconciliation-required, and otherwise unsafe records are excluded automatically. The same state is revalidated at selection, snapshot creation, immediate pre-submission, and the worker boundary. Selecting candidates and pressing **Submit selected candidates** begins live sequential processing; an uncertain final action is never retried automatically.

## Current technical contract

| Item | Current value |
| --- | --- |
| Application | `0.4.8` |
| Database schema | `10` |
| EST parser/schema | `est-import-v5` |
| Tracking API contract | `1.0.0` |
| Tracking parser | `tracking-details-official-v5` |
| Tracking pacing | sequential, `3100 ms` minimum plus `0–100 ms` positive jitter |
| Tracking test gateway | `https://api-stg.canadapost-postescanada.ca` |
| Tracking production gateway | `https://api.canadapost-postescanada.ca` |
| Linux artifact | `Canada.Post.Claim.Runner-0.4.8-linux-x86_64.AppImage` |
| Windows artifact | `Canada.Post.Claim.Runner-0.4.8-win-x64.exe` |
| macOS artifact | `Canada.Post.Claim.Runner-0.4.8-mac-universal.dmg` (publish only if Developer ID signed and notarized) |

## Supported workflow

1. Complete first-run setup and review local-data and secure-storage status.
2. Sign in to Canada Post only in the built-in browser.
3. Save current Tracking API credentials without sharing or exporting them.
4. In Step 1, import shipment history and let the tracking audit finish.
5. In Step 2, review and select the actionable late candidates.
6. Review retained status and evidence for any **Needs attention** record; unresolved records remain protected from automatic retry.
7. Select the intended candidates, submit them, and supervise CAPTCHA or manual verification in the built-in browser.

Never use a production account during automated testing. Automated browser suites use only the synthetic loopback mock portal.

## Updates

Starting with 0.4.0, **Check for Updates** uses the latest normal GitHub release from `taadaa95/canadapost-claim-runner-releases`. It accepts only the exact platform package name, approved HTTPS GitHub hosts, GitHub's SHA-256 release-asset digest, and matching downloaded size and digest. It never installs a downgrade, draft, prerelease, wrong-platform, incomplete, or hash-mismatched package.

The already-published 0.4.0-beta.1 binary contains the old updater configuration and cannot be changed remotely. Install 0.4.0 manually once when moving from that build. Existing application data remains in the same user profile. Do not create a bridge beta.

macOS opens the verified DMG and asks the operator to replace the application in Applications. The running `.app` is never self-replaced. Do not publish an unsigned macOS test DMG as a stable package.

Before publishing any stable package, run the automated checks and clean-source build in `docs/RELEASE_PROCESS.md`, then complete `MANUAL_RELEASE_GATES.md`.

## Business profiles and migration

One local profile belongs to one customer number and website username. In Settings, verify that the existing shipment history, credentials and browser session belong to that business before selecting the ownership checkbox and saving. This is an explicit attestation, not automatic verification of the portal login. If historical records may contain multiple businesses, stop and use a separate profile; do not attest to uncertain ownership. The confirmation control disappears once ownership is bound. Changing either bound identity is rejected. Restore also rejects another business or an unverified historical backup.

For another business, quit the app and launch it with `CANADA_POST_CLAIM_RUNNER_BUSINESS_PROFILE=business-name` in its environment. Names use 1–48 lowercase letters, digits or hyphens. This creates separate app data, credentials, Chromium sessions, histories, refunds, caches and logs under the normal data folder's `-business-profiles` sibling. It does not copy legacy files. Set up and verify the new business independently. There is no in-app account switch or automatic reassignment. Username changes require a reviewed migration; do not edit the ownership record by hand.

Schema 9 upgrades to schema 10 through the verified backup and transactional migration process. Previously failed live attempts without a reliable submission stage require manual reconciliation; new pre-submit failures retain safe retry eligibility. Keep the pre-migration backup: an older binary cannot open schema 10 safely. No automatic downgrade is offered.

## Stop, resume and outstanding shipments

Use Stop during tracking. Completed successful requests are checkpointed privately. Press Step 1's start action again to resume the existing dataset without importing a new one. A crash uses the same recovery path. Reuse is bound to the customer, ordered input, settings, API environment and parser/model; work older than 24 hours is fetched again. Changed input cannot reuse a checkpoint. Corrupt checkpoints fail closed and require the existing explicit incomplete-run discard action. Checkpoints never authorize submission; the whole tracking traversal must succeed and be promoted.

Previously identified unsubmitted late candidates and review records remain in the workload beyond the rolling import window. Delivered evidence with consistent identity and original standard can be reused; unresolved evidence keeps tracking. Submitted and safely closed attempts stop being outstanding. Retention is not an expiry policy: uncertain advisory deadlines do not silently delete or close claims. Missing or contradictory original Delivery Standards stay REVIEW_REQUIRED, including revised-only responses. Verified original dates and contradictions survive subsequent imports. Successful delivery, rather than an earlier failed attempt, remains the late-candidate comparison.

## History and verified resolution

Search tracking, reference or confirmation number, filter by status, choose newest/oldest/tracking order and use Load more for batches of 100. Status colors and safe failed-attempt retry remain. A Needs attention record can be resolved as submitted only with a confirmation number and verification note. Authorizing another attempt requires evidence that no submission occurred, an explicit acknowledgement and a retained audit record. A successful click or timeout is not evidence that no claim was submitted.

## Refund decisions

Canada Post communicates claim outcomes and refunds separately. The application records submission evidence and confirmation numbers, not refund approvals or amounts. The previous financial recovery interface and report exports have been removed. Existing ledger records remain in the database and continue to be covered by backup, restore and privacy deletion. No refund synchronization is planned.

## Optional schedules and encrypted backups

Automation & backups appears below Claim Contact Info and above Save Settings. Expand it for separate Shipment audit and Encrypted backups panels. Schedules are off by default; backup configuration is hidden and disabled while Off. Save schedule applies the selected frequency, including Off. Daily and weekly mean 24-hour and 7-day intervals. They run only while the app is open; there is no background service or login startup. Missed intervals produce at most one due run when idle. Last run, next run and errors are shown. Work never overlaps protected operations. Complete a manual tracking audit with a successful API request after changing credentials/parser before unattended audits can run. Scheduled audits run the full Step 1 import and tracking workflow using saved credentials and verified business identity. They never submit claims. An existing enabled schedule must be saved again to authorize automatic EST access. An interrupted tracking checkpoint must be resumed manually first. Empty imports do not track stale exports; failed or stopped imports never start tracking. Enable only if your account terms authorize unattended access.

Scheduled backups require a selected local directory, retention of 1–365 managed files and a password of at least 12 characters. Enter the password whenever saving an enabled backup schedule, including to unlock it again after restarting the app. Canceling a destination selection or a failed save clears the password field; it is never kept in renderer storage. The password is held only in process memory; JavaScript cannot guarantee erasure of every memory copy. Losing it makes backups unrecoverable. No plaintext backup is written to the destination. Authentication, archive limits and SQLite integrity are checked before older managed backups are pruned. Create backup now and Restore backup are available even when automatic backups are Off. Enter a password for each operation; creation requires confirmation. Restore requires explicit approval and a matching profile, and retains rollback copies. Both actions are disabled in isolated test mode. Temporary decrypted verification data uses the private temp directory and is removed. Do not select a network-mounted directory; filesystem APIs cannot reliably identify every mounted remote share.

## Policy and update limitations

Policy research was checked on 2026-11-30; see [source register](docs/POLICY_SOURCES.md). Deadlines remain advisory and unverified where shipment/contract/holiday evidence is insufficient. No 2027 calendar or unverified 2026 peak coverage was invented. No reminder can establish eligibility or authorize submission.

Independent Ed25519 release-signature verification is implemented, but production trust keys are not enrolled. Current updates still use the existing SHA-256 protections. The owner must approve the staged trust/signing migration in [RELEASE_SIGNATURES.md](docs/RELEASE_SIGNATURES.md) before claiming publisher-authenticated updates.
