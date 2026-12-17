'use strict';
const claimDb = require('./claim-database');
const { sha256Canonical } = require('./canonical-json');
const { normalizeClaimInput } = require('./claim-domain');
const { validateTrackingStagingItem } = require('./tracking-run-staging');
const {
  sourceIdentity,
  identityMatches,
  formFieldsMatch,
  successfulDeliveryEvidence,
} = require('./on-time-cache');
function reusableTerminal(dbPath, row) {
  if (!dbPath || row.__originalStandardConflict) return null;
  try {
    return claimDb.withDatabase(dbPath, (db) => {
      const saved = db
        .prepare(
          `SELECT tc.item_json, cr.input_hash AS saved_input_hash, s.* FROM tracking_cache tc JOIN shipments s ON s.id=tc.shipment_id
    JOIN classification_records cr ON cr.id=tc.classification_id AND cr.id=s.current_classification_id
    JOIN runs r ON r.id=cr.run_id WHERE s.tracking_number=? AND r.status='complete' AND r.promoted_at IS NOT NULL`,
        )
        .get(sourceIdentity(row).trackingNumber);
      if (!saved) return null;
      const item = JSON.parse(saved.item_json);
      validateTrackingStagingItem(item, 'terminal-cache');
      const input = item.classificationInput;
      if (
        sha256Canonical(normalizeClaimInput(input)) !== saved.saved_input_hash
      )
        return null;
      if (!identityMatches(sourceIdentity(row), input, saved) || !formFieldsMatch(row, input)) return null;
      if (
        row['Original Delivery Standard Date'] &&
        row['Original Delivery Standard Date'] !==
          input.originalExpectedDeliveryDate
      )
        return null;
      if (
        !input.originalExpectedDeliveryDate ||
        input.conflictCodes.length ||
        !successfulDeliveryEvidence(input)
      )
        return null;
      if (
        !['LATE_CANDIDATE', 'ON_TIME'].includes(
          item.classification.classification,
        )
      )
        return null;
      return {
        item,
        semantics: { passed: true, systemicReasons: [] },
        terminalCache: true,
      };
    });
  } catch (_) {
    return null;
  }
}
module.exports = { reusableTerminal };
