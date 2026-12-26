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
const { classifyClaimOutcome, hasPendingOutcome, extractConfirmationNumber, summarizeClaimResults } = require('../lib/step3/outcome');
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
    ['Processing your request…\n\nClaim history\n\nYour request was submitted.\nConfirmation number: CP-1234567', undefined],
    ['Processing your request…\n\nClaim history (1)\n\nYour request was submitted.\nConfirmation number: CP-1234567', undefined],
    ['Processing your request…\n\nHistorique\n\nVotre demande a été soumise.\nNuméro de confirmation : CP-1234567', undefined],
    ['Thank you. Service ticket number: CP-1234567.\n\nWe couldn’t submit your claim.', 'unknown'],
    ['Your ticket number CP-1234567 is invalid.', 'unknown'],
    ['Ticket number: CP-1234567 was not created.', 'unknown'],
    ['Saisissez votre numéro de confirmation : CP-1234567', 'unknown'],
    ['La demande n’a pas été soumise. Numéro de confirmation : CP-1234567', 'unknown'],
    ['Have you already received a refund request for this package?', 'unknown'],
    ['A refund request for this package has already been submitted?', 'unknown'],
    ['Votre demande a été soumise. Numéro de confirmation : CP-1234567 est invalide.', 'unknown'],
    ['Your ticket number will be emailed to you.', 'unknown'],
    ['Your confirmation number should arrive shortly.', 'unknown'],
    ['Ticket number pending', 'unknown'],
    ['Submit a refund request for this package.', undefined],
    ['Enter your ticket number: CP-1234567', 'unknown'],
    ['Previous ticket number: CP-1234567', 'unknown'],
    ['If an inquiry of this type already exists for this tracking number, contact support.', 'unknown'],
    ['Confirmation number: 000000', 'unknown'],
    ['Confirmation number: CP-1234567. Confirmation number: CP-7654321', 'unknown'],
    ['Thank you. Service ticket number: CP-1234567. Something went wrong.', 'unknown'],
    ['Thank you. Service ticket number: CP-1234567. An inquiry of this type already exists for this tracking number.', 'unknown'],
    ['Thank you. Service ticket number: CP-1234567. Your submission was unsuccessful.', 'unknown'],
    ['Votre demande a été soumise. Numéro de confirmation : CP-1234567. Échec de la soumission.', 'unknown'],
    ['Your last request was submitted on December 1. Confirmation number: CP-1234567. Your new claim failed.', 'unknown'],
    ['Your request has been submitted. Confirmation number: CP-1234567. We failed to process your claim.', 'unknown'],
    ['Votre demande a été soumise. Numéro de confirmation : CP-1234567. La transmission a échoué.', 'unknown'],
    ['Your last request was submitted. Confirmation number: CP-1234567.', 'unknown'],
    ['Your request was submitted.\n\nHelp\n\nConfirmation number: CP-1234567', 'unknown'],
    ['Thank you. Service ticket number: CP-1234567', 'submitted'],
    ['Confirmation # ABCD-9988', 'unknown'],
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
  // Structured capture: count decorations and subordinate headings must not
  // erase a historical section; an unrecognized secondary result may not
  // establish success when the main action is still processing.
  const processing = { text: 'Processing your request…', labels: [], primary: true, scopeId: 1, sectionId: 1, regionId: 10,
    blocks: [{ id: 11, text: 'Processing your request…' }] };
  const historical = { text: 'Your request was submitted. Confirmation number: CP-1234567', labels: ['Claim history (1)', 'December'], primary: false, scopeId: 2, sectionId: 2, regionId: 20,
    blocks: [{ id: 21, text: 'Your request was submitted. Confirmation number: CP-1234567' }] };
  const current = { text: 'Your ticket was created. Ticket number: CP-777777', labels: [], primary: true, scopeId: 3, sectionId: 3, regionId: 30,
    blocks: [{ id: 31, text: 'Your ticket was created. Ticket number: CP-777777' }] };
  // Model the original history-current fixture: the Processing heading
  // and pending block belong to the same main section as its direct status child.
  const actionHeading = { ...processing, text: 'Processing', blocks: [{ id: 12, text: 'Processing', heading: true }] };
  const live = { ...current, live: true, standaloneLive: true, sectionParentId: processing.sectionId };
  const evidence = (...regions) => ({ regions });
  assert.equal(classifyClaimOutcome(evidence(processing, historical)), null);
  assert.equal(classifyClaimOutcome(evidence(processing, { ...historical, labels: ['Other requests'] })), null);
  assert.equal(classifyClaimOutcome(evidence(actionHeading, processing, { ...historical, labels: ['Historique 1', 'Décembre'] }, live)).confirmationNumber, 'CP-777777');
  assert.equal(classifyClaimOutcome(evidence({ ...historical, labels: ['Other requests'] }, current)).status, 'unknown');
  assert.equal(classifyClaimOutcome(evidence({ ...current, primary: false })).confirmationNumber, 'CP-777777');
  assert.equal(classifyClaimOutcome(evidence({ ...processing, primary: false }, { ...historical, labels: ['Other requests'] })), null);
  // The previous standalone-live assertion is now tested with a real
  // same-node pending transition; role alone must not resolve the conflict.
  const secondary = { ...historical, labels: ['Other requests'] };
  const tracked = (...regions) => ({ generation: 1, regions });
  const processingLive = { ...processing, live: true };
  const linked = { ...processingLive, text: current.text, blocks: [{ id: 11, text: current.text }] };
  assert.equal(classifyClaimOutcome(evidence(secondary, live)).status, 'unknown');
  assert.equal(classifyClaimOutcome(tracked(linked, secondary), tracked(processingLive, secondary))?.confirmationNumber, 'CP-777777');
  for (const text of ['An inquiry or refund request already exists for this tracking number.', 'This package is not eligible for a late-delivery refund.']) {
    const card = { ...secondary, text, blocks: [{ id: 21, text }] };
    assert.equal(classifyClaimOutcome(evidence(processing, card)), null);
    assert.equal(classifyClaimOutcome(evidence(card, live))?.status, 'unknown');
    assert.equal(classifyClaimOutcome(tracked(linked, card), tracked(processingLive, card))?.confirmationNumber, 'CP-777777');
  }
  for (const label of ['Demandes précédentes', 'Réclamations précédentes', 'Claim history1']) {
    const historicalLive = { ...historical, labels: [label], primary: true, live: true };
    assert.equal(classifyClaimOutcome(evidence(processing, historicalLive)), null, label);
    assert.equal(classifyClaimOutcome(evidence(actionHeading, processing, historicalLive, live))?.confirmationNumber, 'CP-777777', label);
  }
  assert.equal(classifyClaimOutcome(evidence({ ...secondary, primary: true, live: true }, live))?.status, 'unknown');
  assert.equal(classifyClaimOutcome(evidence(processingLive, { ...secondary, primary: true, live: true })), null);
  const errorText = 'We couldn’t submit your claim.';
  const error = { ...secondary, text: errorText, labels: [], blocks: [{ id: 21, text: errorText }] };
  assert.equal(classifyClaimOutcome(evidence(actionHeading, processing, live, error))?.status, 'unknown');
  assert.equal(classifyClaimOutcome(evidence(actionHeading, processing, live, { ...error, primary: true, live: true }))?.status, 'unknown');
  assert.equal(classifyClaimOutcome(tracked(linked, error), tracked(processingLive, error))?.status, 'unknown');
  const changedText = secondary.text.replace('CP-1234567', 'CP-888888');
  const changedCard = { ...secondary, text: changedText, blocks: [{ id: 21, text: changedText }] };
  assert.equal(classifyClaimOutcome(tracked(linked, changedCard), tracked(processingLive, secondary))?.status, 'unknown');
  assert.equal(classifyClaimOutcome({ ...tracked(linked, secondary), generation: 2 }, tracked(processingLive, secondary))?.status, 'unknown');
  assert.equal(classifyClaimOutcome(tracked({ ...linked, blocks: [{ id: 99, text: current.text }] }, secondary), tracked(processingLive, secondary))?.status, 'unknown');
  assert.equal(classifyClaimOutcome(tracked({ ...linked, sectionId: 99 }, secondary), tracked(processingLive, secondary))?.status, 'unknown');
  assert.equal(classifyClaimOutcome(tracked({ ...secondary, primary: true, live: true }), tracked(processingLive, { ...secondary, primary: true, live: true })), null);
  // A role on either peer must not discard the competing section's
  // confirmation, rejection, or duplicate assertion.
  const peerCurrent = { ...current, primary: false, live: false, regionId: 30, sectionId: 3, blocks: [{ id: 31, text: current.text }] };
  const peerOld = { ...secondary, primary: true, live: true, scopeId: 4, regionId: 40, sectionId: 2, blocks: [{ id: 41, text: secondary.text }] };
  const peerTexts = [current.text, 'This package is not eligible for a late-delivery refund.', 'An inquiry or refund request already exists for this tracking number.'];
  for (const text of peerTexts) {
    for (const currentRole of [false, true]) {
      for (const otherRole of [false, true]) {
        const a = { ...peerCurrent, primary: currentRole, live: currentRole, text, blocks: [{ id: 31, text }] };
        const b = { ...peerOld, primary: otherRole, live: otherRole };
        for (const order of [[a, b], [b, a]]) assert.equal(classifyClaimOutcome(evidence(...order))?.status, 'unknown');
      }
    }
  }
  assert.equal(classifyClaimOutcome(evidence(actionHeading, processing, live))?.confirmationNumber, 'CP-777777');
  assert.equal(classifyClaimOutcome(evidence(processing, live)), null, 'unheaded status alone is not current');
  assert.equal(classifyClaimOutcome(evidence(actionHeading, processing, { ...live, sectionParentId: 99 }, historical)), null, 'nested card not directly owned by action');
  assert.equal(classifyClaimOutcome(evidence(processing, peerOld)), null);
  assert.equal(classifyClaimOutcome(evidence(processing, { ...peerOld, standaloneLive: true })), null);
  assert.equal(classifyClaimOutcome(tracked(linked, { ...secondary, blocks: [{ id: 98, text: secondary.text }] }), tracked(processingLive, secondary))?.status, 'unknown');
  assert.equal(extractConfirmationNumber('Ticket number pending'), '');
  assert.equal(extractConfirmationNumber('Reference Number 1 4437985733418118'), '');
}

// Metamorphic check: change only excluded evidence, including its order,
// language, terminal status and appearance between polls. The actionable
// region identities and outcome assertions are held constant.
function testAncillaryInvariance() {
  const failures = [];
  for (const fr of [false, true]) {
    const pendingText = fr ? 'Traitement de votre demande…' : 'Processing your request…';
    const statements = [
      fr ? 'Votre demande a été soumise. Numéro de confirmation : CP-777777' : 'Your ticket was created. Ticket number: CP-777777',
      fr ? 'Cet envoi n’est pas admissible à un remboursement.' : 'This package is not eligible for a late-delivery refund.',
      fr ? 'Une demande de remboursement existe déjà pour ce colis.' : 'An inquiry or refund request already exists for this tracking number.'
    ];
    const region = (text, properties = {}) => ({ text, labels: [], blocks: [{ id: 11, text }], scopeId: 1,
      regionId: 10, sectionId: 1, sectionParentId: 0, primary: true, ...properties });
    const processing = region(pendingText);
    const side = (text, labels, ancillary, id) => region(text, { labels, ancillary, scopeId: id,
      regionId: id, sectionId: id, primary: false, blocks: [{ id: id + 1, text }] });
    const excluded = [
      [], [side('', [], true, 100)],
      [side(statements[0].replace('CP-777777', 'CP-888888'), [], true, 102)],
      [side(statements[1], [fr ? 'Historique' : 'Claim history'], false, 104)],
      [side(statements[2], [], true, 106)],
      [side(statements[2], [fr ? 'Historique' : 'Claim history'], false, 108),
        side(statements[0].replace('CP-777777', 'CP-888888'), [], true, 110)]
    ];
    const snapshot = (action, other, before = false) => ({ generation: 1, regions: before ? [...other, ...action] : [...action, ...other] });
    const actionHeadingText = fr ? 'Traitement' : 'Processing';
    const heading = region(actionHeadingText, { blocks: [{ id: 12, text: actionHeadingText, heading: true }] });
    const current = region(statements[0], { scopeId: 3, sectionId: 3, sectionParentId: 1, sectionGrandparentId: 0,
      regionId: 30, blocks: [{ id: 31, text: statements[0] }], live: true, standaloneLive: true });
    const resultHeadingText = fr ? 'Résultat de la soumission' : 'Submission result';
    const neighborHeading = region(resultHeadingText, { scopeId: 2, sectionId: 2, regionId: 20,
      primary: false, blocks: [{ id: 21, text: resultHeadingText, heading: true }] });
    // Positive contextual evidence is invariant too, with or without
    // ancillary evidence. A named neighboring result is distinct from the
    // identically placed but unrelated "Other requests" section.
    const neighbor = { ...current, sectionParentId: 2 };
    const layouts = [
      { action: [heading, processing, current], expected: 'submitted' },
      { action: [processing, neighborHeading, neighbor], expected: 'submitted' },
      { action: [heading, processing, { ...neighborHeading, text: fr ? 'Autres demandes' : 'Other requests',
        blocks: [{ id: 21, text: fr ? 'Autres demandes' : 'Other requests', heading: true }] }, neighbor], expected: undefined },
      { action: [processing, current], expected: undefined },
      { action: [heading, processing, { ...current, blocks: [{ id: 32, text: 'Unrelated card', heading: true }, ...current.blocks] }], expected: undefined }
    ];
    for (const { action, expected } of layouts) {
      const control = classifyClaimOutcome(snapshot(action, []));
      assert.equal(control?.status, expected);
      for (const ancillary of [...excluded, [{ ...current, ancillary: true, text: 'Claim history',
        blocks: [{ id: 34, text: 'Claim history', heading: true }] }]]) {
        assert.deepStrictEqual(classifyClaimOutcome(snapshot(action, ancillary)), control);
        assert.deepStrictEqual(classifyClaimOutcome(snapshot(action, ancillary.slice().reverse(), true)), control);
      }
    }
    for (const [index, text] of statements.entries()) {
      const old = region(text.replace('CP-777777', 'CP-1234567'), {
        labels: [fr ? 'Autres demandes' : 'Other requests'], scopeId: 3, sectionId: 3, sectionParentId: 2,
        regionId: 30, blocks: [{ id: 31, text: text.replace('CP-777777', 'CP-1234567') }],
        live: true, standaloneLive: true
      });
      const actionable = [processing, old];
      const prior = snapshot(actionable, []);
      for (const [variant, other] of excluded.entries()) {
        for (const before of [false, true]) {
          const label = `${fr ? 'fr' : 'en'} candidate ${index} variant ${variant} before=${before}`;
          try {
            assert.strictEqual(classifyClaimOutcome(snapshot(actionable, other, before), prior), null, label);
            assert.strictEqual(classifyClaimOutcome(prior, snapshot(actionable, other, before)), null, label + ' removed');
            const linked = region(text);
            const expected = ['submitted', 'rejected', 'already_submitted'][index];
            // Use the other two kinds of terminal assertions as the static
            // competing card, so success/rejection/duplicate all disambiguate.
            const otherText = statements[(index + 1) % statements.length].replace('CP-777777', 'CP-1234567');
            const competing = { ...old, text: otherText, blocks: [{ id: 31, text: otherText }] };
            const baseline = snapshot([processing, competing], []);
            const updated = [linked, competing];
            const control = classifyClaimOutcome(snapshot(updated, []), baseline);
            assert.equal(control?.status, expected, label);
            assert.deepStrictEqual(classifyClaimOutcome(snapshot(updated, other, before), baseline), control, label);
            assert.deepStrictEqual(classifyClaimOutcome(snapshot(updated, []), snapshot([processing, competing], other, before)), control, label + ' removed');
            assert.deepStrictEqual(classifyClaimOutcome(snapshot(updated, other, before), snapshot([processing, competing], excluded.at(-1).slice().reverse())), control, label + ' reordered');
          } catch (error) { failures.push(error.message); }
        }
      }
    }
  }
  assert.deepStrictEqual(failures, [], failures.join('\n'));
}

// Compact structured regressions complement real Chromium capture: names
// have owners, busy state is independent of message, and adjacent fragments
// can only be joined with identical live-region provenance.
function testActionContexts() {
  for (const fr of [false, true]) {
    const headingText = fr ? 'Traitement' : 'Processing';
    const processingText = fr ? 'Traitement de votre demande…' : 'Processing your request…';
    const assertion = fr ? 'Votre demande a été soumise.' : 'Your request was submitted.';
    const number = fr ? 'Numéro de confirmation :' : 'Confirmation number:';
    const success = assertion + ' ' + number + ' CP-777777';
    const rejection = fr ? 'Cet envoi n’est pas admissible à un remboursement.' : 'This package is not eligible for a late-delivery refund.';
    const region = (text, properties = {}) => ({ text, labels: [], nameSources: [], primary: true, scopeId: 1,
      sectionId: 1, sectionParentId: 0, regionId: 1, blocks: [{ id: 10, text }], ...properties });
    const heading = region(headingText, { blocks: [{ id: 11, text: headingText, heading: true }] });
    const processing = region(processingText);
    const card = region(success.replace('CP-777777', 'CP-1234567'), {
      scopeId: 2, regionId: 2, sectionId: 2, sectionParentId: 1, sectionGrandparentId: 0,
      standaloneLive: true, live: true, blocks: [{ id: 20, text: success.replace('CP-777777', 'CP-1234567') }]
    });
    const snapshot = (...regions) => ({ generation: 1, regions });
    for (const source of ['aria-label', 'aria-labelledby']) {
      for (const ownerId of [2, 99]) {
        // The same visible name text can have different ownership. Even
        // an unfamiliar name or unresolved IDREF does not inherit authority.
        const name = { source, ownerId, value: fr ? 'Autres demandes' : 'Other requests' };
        const named = { ...card, labels: [name.value], nameSources: [name] };
        const before = snapshot(heading, processing, named);
        assert.equal(classifyClaimOutcome(before, before), null);
        assert.equal(classifyClaimOutcome(snapshot(heading, region(success), named), before)?.confirmationNumber, 'CP-777777');
        assert.equal(classifyClaimOutcome(snapshot(heading, region(rejection), named), before)?.status, 'rejected');
        assert.equal(classifyClaimOutcome(snapshot(heading, named), before), null);
        const sharedName = { ...name, ownerId: 1 };
        const inherited = value => ({ ...value, nameSources: [sharedName] });
        assert.equal(classifyClaimOutcome(snapshot(inherited(heading), inherited(processing), inherited(card)))?.confirmationNumber, 'CP-1234567');
      }
    }
    for (const text of [processingText, fr ? 'Veuillez patienter…' : 'Please wait…', '', '4']) {
      const status = { live: true, scopeId: 10, regionId: 10 };
      const busy = region('', { ...status, blocks: [{ id: 10, text: '', busy: true }] });
      const visible = region(text, status);
      const before = snapshot(busy, visible, card);
      assert.equal(hasPendingOutcome(before), true);
      assert.equal(classifyClaimOutcome(before, before), null);
      assert.equal(classifyClaimOutcome(snapshot(busy, region(success, status), card), before), null, 'terminal text while still busy is not sufficient');
      for (const [result, expected] of [[success, 'submitted'], [rejection, 'rejected']]) {
        const update = region(result, status);
        const outcome = classifyClaimOutcome(snapshot(update, card), before);
        assert.equal(outcome?.status, expected);
        assert.equal(outcome?.confirmationNumber || '', expected === 'submitted' ? 'CP-777777' : '');
      }
      assert.equal(classifyClaimOutcome(snapshot(region('4', status), card), before), null, 'busy cleared without outcome');
      const terminalBefore = snapshot(busy, region(success, status), card);
      assert.equal(classifyClaimOutcome(snapshot(region(success, status), card), terminalBefore)?.status, 'unknown', 'busy cleared without changing a conflicting terminal assertion');
    }
    const current = { ...card, text: success, blocks: [{ id: 20, text: success }] };
    const first = { ...current, text: assertion, blocks: [{ id: 21, text: assertion, parentId: 2, tag: 'P' }] };
    const second = { ...current, text: number + ' CP-777777', blocks: [{ id: 22, text: number + ' CP-777777', parentId: 2, tag: 'P' }] };
    const excluded = { ...card, ancillary: true, blocks: [{ id: 30, text: '', busy: true }, ...card.blocks] };
    for (const order of [[excluded, first, second], [first, excluded, second], [first, second, excluded]]) {
      assert.equal(classifyClaimOutcome(snapshot(heading, processing, ...order))?.confirmationNumber, 'CP-777777');
    }
    for (const unrelated of [
      { ...second, regionId: 3, scopeId: 3, sectionId: 3 },
      { ...second, sectionId: 3 },
      { ...second, blocks: [{ ...second.blocks[0], parentId: 9 }] },
      { ...second, nameSources: [{ ownerId: 2, source: 'aria-label', value: 'Other' }] }
    ]) {
      assert.equal(classifyClaimOutcome(snapshot(heading, processing, first, excluded, unrelated)), null);
    }
    const intervening = region('More items', { sectionId: 3, scopeId: 3, regionId: 3 });
    assert.equal(classifyClaimOutcome(snapshot(heading, processing, first, intervening, second)), null);
  }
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
  assert.throws(() => queue.createRunSnapshot(database, [{ recordId: preview.invalidItems[0].recordId, evidenceHash: preview.invalidItems[0].evidenceHash, submissionDataHash: preview.invalidItems[0].submissionDataHash }], destination, { now: '2026-06-05' }), error => error.code === 'STEP3_REFERENCE_INVALID');
  const selected = preview.items[0];
  assert.throws(() => queue.createRunSnapshot(database, [{ recordId: selected.recordId, evidenceHash: selected.evidenceHash }], destination), error => error.code === 'STEP3_FORM_CHANGED');
  for (const [field, value] of [['reference_number', 'UNREVIEWED'], ['destination_postal_code', 'H1A1A1']]) {
    db.withDatabase(database, c => c.prepare(`UPDATE shipments SET ${field}=? WHERE tracking_number=?`).run(value, selected.trackingNumber));
    assert.throws(() => queue.createRunSnapshot(database, [selected], destination), error => error.code === 'STEP3_FORM_CHANGED');
    db.withDatabase(database, c => c.prepare(`UPDATE shipments SET ${field}=? WHERE tracking_number=?`).run(field === 'reference_number' ? selected.referenceNumber : selected.postalCode, selected.trackingNumber));
  }
  const snapshot = queue.createRunSnapshot(database, preview.items.map(({ recordId, evidenceHash, submissionDataHash }) => ({ recordId, evidenceHash, submissionDataHash })), destination, { now: '2026-06-05' });
  const row = readClaimsCsv(snapshot.csvPath).rows[0];
  assert.equal(submissionReadiness(row).ready, true);
  assert.equal(JSON.parse(fs.readFileSync(snapshot.snapshotPath)).items[0].submissionDataHash, submissionReadiness(row).formHash);
  assert.notEqual(submissionReadiness({ ...row, 'Reference #': 'ALTERED' }).formHash, submissionReadiness(row).formHash);
  db.withDatabase(database, c => c.prepare('UPDATE shipments SET reference_number=? WHERE tracking_number=?').run('AFTER-SNAPSHOT', selected.trackingNumber));
  assert.throws(() => db.verifyReviewedFormData(database, selected.trackingNumber, selected.submissionDataHash), error => error.code === 'STEP3_FORM_CHANGED');
  assert.throws(() => db.beginClaimAttempt(database, { trackingNumber: selected.trackingNumber, submissionDataHash: selected.submissionDataHash }), error => error.code === 'STEP3_FORM_CHANGED');
  assert.equal(db.listClaimHistory(database).length, 0);
  const worker = require('../scripts/submit-claims');
  const reviewed = worker.revalidateReviewedClaim(database, row, JSON.parse(fs.readFileSync(snapshot.snapshotPath)));
  assert.deepEqual(reviewed, { allowed: false, reason: 'STEP3_FORM_CHANGED' });
  const results = [], events = [];
  worker.recordBlockedClaim(results, row, reviewed.reason, '', (type, event) => events.push({ type, ...event }));
  assert.equal(results[0].status, 'blocked');
  assert.equal(results[0].errorCode, 'STEP3_FORM_CHANGED');
  assert.equal(events[0].type, 'claim_revalidation_blocked');
  assert.equal(db.listClaimHistory(database).length, 0);
  assert.throws(() => worker.revalidateReviewedClaim(root, row, JSON.parse(fs.readFileSync(snapshot.snapshotPath))), error => error.code !== 'STEP3_FORM_CHANGED');
  db.withDatabase(database, c => c.prepare('UPDATE shipments SET reference_number=? WHERE tracking_number=?').run(selected.referenceNumber, selected.trackingNumber));
  const attempt = db.beginClaimAttempt(database, { trackingNumber: selected.trackingNumber, submissionDataHash: selected.submissionDataHash });
  db.withDatabase(database, c => c.prepare('UPDATE shipments SET destination_postal_code=? WHERE tracking_number=?').run('H1A1A1', selected.trackingNumber));
  assert.throws(() => db.markFinalActionPending(database, attempt, selected.submissionDataHash), error => error.code === 'STEP3_FORM_CHANGED');
  db.completeClaimAttempt(database, attempt, { status: 'failed' });
  assert.equal(submissionReadiness({ 'Tracking PIN': 'SYN-123', 'Reference #': '  ', 'Destination Postal Code': 'K1A0B1' }).ready, false);
}

function testEarlyBlockedRun(kind) {
  const dir = path.join(root, 'early-' + kind);
  fs.mkdirSync(dir);
  const database = path.join(dir, 'app.sqlite');
  const pin = '9900000000000031';
  candidate(database, pin);
  const selected = queue.previewCandidates(database).items[0];
  const snapshot = queue.createRunSnapshot(database, [selected], { csvPath: path.join(dir, 'worker.csv'), snapshotPath: path.join(dir, 'snapshot.json') });
  const before = readClaimsCsv(snapshot.csvPath).rows[0];
  const summaryPath = path.join(dir, 'claim-run-summary.json');
  fs.writeFileSync(summaryPath, JSON.stringify([{ trackingNumber: 'PREVIOUS-RUN', status: 'submitted' }]));
  if (kind === 'form') {
    const csv = fs.readFileSync(snapshot.csvPath, 'utf8');
    fs.writeFileSync(snapshot.csvPath, csv.replace(/(^|,)"?SYN-REF"?,/m, '$1,'));
    const after = readClaimsCsv(snapshot.csvPath).rows[0];
    assert.equal(after['Reference #'], '');
    assert.equal(after['Classification Input JSON'], before['Classification Input JSON']);
  } else {
    const attempt = db.beginClaimAttempt(database, { trackingNumber: pin });
    db.markFinalActionPending(database, attempt);
  }
  const result = spawnSync(process.execPath, [path.resolve(__dirname, '../scripts/submit-claims.js')], {
    env: { ...process.env, NODE_ENV: 'test', MOCK_PORTAL_ORIGIN: 'http://127.0.0.1:1',
      BROWSER_MODE: 'builtin', DRY_RUN: 'false', DATA_DIR: dir, DATABASE_PATH: database,
      CLAIMS_CSV: snapshot.csvPath, QUEUE_SNAPSHOT_PATH: snapshot.snapshotPath, QUEUE_SNAPSHOT_ID: String(snapshot.snapshotId),
      CANADAPOST_SECRETS_STDIN: '1', CLAIM_STREET_NUMBER: '1', CLAIM_STREET_NAME: 'Example Street',
      ELECTRON_CDP_URL: '', ELECTRON_TARGET_ID: '', MAX_CLAIMS: '' },
    input: JSON.stringify({ username: 'synthetic', password: 'synthetic' }), encoding: 'utf8', timeout: 15000
  });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const events = result.stdout.trim().split(/\r?\n/).map(line => JSON.parse(line));
  const complete = events.find(event => event.type === 'submit_complete');
  assert.equal(complete.total, 1, kind + ': ' + JSON.stringify(complete));
  assert.equal(complete.blocked, 1);
  assert.equal(complete.unknown, 0);
  assert.equal(complete.failed, 0);
  const blocked = events.filter(event => event.type === 'claim_revalidation_blocked');
  assert.equal(blocked.length, 1);
  assert.equal(blocked[0].trackingNumber, pin);
  assert.equal(blocked[0].errorCode, kind === 'form' ? 'STEP3_REFERENCE_INVALID' : 'STEP3_UNRESOLVED_ATTEMPT');
  assert.equal(blocked[0].blockInstruction, kind === 'form' ? 'refresh' : 'reconcile');
  const summary = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
  assert.equal(summary.length, 1);
  assert.equal(summary[0].trackingNumber, pin);
  assert.equal(summary[0].status, 'blocked');
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir).find(name => /^claim-run-summary-.*\.json$/.test(name))), 'utf8')), summary);
  assert.equal(db.listClaimHistory(database).filter(item => item.attemptNumber > 0).length, kind === 'form' ? 0 : 1);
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
  fs.writeFileSync(file, '{');
  for (let i = 0; i < 2; i++) assert.throws(() => new TrackingCheckpoint(file, binding), SyntaxError);
  assert.equal(hasUsableCheckpoint(file), false);
  fs.writeFileSync(file, JSON.stringify({ ...body, checksum: 'invalid' }));
  assert.throws(() => new TrackingCheckpoint(file, binding), /integrity/);
  assert.equal(hasUsableCheckpoint(file), false);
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

async function testMigratedHistoryRestore() {
  const database = path.join(root, 'migration-history.sqlite');
  const dataDir = path.join(root, 'migration-evidence'); fs.mkdirSync(dataDir);
  profile.bindIdentity(database, identity, true);
  const pin = '9900000000000019';
  candidate(database, pin);
  for (let i = 0; i < 2; i++) db.completeClaimAttempt(database, db.beginClaimAttempt(database, { trackingNumber: pin }), { status: 'failed' });
  const attempt = db.beginClaimAttempt(database, { trackingNumber: pin });
  db.markFinalActionPending(database, attempt);
  const evidence = path.join(dataDir, 'claim-submitted-row-1-test.txt'); fs.writeFileSync(evidence, 'synthetic ticket');
  db.completeClaimAttempt(database, attempt, { status: 'submitted', confirmationNumber: 'QA-12345', textPath: evidence });
  const verifiedPin = '9900000000000020', unresolvedPin = '9900000000000021';
  db.upsertShipment(database, { trackingNumber: verifiedPin });
  const verifiedAttempt = db.beginClaimAttempt(database, { trackingNumber: verifiedPin });
  db.markFinalActionPending(database, verifiedAttempt);
  db.completeClaimAttempt(database, verifiedAttempt, { status: 'unknown' });
  db.reconcileAttempt(database, verifiedAttempt, 'submitted', 'Verified synthetic submitted claim.', 'QA-98765', { verified: true });
  db.upsertShipment(database, { trackingNumber: unresolvedPin });
  const unresolved = db.beginClaimAttempt(database, { trackingNumber: unresolvedPin });
  db.markFinalActionPending(database, unresolved);
  db.completeClaimAttempt(database, unresolved, { status: 'unknown' });
  const opts = { dbPath: database, dataDir, config: identity, appVersion: '0.4.8', password: passphrase, tempDirectory: root };
  const modern = path.join(root, 'pre-migration.cpcrbackup');
  await encrypted.createEncryptedBackup({ ...opts, destination: modern });
  db.withDatabase(database, c => c.exec('ALTER TABLE claim_attempts DROP COLUMN submission_stage; PRAGMA user_version=9;'));
  // Snapshot the actual v9 schema before any application open can migrate it.
  const original = path.join(root, 'schema9-original.sqlite');
  const raw = new (require('node:sqlite').DatabaseSync)(database);
  raw.prepare('VACUUM INTO ?').run(original); raw.close();
  const { unzipSync, zipSync, strFromU8, strToU8 } = require('fflate');
  const zip = unzipSync(encrypted.decodeEncryptedBuffer(fs.readFileSync(modern), passphrase).plaintext);
  zip['database/app.sqlite'] = new Uint8Array(fs.readFileSync(original));
  const manifest = JSON.parse(strFromU8(zip['manifest.json'])); manifest.databaseSchemaVersion = 9; manifest.appVersion = '0.4.7';
  zip['manifest.json'] = strToU8(JSON.stringify(manifest));
  const v9 = path.join(root, 'schema9-original.cpcrbackup');
  fs.writeFileSync(v9, encrypted.encodeEncryptedBuffer(zipSync(zip), passphrase));
  await db.initializeDatabase(database);
  const upgraded = path.join(root, 'schema10-upgraded.cpcrbackup');
  await encrypted.createEncryptedBackup({ ...opts, destination: upgraded });
  for (const source of [v9, upgraded]) {
    for (const type of ['identical', 'empty', 'absent']) {
      const target = type === 'identical' ? database : path.join(root, `restore-${path.basename(source)}-${type}.sqlite`);
      const data = type === 'identical' ? dataDir : target + '-data'; fs.mkdirSync(data, { recursive: true });
      if (type === 'empty') await db.initializeDatabase(target);
      for (let i = 0; i < 2; i++) {
        assert(encrypted.restoreEncryptedBackup({ ...opts, dbPath: target, dataDir: data, source }).ok);
        const rows = db.withDatabase(target, c => c.prepare("SELECT a.status,a.confirmation_number,a.submission_stage FROM claim_attempts a JOIN shipments s ON s.id=a.shipment_id WHERE s.tracking_number=? ORDER BY a.id").all(pin));
        assert.deepEqual(rows.map(row => row.status), ['unknown', 'unknown', 'submitted']);
        assert.equal(rows[2].confirmation_number, 'QA-12345');
        assert.equal(db.canAutomaticallyAttempt(target, pin).allowed, false);
        assert.equal(db.latestAttemptState(target, verifiedPin).confirmation_number, 'QA-98765');
        assert.equal(db.latestAttemptState(target, verifiedPin).status, 'submitted_manual');
        assert.equal(db.latestAttemptState(target, unresolvedPin).status, 'unknown');
        assert.equal(db.canAutomaticallyAttempt(target, unresolvedPin).allowed, false);
        assert.equal(db.withDatabase(target, c => c.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='submission_reconciled'").get().n), 1);
        assert(db.integrityCheck(target).ok);
        assert(fs.existsSync(path.join(data, path.basename(evidence))));
      }
    }
  }
}

async function testMixedHistoryRestore() {
  const database = path.join(root, 'mixed-history.sqlite');
  const dataDir = path.join(root, 'mixed-evidence'); fs.mkdirSync(dataDir);
  profile.bindIdentity(database, identity, true);
  const pin = '9900000000000022';
  candidate(database, pin);
  for (let i = 0; i < 2; i++) db.completeClaimAttempt(database, db.beginClaimAttempt(database, { trackingNumber: pin }), { status: 'failed' });
  db.withDatabase(database, c => c.exec('ALTER TABLE claim_attempts DROP COLUMN submission_stage; PRAGMA user_version=9;'));
  assert.equal((await db.initializeDatabase(database)).originalVersion, 9);
  const latest = db.latestAttemptState(database, pin);
  assert.equal(latest.status, 'unknown');
  db.reconcileAttempt(database, latest.id, 'retry', 'Verified no synthetic submission exists.', '', { verified: true, noSubmissionConfirmed: true });
  const third = db.beginClaimAttempt(database, { trackingNumber: pin });
  db.markFinalActionPending(database, third);
  const evidence = path.join(dataDir, 'claim-submitted-row-1-mixed.txt'); fs.writeFileSync(evidence, 'synthetic ticket');
  db.completeClaimAttempt(database, third, { status: 'submitted', confirmationNumber: 'CP-777777', textPath: evidence });
  const opts = { dbPath: database, dataDir, config: identity, appVersion: '0.4.8', password: passphrase, tempDirectory: root };
  const source = path.join(root, 'mixed-history.cpcrbackup');
  await encrypted.createEncryptedBackup({ ...opts, destination: source });
  for (const type of ['identical', 'empty', 'absent']) {
    const target = type === 'identical' ? database : path.join(root, `mixed-${type}.sqlite`);
    const data = type === 'identical' ? dataDir : target + '-data'; fs.mkdirSync(data, { recursive: true });
    if (type === 'empty') await db.initializeDatabase(target);
    for (let i = 0; i < 2; i++) {
      assert(encrypted.restoreEncryptedBackup({ ...opts, dbPath: target, dataDir: data, source }).ok);
      const rows = db.withDatabase(target, c => c.prepare('SELECT * FROM claim_attempts ORDER BY id').all());
      assert.deepEqual(rows.map(row => row.status), ['unknown', 'retry_approved', 'submitted']);
      assert.equal(rows[0].submission_stage, 'legacy_unknown');
      assert.equal(rows[1].reconciliation_note, 'Verified no synthetic submission exists.');
      assert.equal(rows[2].confirmation_number, 'CP-777777');
      assert.equal(db.canAutomaticallyAttempt(target, pin).allowed, false);
      assert.equal(db.withDatabase(target, c => c.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event_type='submission_reconciled'").get().n), 1);
      assert(db.integrityCheck(target).ok);
      assert.equal(fs.readFileSync(path.join(data, path.basename(evidence)), 'utf8'), 'synthetic ticket');
    }
  }
  // A correctly encrypted but unverified bridge is not acceptable lineage.
  db.withDatabase(database, c => c.prepare("UPDATE audit_events SET detail_json=json_set(detail_json, '$.verified', json('false')) WHERE event_type='submission_reconciled'").run());
  const invalid = path.join(root, 'mixed-unverified.cpcrbackup');
  await encrypted.createEncryptedBackup({ ...opts, destination: invalid });
  for (const type of ['empty','absent']) {
    const target = path.join(root, `invalid-mixed-${type}.sqlite`);
    if (type === 'empty') await db.initializeDatabase(target);
    assert.throws(() => encrypted.restoreEncryptedBackup({ ...opts, dbPath: target, dataDir: target + '-data', source: invalid }), /BACKUP_HISTORY_CONFLICT/);
  }
}

function testBlockedSummary() {
  assert.deepEqual(summarizeClaimResults([{ status: 'blocked' }]), { total: 1, succeeded: 0, dryRunReady: 0, alreadySubmitted: 0, rejected: 0, unknown: 0, failed: 0, blocked: 1 });
  assert.deepEqual(summarizeClaimResults([{ status: 'blocked' }, { status: 'submitted' }]), { total: 2, succeeded: 1, dryRunReady: 0, alreadySubmitted: 0, rejected: 0, unknown: 0, failed: 0, blocked: 1 });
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
    testAncillaryInvariance();
    testActionContexts();
    testOutcomes();
    testBlockedSummary();
    await testSubmissionFaults();
    testReadiness();
    testEarlyBlockedRun('form');
    testEarlyBlockedRun('uncertain');
    testCheckpoint();
    await testBackups();
    await testSchemaUpgrade();
    await testMigratedHistoryRestore();
    await testMixedHistoryRestore();
    console.log('v0.4.8 regression tests passed: outcome interpretation, workflow fault boundaries, restart, readiness, checkpoint expiry, backup history, evidence and schema migration.');
  } finally {
    Date.now = realNow;
    if (oldFault === undefined) delete process.env.CPCR_FAULT_POINT; else process.env.CPCR_FAULT_POINT = oldFault;
    if (oldNodeEnv === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = oldNodeEnv;
    fs.rmSync(root, { recursive: true, force: true });
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
