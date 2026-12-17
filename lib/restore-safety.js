'use strict';

const path = require('path');
const claimDb = require('./claim-database');

const protectedStates = new Set(['submitted', 'submitted_manual', 'already_submitted', 'rejected', 'unknown', 'in_progress']);
const legacyUnknown = row => row.status === 'unknown' && row.submission_stage === 'legacy_unknown' && row.error_code === 'LEGACY_SUBMISSION_STAGE_UNKNOWN';
const terminalStates = new Set(['submitted', 'submitted_manual', 'already_submitted', 'rejected']);
const conflict = () => { throw new Error('BACKUP_HISTORY_CONFLICT'); };

function same(a, b, keys) {
  return keys.every(key => a[key] === b[key]);
}

function insertRow(db, table, row) {
  const keys = Object.keys(row);
  db.prepare(`INSERT INTO ${table} (${keys.join(',')}) VALUES (${keys.map(() => '?').join(',')})`).run(...keys.map(key => row[key]));
}

function updateRow(db, table, row) {
  const keys = Object.keys(row).filter(key => key !== 'id');
  db.prepare(`UPDATE ${table} SET ${keys.map(key => `${key} = ?`).join(',')} WHERE id = ?`).run(...keys.map(key => row[key]), row.id);
}

function evidenceName(value) {
  return path.win32.basename(path.basename(String(value || '')));
}

/**
 * The local rollback snapshot and incoming backup are isolated SQLite files.
 * Merge only unambiguous same-profile lineage. Refuse restoration rather than
 * guessing about a divergent history, missing privacy receipt or conflicting ID.
 */
function preserveSubmissionHistory(currentPath, incomingPath, sameVerifiedProfile) {
  return claimDb.withDatabase(currentPath, local => claimDb.withDatabase(incomingPath, restored => {
    const attempts = local.prepare("SELECT * FROM claim_attempts WHERE dry_run = 0 ORDER BY id").all();
    const tombstones = local.prepare('SELECT * FROM claim_duplicate_tombstones').all();
    const privacyEvents = local.prepare("SELECT * FROM audit_events WHERE event_type = 'privacy_deletion_completed'").all();
    const incomingPrivacy = restored.prepare("SELECT * FROM audit_events WHERE event_type = 'privacy_deletion_completed'").all();
    const privacyKey = row => row.detail_json;
    // Never resurrect previously deleted personal records or guess what a
    // deletion event in a divergent backup covered.
    if (privacyEvents.some(row => !incomingPrivacy.some(other => privacyKey(row) === privacyKey(other))) ||
      (local.prepare('SELECT COUNT(*) AS n FROM shipments').get().n > 0 &&
      incomingPrivacy.some(row => !privacyEvents.some(other => privacyKey(row) === privacyKey(other))))) conflict();

    let preserved = 0;
    restored.exec('BEGIN IMMEDIATE');
    try {
      for (const tombstone of tombstones) {
        const incoming = restored.prepare('SELECT * FROM claim_duplicate_tombstones WHERE tracking_hash = ?').get(tombstone.tracking_hash);
        if (!incoming || !same(tombstone, incoming, ['terminal_outcome', 'first_attempt_at', 'terminal_at'])) conflict();
      }
      for (const attempt of attempts) {
        const shipment = local.prepare('SELECT * FROM shipments WHERE id = ?').get(attempt.shipment_id);
        const incoming = restored.prepare('SELECT * FROM claim_attempts WHERE id = ?').get(attempt.id);
        if (incoming && (!same(attempt, incoming, ['shipment_id', 'attempt_number', 'started_at', 'created_at', 'dry_run']) ||
          restored.prepare('SELECT tracking_number FROM shipments WHERE id = ?').get(incoming.shipment_id)?.tracking_number !== shipment.tracking_number)) conflict();
        if (incoming && terminalStates.has(incoming.status) && terminalStates.has(attempt.status) &&
          !same(attempt, incoming, ['status', 'confirmation_number'])) conflict();

        const evidenceMissing = incoming && attempt.status === incoming.status &&
          ((!incoming.screenshot_path && attempt.screenshot_path) || (!incoming.text_path && attempt.text_path));
        const localNeeded = !incoming || evidenceMissing || (
          protectedStates.has(attempt.status) && !terminalStates.has(incoming.status) &&
          (attempt.status !== incoming.status || attempt.submission_stage !== incoming.submission_stage)
        );
        if (!localNeeded) continue;
        if (!sameVerifiedProfile) conflict();
        // Same identifier with a disagreeing ticket or later conflicting attempt
        // is not evidence of shared lineage.
        if (incoming?.confirmation_number && attempt.confirmation_number &&
            incoming.confirmation_number !== attempt.confirmation_number) conflict();
        const existingShipment = restored.prepare('SELECT * FROM shipments WHERE id = ? OR tracking_number = ?').all(shipment.id, shipment.tracking_number);
        if (existingShipment.length > 1 || (existingShipment.length === 1 &&
            !same(shipment, existingShipment[0], ['id', 'tracking_number', 'created_at']))) conflict();
        if (!existingShipment.length) insertRow(restored, 'shipments', { ...shipment, current_classification_id: null });
        if (attempt.run_id !== null) {
          const run = local.prepare('SELECT * FROM runs WHERE id = ?').get(attempt.run_id);
          const restoredRun = restored.prepare('SELECT * FROM runs WHERE id = ?').get(attempt.run_id);
          if (!run || (restoredRun && !same(run, restoredRun, ['id', 'run_type', 'started_at']))) conflict();
          if (!restoredRun) insertRow(restored, 'runs', run);
        }
        const later = restored.prepare('SELECT id FROM claim_attempts WHERE shipment_id = ? AND dry_run = 0 AND id > ?').get(shipment.id, attempt.id);
        if (later && protectedStates.has(attempt.status)) {
          // Updating an existing migrated failed predecessor is safe only when
          // the same later attempt is present in both histories.
          const localLater = local.prepare('SELECT * FROM claim_attempts WHERE id = ? AND shipment_id = ?').get(later.id, shipment.id);
          const restoredLater = restored.prepare('SELECT * FROM claim_attempts WHERE id = ?').get(later.id);
          if (!incoming || !legacyUnknown(attempt) || !localLater || !same(localLater, restoredLater,
            ['shipment_id', 'attempt_number', 'started_at', 'created_at', 'status', 'confirmation_number'])) conflict();
        }
        if (incoming) {
          const merged = evidenceMissing && attempt.status === incoming.status ? {
            ...incoming,
            screenshot_path: incoming.screenshot_path || attempt.screenshot_path,
            text_path: incoming.text_path || attempt.text_path
          } : attempt;
          updateRow(restored, 'claim_attempts', merged);
        }
        else insertRow(restored, 'claim_attempts', attempt);
        const evidence = local.prepare('SELECT * FROM evidence WHERE claim_attempt_id = ?').all(attempt.id);
        for (const item of evidence) {
          const existing = restored.prepare('SELECT * FROM evidence WHERE id = ?').get(item.id);
          if (existing && (!same(item, existing, ['claim_attempt_id', 'evidence_type', 'sha256']) ||
              evidenceName(item.file_path) !== evidenceName(existing.file_path))) conflict();
          if (!existing) insertRow(restored, 'evidence', item);
        }
        preserved++;
      }
      // Preserve reconciliation audit rows tied to attempts. Do not rewrite or
      // relabel conflicting rows from another database history.
      for (const audit of local.prepare("SELECT * FROM audit_events WHERE event_type = 'submission_reconciled'").all()) {
        const existing = restored.prepare('SELECT * FROM audit_events WHERE id = ?').get(audit.id);
        if (existing && !same(audit, existing, Object.keys(audit))) conflict();
        if (!existing) {
          if (!sameVerifiedProfile || !restored.prepare('SELECT id FROM claim_attempts WHERE id = ?').get(audit.entity_id)) conflict();
          insertRow(restored, 'audit_events', audit);
        }
      }
      // Importing extra attempts must not make a protected earlier attempt
      // retryable via an inconsistent later row.
      const inconsistent = restored.prepare(`SELECT a.id, a.shipment_id FROM claim_attempts a
        WHERE a.dry_run = 0 AND a.status IN ('submitted','submitted_manual','already_submitted','rejected','unknown','in_progress')
        AND NOT (a.status='unknown' AND a.submission_stage='legacy_unknown' AND a.error_code='LEGACY_SUBMISSION_STAGE_UNKNOWN'
          AND NOT EXISTS (SELECT 1 FROM claim_attempts b WHERE b.shipment_id=a.shipment_id AND b.dry_run=0 AND b.id>a.id AND b.submission_stage<>'legacy_unknown'))
        AND EXISTS (SELECT 1 FROM claim_attempts b WHERE b.shipment_id=a.shipment_id AND b.dry_run=0 AND b.id>a.id)`).get();
      if (inconsistent) conflict();
      if (preserved) restored.prepare("INSERT INTO audit_events (event_type, entity_type, detail_json, created_at) VALUES ('backup_restore_preserved_attempts','backup',?,?)")
        .run(JSON.stringify({ preserved }), new Date().toISOString());
      if (restored.prepare('PRAGMA foreign_key_check').all().length) conflict();
      restored.exec('COMMIT');
    } catch (error) {
      restored.exec('ROLLBACK');
      throw error;
    }
    return preserved;
  }));
}

module.exports = { preserveSubmissionHistory };
