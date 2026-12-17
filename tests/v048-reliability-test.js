'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const db = require('../lib/claim-database');
const profile = require('../lib/account-profile');
const queue = require('../lib/step3-queue-service');
const { submissionReadiness, readClaimsCsv } = require('../lib/claim-queue');
const { classifyEligibility } = require('../lib/policy-engine');
const { classifyClaimOutcome, extractConfirmationNumber } = require('../lib/step3/outcome');
const lifecycle = require('../lib/step3/submission-lifecycle');
const { faultPoint } = require('../lib/fault-injection');
const { TrackingCheckpoint, hasUsableCheckpoint } = require('../lib/tracking-checkpoint');
const { parseTrackingJson } = require('../lib/tracking-json');
const { buildCanonicalShipment, buildClassificationInput } = require('../lib/normalized-shipment');
const { sha256Canonical } = require('../lib/canonical-json');
const archive = require('../lib/archive-tools');
const encrypted = require('../lib/encrypted-backup');
const privacy = require('../lib/privacy-deletion');
const { isClaimEvidenceFile } = require('../lib/claim-evidence-files');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpcr-v048-'));
const identity = { estCustomerNumber: '1234567', webUsername: 'synthetic-business' };
const passphrase = 'synthetic-reliability-backup-passphrase';
const realNow = Date.now;
const oldFault = process.env.CPCR_FAULT_POINT;
const oldNodeEnv = process.env.NODE_ENV;

function candidate(database, pin, fields = {}) {
  const runId = db.startRun(database, 'tracking', { synthetic: true });
  const input = {
    trackingNumber: pin, referenceNumber: 'SYN-REF', destinationPostalCode: 'K1A0B1',
    destinationProvince: 'ON', serviceCode: 'DOM.XP', originalExpectedDeliveryDate: '2026-06-01',
    expectedDeliveryDate: '2026-06-01', firstAttemptDate: '2026-06-02', actualDeliveryDate: '2026-06-03',
    exclusionSignals: [], conflictCodes: [], normalizedEvents: [], ...fields
  };
  const classification = classifyEligibility(input, { asOf: '2026-06-05', classificationTimestamp: '2026-06-05T12:00:00.000Z' });
  assert.equal(classification.classification, 'LATE_CANDIDATE');
  const record = db.recordClassification(database, pin, classification, input, { runId });
  db.finishRun(database, runId, 'complete', { total: 1, success: 1 });
  return { record, input };
}

function testOutcomes() {
  const statuses = [
    ['Your ticket number will be emailed to you.', 'unknown'],
    ['Your confirmation number should arrive shortly.', 'unknown'],
    ['Ticket number pending', 'unknown'],
    ['Submit a refund request for this package.', undefined],
    ['Enter your ticket number: CP-1234567', 'unknown'],
    ['Previous ticket number: CP-1234567', 'unknown'],
    ['If an inquiry of this type already exists for this tracking number, contact support.', undefined],
    ['Confirmation number: 000000', 'unknown'],
    ['Confirmation number: CP-1234567. Confirmation number: CP-7654321', 'unknown'],
    ['Thank you. Service ticket number: CP-1234567. Something went wrong.', 'unknown'],
    ['Thank you. Service ticket number: CP-1234567. An inquiry of this type already exists for this tracking number.', 'unknown'],
    ['Thank you. Service ticket number: CP-1234567', 'submitted'],
    ['Confirmation # ABCD-9988', 'submitted'],
    ['Your request was submitted. Confirmation number: QA-12345', 'submitted'],
    ['An inquiry or refund request already exists for this tracking number.', 'already_submitted'],
    ['This shipment is not eligible for an on-time delivery refund.', 'rejected'],
    ['Something went wrong. Try again later.', 'failed'],
    ['Votre demande a été soumise. Numéro de confirmation : QA-12345', 'submitted'],
    ['Votre demande a été soumise. Numéro de confirmation à venir.', 'unknown'],
    ['Une demande de remboursement existe déjà pour ce colis.', 'already_submitted'],
    ['Cet envoi n’est pas admissible à un remboursement.', 'rejected']
  ];
  for (const [message, expected] of statuses) assert.equal(classifyClaimOutcome(message)?.status, expected, message);
  assert.equal(extractConfirmationNumber('Ticket number pending'), '');
  assert.equal(extractConfirmationNumber('Reference Number 1 4437985733418118'), '');
}

async function testSubmissionFaults() {
  // This invokes the same orchestration, fault points, and database APIs as
  // the live worker, replacing only navigation, click, and capture with
  // synthetic adapters. No production URL, credentials or browser is used.
  const cases = [
    ['before_navigation', null, 0], ['after_navigation', null, 0],
    ['after_tracking_entry', 'failed', 0], ['after_form_completion', 'failed', 0],
    ['before_final_submission', 'failed', 0],
    ['immediately_after_submission', 'unknown', 1], ['before_confirmation_capture', 'unknown', 1],
    ['during_evidence_write', 'submitted', 1], ['during_database_write', 'submitted', 1],
    ['during_process_termination', 'submitted', 1], ['', 'submitted', 1]
  ];
  process.env.NODE_ENV = 'test';
  for (const [point, status, clicks] of cases) {
    const file = path.join(root, `fault-${point || 'none'}.sqlite`);
    const pin = '9900000000000001';
    candidate(file, pin);
    process.env.CPCR_FAULT_POINT = point;
    let attempt = null;
    let dispatched = 0;
    try {
      await lifecycle.prepareNavigation(async () => {});
      attempt = db.beginClaimAttempt(file, { trackingNumber: pin });
      await lifecycle.prepareForm(async () => { faultPoint('after_tracking_entry'); });
      const result = await lifecycle.runFinalSubmission({
        click: async mark => { mark(); dispatched++; },
        markPending: () => db.markFinalActionPending(file, attempt),
        capture: async () => classifyClaimOutcome('Your request was submitted. Confirmation number: QA-12345'),
        persist: outcome => db.completeClaimAttempt(file, attempt, outcome)
      });
      // Evidence writing is deliberately non-fatal once the result is durable.
      try { await lifecycle.saveEvidence(async () => {}); } catch (error) { assert.equal(error.faultPoint, 'during_evidence_write'); }
      lifecycle.completeWorkerAttempt(file, attempt, result);
      await lifecycle.terminateWorker(async () => {});
    } catch (error) {
      assert.equal(error.code, 'SYNTHETIC_FAULT');
      if (attempt) db.completeClaimAttempt(file, attempt, { status: dispatched ? 'unknown' : 'failed', errorCode: error.code });
    }
    assert.equal(dispatched, clicks, point);
    db.markInterruptedAttempts(file);
    assert.equal(db.latestAttemptState(file, pin)?.status || null, status, point);
    assert.equal(queue.previewCandidates(file).count, [null, 'failed'].includes(status) ? 1 : 0, point);
    if (status === 'submitted') assert.equal(db.latestAttemptState(file, pin).confirmation_number, 'QA-12345');
  }
  delete process.env.CPCR_FAULT_POINT;
  const crashDb = path.join(root, 'crash.sqlite');
  const pin = '9900000000000002';
  candidate(crashDb, pin);
  const result = spawnSync(process.execPath, ['-e', `
    const db = require('./lib/claim-database');
    const lifecycle = require('./lib/step3/submission-lifecycle');
    const id = db.beginClaimAttempt(process.argv[1], { trackingNumber: process.argv[2] });
    lifecycle.runFinalSubmission({
      click: async mark => { mark(); process.exit(73); },
      markPending: () => db.markFinalActionPending(process.argv[1], id),
      capture: async () => { throw Error('must not reach capture'); },
      persist: () => {}
    });`, crashDb, pin], { cwd: path.join(__dirname, '..') });
  assert.equal(result.status, 73);
  db.markInterruptedAttempts(crashDb);
  assert.equal(db.latestAttemptState(crashDb, pin).status, 'unknown');
  assert.equal(queue.previewCandidates(crashDb).count, 0);
  assert.throws(() => db.beginClaimAttempt(crashDb, { trackingNumber: pin }), /uncertain/);
  const attempt = db.latestAttemptState(crashDb, pin);
  assert.throws(() => db.reconcileAttempt(crashDb, attempt.id, 'retry', 'No verification'), /VERIFICATION/);
  db.reconcileAttempt(crashDb, attempt.id, 'retry', 'Verified no submission in portal.', '', { verified: true, noSubmissionConfirmed: true });
  assert.equal(queue.previewCandidates(crashDb).count, 1);
}

function testReadiness() {
  const database = path.join(root, 'readiness.sqlite');
  const runId = db.startRun(database, 'tracking');
  const records = [];
  for (const [index, fields] of [{}, { referenceNumber: '' }, { destinationPostalCode: '' }, { destinationPostalCode: 'NOTPOSTAL' }].entries()) {
    const pin = `990000000000000${index}`;
    const input = { trackingNumber: pin, referenceNumber: 'SYN-REF', destinationPostalCode: 'K1A0B1', destinationProvince: 'ON', serviceCode: 'DOM.XP', originalExpectedDeliveryDate: '2026-06-01', expectedDeliveryDate: '2026-06-01', firstAttemptDate: '2026-06-02', actualDeliveryDate: '2026-06-03', ...fields };
    const result = classifyEligibility(input, { asOf: '2026-06-05', classificationTimestamp: '2026-06-05T12:00:00.000Z' });
    assert.equal(result.classification, 'LATE_CANDIDATE');
    records.push(db.recordClassification(database, pin, result, input, { runId }));
  }
  db.finishRun(database, runId, 'complete', { total: 4, success: 4 });
  const preview = queue.previewCandidates(database);
  assert.equal(preview.executableCount, 1);
  assert.equal(preview.invalidItems.length, 3);
  assert.equal(preview.invalidItems[0].executable, false);
  assert(preview.invalidItems.every(item => item.submissionIssueCodes.length > 0));
  const destination = { csvPath: path.join(root, 'worker.csv'), snapshotPath: path.join(root, 'snapshot.json') };
  assert.throws(() => queue.createRunSnapshot(database, [{ recordId: preview.invalidItems[0].recordId, evidenceHash: preview.invalidItems[0].evidenceHash }], destination, { now: '2026-06-05' }), error => error.code === 'STEP3_REFERENCE_INVALID');
  const snapshot = queue.createRunSnapshot(database, preview.items.map(({ recordId, evidenceHash }) => ({ recordId, evidenceHash })), destination, { now: '2026-06-05' });
  const row = readClaimsCsv(snapshot.csvPath).rows[0];
  assert.equal(submissionReadiness(row).ready, true);
  assert.equal(JSON.parse(fs.readFileSync(snapshot.snapshotPath)).items[0].submissionDataHash, submissionReadiness(row).formHash);
  assert.notEqual(submissionReadiness({ ...row, 'Reference #': 'ALTERED' }).formHash, submissionReadiness(row).formHash);
  assert.equal(db.listClaimHistory(database).length, 0);
  assert.equal(submissionReadiness({ 'Tracking PIN': 'SYN-123', 'Reference #': '  ', 'Destination Postal Code': 'K1A0B1' }).ready, false);
}

function testCheckpoint() {
  const payload = { pin: 'SYN-DELIVERED', activeExists: true, archiveExists: false, signatureImageExists: false, suppressSignature: false,
    serviceName: 'Xpresspost', expectedDeliveryDate: '2026-06-07', significantEvents: [{ eventIdentifier: '1496', eventDescription: 'Delivered', eventDate: '2026-06-10', eventTime: '10:00:00', eventTimeZone: 'EDT' }] };
  const canonicalShipment = buildCanonicalShipment({ detail: parseTrackingJson(payload, payload.pin), row: { 'Shipment Date': '2026-06-01' } });
  const classificationInput = buildClassificationInput(canonicalShipment);
  const item = { pin: payload.pin, canonicalShipment, classificationInput, classification: classifyEligibility(classificationInput), rawEvents: [] };
  const file = path.join(root, 'checkpoint.json');
  const binding = { account: 'synthetic-account', rows: [payload.pin], settings: {}, environment: 'test' };
  const origin = Date.parse('2026-06-12T12:00:00Z');
  Date.now = () => origin;
  new TrackingCheckpoint(file, binding).save(item, { passed: true }, new Date(origin).toISOString());
  Date.now = () => origin + 23 * 3600000;
  const resumed = new TrackingCheckpoint(file, binding);
  const oldEntry = resumed.get(payload.pin);
  assert(oldEntry);
  resumed.save(item, oldEntry.semantics);
  assert.equal(resumed.get(payload.pin).savedAt, oldEntry.savedAt);
  Date.now = () => origin + 24 * 3600000;
  assert.equal(new TrackingCheckpoint(file, binding).get(payload.pin), null);
  Date.now = () => origin + 46 * 3600000;
  assert.equal(new TrackingCheckpoint(file, binding).get(payload.pin), null);
  assert.equal(hasUsableCheckpoint(file), false);
  const { checksum, ...body } = JSON.parse(fs.readFileSync(file));
  assert(checksum);
  for (const savedAt of ['invalid', new Date(Date.now() + 1000).toISOString()]) {
    body.items[payload.pin].savedAt = savedAt;
    fs.writeFileSync(file, JSON.stringify({ ...body, checksum: sha256Canonical(body) }));
    assert.equal(new TrackingCheckpoint(file, binding).get(payload.pin), null);
    assert.equal(hasUsableCheckpoint(file), false);
  }
  Date.now = realNow;
}

async function testBackups() {
  const database = path.join(root, 'source.sqlite');
  const dataDir = path.join(root, 'data'); fs.mkdirSync(dataDir);
  profile.bindIdentity(database, identity, true);
  const pin = '9900000000000005';
  candidate(database, pin);
  const morePins = ['9900000000000010', '9900000000000011', '9900000000000012', '9900000000000013'];
  for (const trackingNumber of morePins) db.upsertShipment(database, { trackingNumber });
  const oldBackup = path.join(root, 'old.cpcrbackup');
  const options = { dbPath: database, dataDir, config: identity, appVersion: '0.4.8', password: passphrase, tempDirectory: root };
  await encrypted.createEncryptedBackup({ ...options, destination: oldBackup });
  const attempt = db.beginClaimAttempt(database, { trackingNumber: pin });
  db.markFinalActionPending(database, attempt);
  db.completeClaimAttempt(database, attempt, { status: 'submitted', confirmationNumber: 'QA-12345' });
  for (const kind of ['error', 'error-global', 'already-submitted', 'submitted', 'rejected', 'captcha', 'dry-run']) {
    for (const extension of ['png', 'txt']) fs.writeFileSync(path.join(dataDir, `claim-${kind}-row-2-synthetic.${extension}`), `synthetic ${kind} ${extension}`);
  }
  const screenshot = path.join(dataDir, 'claim-submitted-row-2-synthetic.png');
  db.completeClaimAttempt(database, attempt, { status: 'submitted', confirmationNumber: 'QA-12345', screenshotPath: screenshot });
  for (const [index, status] of ['already_submitted', 'unknown', 'submitted_manual', 'rejected'].entries()) {
    const id = db.beginClaimAttempt(database, { trackingNumber: morePins[index] });
    db.markFinalActionPending(database, id);
    if (status === 'submitted_manual') {
      db.completeClaimAttempt(database, id, { status: 'unknown' });
      db.reconcileAttempt(database, id, 'submitted', 'Verified existing synthetic ticket.', 'QA-MANUAL-123', { verified: true });
    } else db.completeClaimAttempt(database, id, { status });
  }
  fs.writeFileSync(path.join(dataDir, 'unrelated-private.txt'), 'must not be included');
  const newerBackup = path.join(root, 'new.cpcrbackup');
  await encrypted.createEncryptedBackup({ ...options, destination: newerBackup });
  const older = encrypted.restoreEncryptedBackup({ ...options, source: oldBackup });
  assert.equal(older.preservedAttempts, 5);
  for (const trackingNumber of morePins) assert.equal(db.canAutomaticallyAttempt(database, trackingNumber).allowed, false);
  assert.equal(db.latestAttemptState(database, pin).confirmation_number, 'QA-12345');
  assert.equal(queue.previewCandidates(database).count, 0);
  const freshDb = path.join(root, 'fresh.sqlite');
  const freshData = path.join(root, 'fresh-data');
  db.withDatabase(freshDb, () => {});
  const fresh = encrypted.restoreEncryptedBackup({ ...options, dbPath: freshDb, dataDir: freshData, source: newerBackup });
  assert(fresh.ok && fresh.freshHistoryWarning);
  assert.equal(db.latestAttemptState(freshDb, pin).status, 'submitted');
  const evidenceNames = fs.readdirSync(freshData).filter(isClaimEvidenceFile);
  assert.equal(evidenceNames.length, 14);
  assert(!fs.existsSync(path.join(freshData, 'unrelated-private.txt')));
  assert.equal(db.latestAttemptState(freshDb, pin).screenshot_path, path.join(freshData, path.basename(screenshot)));
  assert(encrypted.restoreEncryptedBackup({ ...options, source: newerBackup }).ok);
  assert(encrypted.restoreEncryptedBackup({ ...options, source: newerBackup }).ok);
  const wrongDb = path.join(root, 'wrong.sqlite');
  profile.bindIdentity(wrongDb, { ...identity, estCustomerNumber: '7654321' }, true);
  assert.throws(() => encrypted.restoreEncryptedBackup({ ...options, dbPath: wrongDb, source: newerBackup }), /MISMATCH/);
  const configPath = path.join(root, 'settings.json');
  fs.writeFileSync(configPath, 'original');
  assert.throws(() => encrypted.restoreEncryptedBackup({ ...options, source: newerBackup, configPath, configWriter: () => {
    fs.writeFileSync(configPath, 'changed'); throw Error('synthetic-config-failure');
  } }), /synthetic-config-failure/);
  assert.equal(fs.readFileSync(configPath, 'utf8'), 'original');
  assert.equal(db.latestAttemptState(database, pin).confirmation_number, 'QA-12345');
  assert(!fs.existsSync(database + '.restore-journal.json'));
  const interrupted = spawnSync(process.execPath, ['-e', `
    require('./lib/encrypted-backup').restoreEncryptedBackup({
      source: process.argv[1], dbPath: process.argv[2], dataDir: process.argv[3], configPath: process.argv[4],
      password: process.argv[5], configWriter: () => {
        require('fs').writeFileSync(process.argv[4], 'interrupted'); process.exit(73);
      }
    });`, newerBackup, database, dataDir, configPath, passphrase], { cwd: path.join(__dirname, '..') });
  assert.equal(interrupted.status, 73);
  assert(fs.existsSync(database + '.restore-journal.json'));
  assert(archive.recoverInterruptedRestore({ dbPath: database, dataDir, configPath }));
  assert.equal(fs.readFileSync(configPath, 'utf8'), 'original');
  assert.equal(db.latestAttemptState(database, pin).confirmation_number, 'QA-12345');
  assert.equal(queue.previewCandidates(database).count, 0);
  const conflictingDb = path.join(root, 'conflicting.sqlite');
  await db.createDatabaseBackup(database, conflictingDb);
  db.withDatabase(conflictingDb, connection => connection.prepare("UPDATE claim_attempts SET confirmation_number = 'QA-CONFLICT-999' WHERE id = ?").run(attempt));
  const conflicting = path.join(root, 'conflicting.cpcrbackup');
  await encrypted.createEncryptedBackup({ ...options, dbPath: conflictingDb, destination: conflicting });
  assert.throws(() => encrypted.restoreEncryptedBackup({ ...options, source: conflicting }), /BACKUP_HISTORY_CONFLICT/);
  assert.equal(db.latestAttemptState(database, pin).confirmation_number, 'QA-12345');

  // Delete this shipment: old backups must not resurrect it or erase tombstones.
  privacy.deleteData({ dbPath: database, scope: { trackingNumbers: [pin] }, locale: 'en-CA', confirmed: true,
    typedPhrase: privacy.CONFIRMATION_PHRASES['en-CA'].selected, ownedRoots: [dataDir],
    transactionRoot: path.join(root, 'privacy-tmp'), receiptDirectory: path.join(root, 'receipts'), applicationVersion: '0.4.8' });
  assert.equal(db.canAutomaticallyAttempt(database, pin).allowed, false);
  assert.throws(() => encrypted.restoreEncryptedBackup({ ...options, source: newerBackup }), /BACKUP_HISTORY_CONFLICT/);
  assert.equal(db.latestAttemptState(database, pin), null);
  assert.equal(db.canAutomaticallyAttempt(database, pin).allowed, false);
  assert(db.integrityCheck(database).ok);
}

async function testSchemaUpgrade() {
  const database = path.join(root, 'schema9.sqlite');
  const pin = '9900000000000006';
  candidate(database, pin);
  const attempt = db.beginClaimAttempt(database, { trackingNumber: pin });
  db.completeClaimAttempt(database, attempt, { status: 'failed' });
  db.withDatabase(database, connection => {
    connection.exec('ALTER TABLE claim_attempts DROP COLUMN submission_stage; PRAGMA user_version = 9;');
  });
  const upgraded = await db.initializeDatabase(database, { backupDirectory: path.join(root, 'migration-backups') });
  assert.equal(upgraded.originalVersion, 9);
  assert.equal(upgraded.schemaVersion, 10);
  assert(fs.existsSync(upgraded.backupPath));
  assert.equal(db.latestAttemptState(database, pin).status, 'unknown');
  assert.equal(queue.previewCandidates(database).count, 0);
}

(async () => {
  try {
    testOutcomes();
    await testSubmissionFaults();
    testReadiness();
    testCheckpoint();
    await testBackups();
    await testSchemaUpgrade();
    console.log('v0.4.8 regression tests passed: outcome interpretation, workflow fault boundaries, restart, readiness, checkpoint expiry, backup history, evidence and schema migration.');
  } finally {
    Date.now = realNow;
    if (oldFault === undefined) delete process.env.CPCR_FAULT_POINT; else process.env.CPCR_FAULT_POINT = oldFault;
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldNodeEnv;
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
