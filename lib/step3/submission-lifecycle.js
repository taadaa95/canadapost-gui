'use strict';

const claimDb = require('../claim-database');
const { faultPoint } = require('../fault-injection');
const { assertNeverRetryUncertainFinalAction } = require('./safety');

async function prepareNavigation(navigate) {
  faultPoint('before_navigation');
  await navigate();
  faultPoint('after_navigation');
}

async function runFinalSubmission({ click, capture, markPending, persist, onDispatched }) {
  faultPoint('before_final_submission');
  const dispatch = await click(markPending);
  faultPoint('immediately_after_submission');
  onDispatched?.();
  faultPoint('before_confirmation_capture');
  let outcome = await capture(dispatch);
  try {
    assertNeverRetryUncertainFinalAction({ ...outcome, finalActionDispatched: true });
  } catch (error) {
    outcome = { ...outcome, status: 'unknown', ok: false, errorCode: error.code };
  }
  persist(outcome);
  return outcome;
}

function completeWorkerAttempt(dbPath, attemptId, result) {
  faultPoint('during_database_write');
  return claimDb.completeClaimAttempt(dbPath, attemptId, result);
}

async function saveEvidence(write) {
  faultPoint('during_evidence_write');
  return write();
}

async function prepareForm(fill) {
  const result = await fill();
  faultPoint('after_form_completion');
  return result;
}

async function terminateWorker(close) {
  await close();
  faultPoint('during_process_termination');
}

module.exports = { prepareNavigation, prepareForm, runFinalSubmission, completeWorkerAttempt, saveEvidence, terminateWorker };
