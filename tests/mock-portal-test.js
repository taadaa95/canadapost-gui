'use strict';

const assert = require('assert');
const { chromium } = require('playwright');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const db = require('../lib/claim-database');
const lifecycle = require('../lib/step3/submission-lifecycle');
const worker = require('../scripts/submit-claims');
const { createMockPortal, SCENARIOS } = require('../mock-portal/server');

const TEST_TIMEOUT_MS = 120000;
const CLEANUP_TIMEOUT_MS = 10000;

function withTimeout(promise, label, timeoutMs = CLEANUP_TIMEOUT_MS) {
  let timeout = null;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error(`${label} did not complete within ${timeoutMs} ms.`)),
        timeoutMs
      );
    })
  ]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

const watchdog = setTimeout(() => {
  process.stderr.write(`Mock portal test exceeded ${TEST_TIMEOUT_MS} ms.\n`);
  process.exit(1);
}, TEST_TIMEOUT_MS);

(async () => {
  const portal = createMockPortal();
  const origin = await portal.start();
  process.env.NODE_ENV = 'test';
  process.env.MOCK_PORTAL_ORIGIN = origin;
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  try {
    for (const required of ['changed-selector', 'missing-stage', 'redirect', 'verification-required', 'text-verification', 'duplicate', 'rejection', 'timeout', 'uncertain-confirmation']) assert.ok(SCENARIOS.includes(required));
    for (const scenario of SCENARIOS.filter(value => !['network-failure', 'browser-crash', 'worker-crash', 'timeout'].includes(value))) {
      const response = await page.goto(`${origin}/login?scenario=${scenario}`, { waitUntil: 'domcontentloaded', timeout: 6000 }).catch(() => null);
      if (scenario === 'server-error') assert.strictEqual(response.status(), 503);
      else assert.ok(response, `scenario ${scenario} should provide a deterministic page`);
    }

    await page.goto(`${origin}/cpc/en/support/kb/claims/late-packages.page?scenario=success`);
    await page.getByRole('link', { name: 'Open a ticket' }).click();
    await page.getByLabel("Receiver's country").selectOption('CA');
    await page.getByLabel("Receiver's postal code").fill('K1A0B1');
    await page.getByLabel('Tracking number').fill('SYNTHETIC000001');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Reference Number 1').fill('SYNTHETIC-REF');
    await page.getByRole('button', { name: 'Continue' }).click();
    await page.getByLabel('Street Number').fill('1');
    await page.getByLabel('Street Name').selectOption({ label: 'Example Street' });
    assert.strictEqual(await page.getByLabel('Street Number').inputValue(), '1');
    const changed = await page.goto(`${origin}/cpc/en/support/kb/claims/late-packages.page?scenario=changed-selector`);
    assert.strictEqual(changed.status(), 200);
    assert.strictEqual(await page.locator('#ticket_open').count(), 0);
    const missing = await page.goto(`${origin}/cpc/en/support/kb/claims/late-packages.page?scenario=missing-stage`);
    assert.strictEqual(missing.status(), 200);
    assert.match(await page.locator('#ticket_open').getAttribute('href'), /stage=reference/);
    // Exercise the exact worker click/capture functions on real local result pages,
    // with a durable pending marker and SQLite outcome/retry assertion.
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpcr-outcome-browser-'));
    try {
      for (const [i, [scenario, expected]] of [
        ['invalid-ticket', 'unknown'], ['not-created', 'unknown'], ['fr-enter-number', 'unknown'],
        ['fr-not-submitted', 'unknown'], ['duplicate-question', 'unknown'], ['hidden-confirmation', 'unknown'],
        ['stale-confirmation', 'unknown'], ['stale-case', 'unknown'], ['contradictory-en', 'unknown'],
        ['contradictory-fr', 'unknown'], ['historical-failure', 'unknown'], ['unrelated-regions', 'unknown'], ['split-success', 'submitted'], ['success', 'submitted'], ['duplicate', 'already_submitted'],
        ['history-nested-en', 'unknown'], ['history-section', 'unknown'], ['history-labelled-card', 'unknown'], ['history-nested-fr', 'unknown'], ['history-en', 'unknown'], ['history-fr', 'unknown'],
        ['history-duplicate', 'unknown'], ['history-duplicate-fr', 'unknown'], ['history-rejection', 'unknown'], ['history-rejection-fr', 'unknown'],
        ['history-duplicate-plain-en', 'unknown'], ['history-duplicate-plain-fr', 'unknown'],
        ['history-rejection-plain-en', 'unknown'], ['history-rejection-plain-fr', 'unknown'],
        ['history-duplicate-current', 'submitted'], ['history-rejection-current', 'submitted'],
        ['history-frame', 'unknown'], ['history-delayed', 'submitted'], ['history-current', 'submitted'], ['history-current-conflict', 'unknown'], ['history-current-duplicate', 'already_submitted'], ['history-current-rejection', 'rejected'], ['history-current-two-tickets', 'unknown'],
        ['split-error-alert', 'unknown'], ['split-error-plain', 'unknown'], ['split-duplicate', 'already_submitted'], ['split-rejection', 'rejected'],
        ['ineligible', 'rejected'], ['rejection', 'rejected'], ['delayed-submit', 'submitted']
      ].entries()) {
        const file = path.join(temp, 'app.sqlite');
        const pin = `SYNTHETIC-QA-${i}`;
        await page.goto(`${origin}/claim?scenario=${scenario}&stage=final`);
        const baseline = await worker.collectOutcomeText(page);
        const id = db.beginClaimAttempt(file, { trackingNumber: pin });
        let capturedOutcome;
        const result = await lifecycle.runFinalSubmission({
          click: mark => worker.clickCreateTicket(page, mark),
          markPending: () => db.markFinalActionPending(file, id),
          capture: async dispatch => {
            capturedOutcome = await worker.waitForClaimOutcome(page, 3500, pin, i+1, temp, { ...dispatch.actionBaseline, priorText: baseline }, dispatch.actionFrame);
            return capturedOutcome;
          },
          persist: outcome => db.completeClaimAttempt(file, id, outcome)
        });
        assert.equal(result.status, expected, scenario);
        assert.equal(db.latestAttemptState(file, pin).status, expected, scenario);
        assert.equal(db.canAutomaticallyAttempt(file, pin).allowed, false, scenario);
        const stored = db.latestAttemptState(file, pin);
        const feedback = [];
        worker.emitPersistedClaimResult(stored, { row: i + 1 }, pin, (type, event) => feedback.push({ type, ...event }));
        assert.equal(feedback[0].status, expected, scenario);
        if (['history-delayed', 'history-current', 'history-duplicate-current', 'history-rejection-current'].includes(scenario)) assert.equal(stored.confirmation_number, 'CP-777777');
        if (scenario.startsWith('history-') && !['history-frame', 'history-labelled-card'].includes(scenario)) assert.match(result.pageText, /Claim history|Historique/);
        if (scenario === 'split-success') assert.equal(stored.confirmation_number, 'Cp-1234567');
        if (expected === 'unknown') {
          if (scenario.startsWith('history-') && !scenario.startsWith('history-current-')) {
            assert.equal(capturedOutcome.errorCode, 'UNKNOWN_RESULT', scenario + ' must wait for a current result, not terminate on history');
            assert.equal(stored.error_code, 'RECONCILIATION_REQUIRED', scenario + ' must retain the durable reconciliation guard');
          }
          assert.equal(feedback[0].type, 'claim_error');
          assert.equal(stored.confirmation_number, '');
          assert.equal(db.listClaimHistory(file).find(item => item.trackingNumber === pin).needsAttention, true);
        }
      }
    } finally { fs.rmSync(temp, { recursive: true, force: true }); }
    const timeoutResponse = await page.goto(`${origin}/login?scenario=timeout`, { timeout: 100 }).catch(() => null);
    assert.strictEqual(timeoutResponse, null);
  } finally {
    const cleanup = await Promise.allSettled([
      withTimeout(browser.close(), 'Chromium shutdown'),
      withTimeout(portal.close(), 'Mock portal shutdown')
    ]);
    const failedCleanup = cleanup.find(result => result.status === 'rejected');
    if (failedCleanup) throw failedCleanup.reason;
  }
  clearTimeout(watchdog);
  process.stdout.write('Mock portal tests passed.\n');
})().catch(error => {
  clearTimeout(watchdog);
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
