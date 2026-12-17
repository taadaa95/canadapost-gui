'use strict';
const claimDb = require('./claim-database');
const { sourceIdentity, identityMatches } = require('./on-time-cache');
const { normalizeDate } = require('./business-calendar');
const { TRACKING_PARSER_VERSION } = require('./tracking-json');
function preserveOriginalStandards(dbPath, rows) {
  if (!dbPath) return rows;
  return claimDb.withDatabase(dbPath, (db) =>
    rows.map((row) => {
      const saved = db
        .prepare(
          `SELECT s.*, cr.input_json FROM shipments s JOIN classification_records cr ON cr.id=(
      SELECT previous.id FROM classification_records previous JOIN runs completed ON completed.id=previous.run_id
      WHERE previous.shipment_id=s.id AND completed.status='complete' AND completed.promoted_at IS NOT NULL
      AND completed.run_type IN ('tracking','full') ORDER BY previous.id DESC LIMIT 1)
    JOIN runs r ON r.id=cr.run_id WHERE s.tracking_number=? AND r.status='complete' AND r.promoted_at IS NOT NULL`,
        )
        .get(sourceIdentity(row).trackingNumber);
      if (!saved) return row;
      let input;
      try {
        input = JSON.parse(saved.input_json);
      } catch (_) {
        return row;
      }
      const original = normalizeDate(input.originalExpectedDeliveryDate);
      if (
        !original ||
        (input.parserVersion !== TRACKING_PARSER_VERSION &&
          input.expectedDeliverySource === 'tracking_api.changedExpectedDate')
      )
        return row;
      const conflict = Boolean(
        input.conflictCodes?.some((code) =>
          [
            'CONFLICTING_ORIGINAL_STANDARDS',
            'CONFLICTING_EXPECTED_DATES',
          ].includes(code),
        ) ||
        row.__originalStandardConflict ||
        (row['Original Delivery Standard Date'] &&
          row['Original Delivery Standard Date'] !== original) ||
        // With the same explicit shipment date and PIN, reference/postal
        // corrections are mutable claim metadata, not a new delivery standard.
        !identityMatches(
          normalizeDate(row['Shipment Date'] || row['Ship Date']) === normalizeDate(input.shipmentDate) && normalizeDate(input.shipmentDate)
            ? { ...sourceIdentity(row), referenceNumber: '', destinationPostalCode: '' }
            : sourceIdentity(row), input, saved),
      );
      return {
        ...row,
        'Original Delivery Standard Date': original,
        __originalStandardConflict: conflict,
      };
    }),
  );
}
module.exports = { preserveOriginalStandards };
