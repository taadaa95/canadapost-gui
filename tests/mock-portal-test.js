'use strict';

const assert = require('assert');
const { chromium } = require('playwright');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const db = require('../lib/claim-database');
const lifecycle = require('../lib/step3/submission-lifecycle');
const worker = require('../scripts/submit-claims');
const { createMockPortal, SCENARIOS, PEER_SCOPE_CASES, PENDING_SCOPE_CASES, ANCILLARY_CASES, HISTORY_FREE_CASES, NESTED_ANCILLARY_CASES, ACTION_CONTEXT_CASES } = require('../mock-portal/server');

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

// Separate invocation uses the same browser, click, capture, durable outcome
// and review-feedback path as the existing mock suite, without increasing its
// watchdog or dropping any existing cases. Accumulate failures so both of the
// reviewed reproductions (static and delayed) are visible in one CI run.
async function testSectionScope(page, origin) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpcr-section-scope-'));
  const file = path.join(temp, 'app.sqlite');
  const failures = [];
  const cases = [
    ['scope-direct', 'unknown', '', true],
    ['scope-wrapped', 'unknown', '', true],
    ['scope-delayed', 'submitted', 'CP-777777'],
    ['scope-deep-fr', 'unknown', '', true],
    ['scope-count', 'unknown', '', true],
    ['scope-month', 'unknown', '', true],
    ['scope-neighbor', 'submitted', 'CP-777777'],
    ['scope-duplicate', 'unknown', '', true],
    ['scope-rejection', 'unknown', '', true],
    ['scope-current-duplicate', 'already_submitted', ''],
    ['scope-current-rejection', 'rejected', ''],
    ['scope-conflict', 'unknown', ''],
    ['scope-insufficient', 'unknown', ''],
    ['scope-unrecognised', 'unknown', '', true],
    ['scope-unscoped', 'submitted', 'CP-777777'],
    ['scope-ambiguous-unscoped', 'unknown', '', true],
    ['scope-unrecognised-inside', 'unknown', '', true],
    ['scope-unrecognised-delayed', 'submitted', 'CP-777777'],
    ['scope-unrecognised-duplicate', 'unknown', '', true],
    ['scope-unrecognised-rejection', 'unknown', '', true],
    ['scope-previous-demandes-fr', 'unknown', '', true],
    ['scope-previous-reclamations-fr', 'unknown', '', true],
    ['scope-count-attached', 'unknown', '', true],
    ['scope-live-conflict', 'unknown', ''],
    ['scope-live-secondary-error', 'unknown', ''],
    ['scope-live-pending', 'unknown', '', true],
    ['scope-live-nested-card', 'unknown', '', true]
  ];
  try {
    for (const [index, [scenario, expected, ticket, timeout]] of cases.entries()) {
      const pin = `SYNTHETIC-SCOPE-${index}`;
      await page.goto(`${origin}/claim?scenario=${scenario}&stage=final`);
      const baseline = await worker.collectOutcomeText(page);
      assert.doesNotMatch(baseline, /CP-1234567|CP-777777/, scenario + ' must start on a neutral review page');
      const id = db.beginClaimAttempt(file, { trackingNumber: pin });
      let captured;
      const result = await lifecycle.runFinalSubmission({
        click: mark => worker.clickCreateTicket(page, mark),
        markPending: () => db.markFinalActionPending(file, id),
        capture: async dispatch => {
          assert.strictEqual(dispatch.actionFrame, page.mainFrame(), scenario);
          captured = await worker.waitForClaimOutcome(page, 3500, pin, index + 1, temp, { ...dispatch.actionBaseline, priorText: baseline }, dispatch.actionFrame);
          return captured;
        },
        persist: outcome => db.completeClaimAttempt(file, id, outcome)
      });
      if (scenario === 'scope-unrecognised-delayed') {
        // Use the actual worker's review-evidence writer after durable outcome
        // persistence, exactly as the live worker does.
        const artifacts = await worker.saveOptionalClaimArtifacts(page, temp, 'claim-submitted', index + 1, captured.pageText);
        db.completeClaimAttempt(file, id, { ...result, ...artifacts });
      }
      const stored = db.latestAttemptState(file, pin);
      const feedback = [];
      worker.emitPersistedClaimResult(stored, { row: index + 1 }, pin, (type, event) => feedback.push({ type, ...event }));
      const retry = db.canAutomaticallyAttempt(file, pin).allowed;
      const needsAttention = db.listClaimHistory(file).find(item => item.trackingNumber === pin).needsAttention;
      // Log only synthetic identifiers/status so the original failure is
      // verifiable even when more than one layout exposes the defect.
      process.stdout.write(`[section-scope] ${scenario} ${JSON.stringify({ status: stored.status, ticket: stored.confirmation_number, captureCode: captured.errorCode || '', retry, needsAttention, feedback: feedback[0].status })}\n`);
      try {
        assert.equal(result.status, expected, scenario);
        assert.equal(stored.status, expected, scenario);
        assert.equal(stored.confirmation_number, ticket, scenario);
        assert.equal(retry, false, scenario);
        assert.equal(feedback[0].status, expected, scenario);
        if (scenario !== 'scope-unscoped') {
          if (scenario !== 'scope-live-conflict') assert.match(captured.pageText, /Claim history|Historique|Other requests|Demandes précédentes|Réclamations précédentes/, scenario);
          if (!['scope-duplicate', 'scope-rejection', 'scope-unrecognised-duplicate', 'scope-unrecognised-rejection'].includes(scenario)) assert.match(captured.pageText, /CP-1234567/, scenario);
        }
        if (ticket) assert.match(captured.pageText, /CP-777777/, scenario);
        // Verify the fixture shape itself, so a generic fallback page with an
        // accidentally correct status cannot pass a structural regression.
        if (scenario === 'scope-unrecognised') assert.equal(await page.locator('main + section').count(), 1, scenario);
        if (scenario === 'scope-unrecognised-inside') assert.equal(await page.locator('main > section').count(), 1, scenario);
        if (scenario === 'scope-live-pending') assert.equal(await page.locator('main [role="status"]').count(), 2, scenario);
        if (scenario === 'scope-live-nested-card') assert.equal(await page.locator('main[role="status"] > section').count(), 1, scenario);
        if (scenario === 'scope-live-secondary-error') assert.equal(await page.getByText('We couldn’t submit your claim.', { exact: true }).count(), 1, scenario);
        if (scenario === 'scope-unrecognised-delayed') {
          assert.equal(await page.locator('main > #result[role="status"]').textContent(), 'Your ticket was created. Ticket number: CP-777777');
          assert.ok(stored.text_path, 'the saved attempt links to its review evidence');
          const savedText = fs.readFileSync(stored.text_path, 'utf8');
          assert.equal(savedText, captured.pageText + '\n');
          assert.match(savedText, /CP-1234567/);
          assert.match(savedText, /CP-777777/);
        }
        if (['scope-live-conflict', 'scope-live-secondary-error'].includes(scenario)) {
          assert.match(captured.pageText, /CP-777777/, scenario);
          assert.equal(captured.errorCode, 'AMBIGUOUS_RESULT', scenario);
        }
        if (timeout) assert.equal(captured.errorCode, 'UNKNOWN_RESULT', scenario + ' must continue polling');
        if (expected === 'unknown') {
          assert.equal(stored.error_code, 'RECONCILIATION_REQUIRED', scenario);
          assert.equal(needsAttention, true, scenario);
          assert.equal(feedback[0].type, 'claim_error', scenario);
        } else {
          assert.equal(needsAttention, false, scenario);
          assert.equal(feedback[0].type, { submitted: 'claim_submitted', already_submitted: 'claim_already_submitted', rejected: 'claim_rejected' }[expected], scenario);
        }
      } catch (error) {
        failures.push(error.message);
      }
    }
    assert.equal(failures.length, 0, failures.join('\n'));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// In its own bounded browser group so the previous 27-case group's watchdog
// and all original cases remain unchanged.
async function testPeerScopes(page, origin) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpcr-peer-scope-'));
  const file = path.join(temp, 'app.sqlite');
  const failures = [];
  const cases = [
    ...PEER_SCOPE_CASES.map(peer => ({ scenario: peer.scenario, peer, expected: 'unknown', code: 'AMBIGUOUS_RESULT' })),
    ...PENDING_SCOPE_CASES.map(scenario => ({
      scenario, expected: scenario === 'peer-pending-plain-delayed' ? 'submitted' : 'unknown',
      code: ['peer-pending-no-role', 'peer-pending-plain-card'].includes(scenario) ? 'UNKNOWN_RESULT'
        : scenario === 'peer-pending-plain-delayed' ? '' : 'AMBIGUOUS_RESULT'
    }))
  ];
  try {
    for (const [index, item] of cases.entries()) {
      const { scenario, peer, expected, code } = item;
      const pin = `SYNTHETIC-PEER-${index}`;
      await page.goto(`${origin}/claim?scenario=${scenario}&stage=final`);
      const baseline = await worker.collectOutcomeText(page);
      assert.doesNotMatch(baseline, /CP-(1234567|777777|888888)/, scenario);
      const id = db.beginClaimAttempt(file, { trackingNumber: pin });
      let captured;
      const result = await lifecycle.runFinalSubmission({
        click: mark => worker.clickCreateTicket(page, mark),
        markPending: () => db.markFinalActionPending(file, id),
        capture: async dispatch => {
          assert.strictEqual(dispatch.actionFrame, page.mainFrame(), scenario);
          captured = await worker.waitForClaimOutcome(page, 3500, pin, index + 1, temp, { ...dispatch.actionBaseline, priorText: baseline }, dispatch.actionFrame);
          return captured;
        },
        persist: outcome => db.completeClaimAttempt(file, id, outcome)
      });
      const artifacts = await worker.saveOptionalClaimArtifacts(page, temp, 'claim-review', index + 1, captured.pageText);
      db.completeClaimAttempt(file, id, { ...result, ...artifacts });
      const stored = db.latestAttemptState(file, pin);
      const feedback = [];
      worker.emitPersistedClaimResult(stored, { row: index + 1 }, pin, (type, event) => feedback.push({ type, ...event }));
      const retry = db.canAutomaticallyAttempt(file, pin).allowed;
      const needsAttention = db.listClaimHistory(file).find(row => row.trackingNumber === pin).needsAttention;
      process.stdout.write(`[peer-scope] ${scenario} ${JSON.stringify({ status: stored.status, ticket: stored.confirmation_number, captureCode: captured.errorCode || '', retry, needsAttention, feedback: feedback[0].status })}\n`);
      try {
        if (peer) {
          const sections = page.locator('main > section');
          const headings = await sections.locator('h2').allTextContents();
          assert.deepStrictEqual(headings, peer.order === 'current-first'
            ? [peer.currentHeading, peer.otherHeading] : [peer.otherHeading, peer.currentHeading], scenario);
          const current = sections.nth(peer.order === 'current-first' ? 0 : 1);
          const other = sections.nth(peer.order === 'current-first' ? 1 : 0);
          assert.equal(await current.locator('[role="status"]').count(), ['current', 'both'].includes(peer.role) ? 1 : 0, scenario);
          assert.equal(await other.locator('[role="status"]').count(), ['other', 'both'].includes(peer.role) ? 1 : 0, scenario);
          if (peer.outcome === 'success') assert.match(captured.pageText, /CP-777777/, scenario);
          if (peer.outcome === 'rejection') assert.match(captured.pageText, /not eligible|pas admissible/, scenario);
          if (peer.outcome === 'duplicate') assert.match(captured.pageText, /already exists/, scenario);
        } else {
          assert.equal(await page.locator('main > #pending').count(), 1, scenario);
          assert.equal(await page.locator('#pending[role="status"]').count(), 0, scenario);
          assert.equal(await page.locator('#old[role="status"]').count(), scenario === 'peer-pending-plain-card' ? 0 : 1, scenario);
          if (code === 'UNKNOWN_RESULT') assert.match(captured.pageText, /Processing your request/, scenario);
          else assert.match(captured.pageText, /CP-777777/, scenario);
        }
        assert.match(captured.pageText, scenario === 'peer-pending-competing-update' ? /CP-888888/ : /CP-1234567/, scenario);
        assert.ok(stored.text_path, scenario);
        assert.equal(fs.readFileSync(stored.text_path, 'utf8'), captured.pageText + '\n', scenario);
        assert.equal(result.status, expected, scenario);
        assert.equal(stored.status, expected, scenario);
        assert.equal(stored.confirmation_number, expected === 'submitted' ? 'CP-777777' : '', scenario);
        assert.equal(captured.errorCode || '', code, scenario);
        assert.equal(retry, false, scenario);
        assert.equal(needsAttention, expected === 'unknown', scenario);
        assert.equal(feedback[0].status, expected, scenario);
        if (expected === 'unknown') {
          assert.equal(stored.error_code, 'RECONCILIATION_REQUIRED', scenario);
          assert.equal(feedback[0].type, 'claim_error', scenario);
        } else assert.equal(feedback[0].type, 'claim_submitted', scenario);
      } catch (error) {
        failures.push(`${scenario}: ${error.message}`);
      }
    }
    assert.equal(failures.length, 0, failures.join('\n'));
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

// Exercise real browser captures, not a mock of the classifier. The only
// synchronization is to acknowledge completed DOM captures to the local
// fixture; the worker's polling, decision, timeouts and persistence are real.
async function testAncillaryScopes(page, origin, nestedOnly = false) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpcr-ancillary-scope-'));
  const file = path.join(temp, 'app.sqlite');
  const failures = [];
  const nesting = NESTED_ANCILLARY_CASES.map(scenario => ({ scenario, outcome: 'success', historyLayout: true, nestedAncillary: true }));
  const cases = nestedOnly ? nesting : [...ANCILLARY_CASES, ...nesting, ...HISTORY_FREE_CASES.flatMap(scenario => [
    { scenario, outcome: 'success', historyLayout: true, historyFree: true },
    { scenario: scenario.replace(/-no-history$/, ''), outcome: 'success', historyLayout: true, historyFree: false }
  ])];
  try {
    for (const [index, item] of cases.entries()) {
      const { scenario, outcome, ancillary, historyLayout, historyFree } = item;
      const expected = { success: 'submitted', rejection: 'rejected', timeout: 'unknown' }[outcome];
      const pin = `SYNTHETIC-ANCILLARY-${index}`;
      await page.goto(`${origin}/claim?scenario=${scenario}&stage=final`);
      const baseline = await worker.collectOutcomeText(page);
      assert.doesNotMatch(baseline, /CP-(1234567|777777|888888)/, scenario);
      const id = db.beginClaimAttempt(file, { trackingNumber: pin });
      const polls = [];
      let captured;
      const result = await lifecycle.runFinalSubmission({
        click: mark => worker.clickCreateTicket(page, mark),
        markPending: () => db.markFinalActionPending(file, id),
        capture: async dispatch => {
          const frame = dispatch.actionFrame;
          assert.strictEqual(frame, page.mainFrame(), scenario);
          const evaluate = frame.evaluate.bind(frame);
          const start = Date.now();
          frame.evaluate = async (fn, arg) => {
            const value = await evaluate(fn, arg);
            if (value && Array.isArray(value.regions) && typeof value.text === 'string') {
              polls.push({ ms: Date.now() - start, text: value.text });
              if (!historyLayout) await evaluate(() => window.acknowledgeOutcomePoll?.());
            }
            return value;
          };
          try {
            captured = await worker.waitForClaimOutcome(page, 3500, pin, index + 1, temp, { ...dispatch.actionBaseline, priorText: baseline }, frame);
            return captured;
          } finally { frame.evaluate = evaluate; }
        },
        persist: outcome => db.completeClaimAttempt(file, id, outcome)
      });
      const artifacts = await worker.saveOptionalClaimArtifacts(page, temp, 'claim-review', index + 1, captured.pageText);
      db.completeClaimAttempt(file, id, { ...result, ...artifacts });
      const stored = db.latestAttemptState(file, pin);
      const feedback = [];
      worker.emitPersistedClaimResult(stored, { row: index + 1 }, pin, (type, event) => feedback.push({ type, ...event }));
      const retry = db.canAutomaticallyAttempt(file, pin).allowed;
      const needsAttention = db.listClaimHistory(file).find(row => row.trackingNumber === pin).needsAttention;
      const processing = /Processing your request|Traitement de votre demande/;
      process.stdout.write(`[ancillary-scope] ${scenario} ${JSON.stringify({ status: stored.status, ticket: stored.confirmation_number, captureCode: captured.errorCode || '', retry, needsAttention, feedback: feedback[0].status, polls: polls.map(p => ({ ms: p.ms, pending: processing.test(p.text), history: /CP-888888/.test(p.text), current: /CP-777777/.test(p.text) })) })}\n`);
      try {
        // Prove the intended fixture rendered. The current and old card are
        // the same in every variant; only the aside/footer may change.
        if (!historyLayout) {
          assert.equal(await page.locator('main > p#result').count(), 1, scenario);
          assert.equal(await page.locator('main > section > h2').textContent(), item.language === 'fr' ? 'Autres demandes' : 'Other requests', scenario);
          assert.match(await page.locator('main > section > section[role="status"] > p').textContent(), /CP-1234567/, scenario);
          assert.equal(await page.locator('#history').count(), ancillary === 'absent' ? 0 : 1, scenario);
          if (ancillary === 'footer') assert.equal(await page.locator('footer#history').count(), 1, scenario);
          if (ancillary !== 'absent') assert.equal(await page.locator('#history').evaluate(node => node.hidden), false, scenario);
          assert.ok(polls.length >= 2 && processing.test(polls[0].text) && processing.test(polls[1].text), scenario + ': two actual pending captures before any result change');
          if (ancillary === 'revealed') {
            assert.doesNotMatch(polls[0].text, /CP-888888/, scenario);
            assert.match(polls[1].text, /CP-888888/, scenario + ': visible sidebar must be captured while pending');
          }
          if (['visible', 'revealed', 'footer'].includes(ancillary)) assert.match(captured.pageText, /CP-888888/, scenario);
          if (['visible', 'footer'].includes(ancillary)) assert.match(polls[0].text, /CP-888888/, scenario);
          if (ancillary === 'duplicate') assert.match(captured.pageText, /Une demande de remboursement existe déjà/, scenario);
          if (ancillary === 'rejection') assert.match(captured.pageText, /Cet envoi n’est pas admissible à un remboursement/, scenario);
          if (ancillary === 'absent' || ancillary === 'empty') assert.doesNotMatch(captured.pageText, /CP-888888/, scenario);
          assert.match(captured.pageText, /CP-1234567/, scenario);
          if (expected === 'unknown') assert.ok(polls.every(p => processing.test(p.text)), scenario);
          else assert.doesNotMatch(captured.pageText, processing, scenario);
        } else {
          if (historyFree) {
            assert.equal(await page.locator('aside, footer').count(), 0, scenario);
            assert.doesNotMatch(captured.pageText, /Claim history|CP-1234567|CP-888888/, scenario);
          } else assert.match(captured.pageText, /CP-1234567/, scenario);
          if (item.nestedAncillary) assert.equal(await page.locator('section[role="status"] > aside, section[role="status"] > footer').count(), 1, scenario);
          assert.equal(await page.locator('section[role="status"]').count(), 1, scenario);
          if (scenario.startsWith('scope-neighbor')) {
            assert.equal(await page.locator('body > section > h2').last().textContent(), 'Submission result', scenario);
          } else {
            assert.equal(await page.locator('main > h1').textContent(), 'Processing', scenario);
            assert.equal(await page.locator('main section[role="status"]').count(), 1, scenario);
          }
          if (scenario.startsWith('history-delayed')) {
            assert.ok(polls.length > 1 && processing.test(polls[0].text) && !/CP-777777/.test(polls[0].text), scenario);
          } else {
            assert.equal(polls.length, 1, scenario + ': named current result stops on the first capture, independently of history');
            assert.match(polls[0].text, /CP-777777/, scenario);
          }
        }
        if (expected === 'submitted') assert.match(captured.pageText, /CP-777777/, scenario);
        if (expected === 'rejected') assert.match(captured.pageText, /not eligible|pas admissible/, scenario);
        assert.ok(stored.text_path, scenario);
        assert.equal(fs.readFileSync(stored.text_path, 'utf8'), captured.pageText + '\n', scenario);
        assert.equal(captured.pageText, polls.at(-1).text, scenario);
        assert.equal(result.status, expected, scenario);
        assert.equal(stored.status, expected, scenario);
        assert.equal(stored.confirmation_number, expected === 'submitted' ? 'CP-777777' : '', scenario);
        assert.equal(captured.errorCode || '', { submitted: '', rejected: 'CLAIM_REJECTED', unknown: 'UNKNOWN_RESULT' }[expected], scenario);
        assert.equal(retry, false, scenario);
        assert.equal(needsAttention, expected === 'unknown', scenario);
        assert.equal(feedback[0].status, expected, scenario);
        assert.equal(feedback[0].type, { submitted: 'claim_submitted', rejected: 'claim_rejected', unknown: 'claim_error' }[expected], scenario);
        if (expected === 'unknown') assert.equal(stored.error_code, 'RECONCILIATION_REQUIRED', scenario);
      } catch (error) { failures.push(`${scenario}: ${error.message}`); }
    }
    assert.equal(failures.length, 0, failures.join('\n'));
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

// Real action-frame capture and final-action transaction. The local fixture
// waits for actual captures as well as 1.5s, not a guessed browser sleep.
async function testActionContexts(page, origin) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'cpcr-action-context-'));
  const file = path.join(temp, 'app.sqlite');
  const failures = [];
  try {
    for (const [index, item] of ACTION_CONTEXT_CASES.entries()) {
      const { scenario, layout, outcome, name, message, placement } = item;
      const expected = { success: 'submitted', rejection: 'rejected', timeout: 'unknown' }[outcome];
      const pin = `SYNTHETIC-CONTEXT-${index}`;
      await page.goto(`${origin}/claim?scenario=${scenario}&stage=final`);
      const baseline = await worker.collectOutcomeText(page);
      assert.doesNotMatch(baseline, /CP-\d+/, scenario);
      const id = db.beginClaimAttempt(file, { trackingNumber: pin });
      const polls = [];
      let captured;
      const result = await lifecycle.runFinalSubmission({
        click: mark => worker.clickCreateTicket(page, mark),
        markPending: () => db.markFinalActionPending(file, id),
        capture: async dispatch => {
          const frame = dispatch.actionFrame;
          assert.strictEqual(frame, page.mainFrame(), scenario);
          const evaluate = frame.evaluate.bind(frame);
          const start = Date.now();
          frame.evaluate = async (fn, arg) => {
            const value = await evaluate(fn, arg);
            if (value && Array.isArray(value.regions) && typeof value.text === 'string') {
              const dom = await evaluate(() => {
                const node = document.getElementById('result');
                return { text: node.textContent, busy: node.getAttribute('aria-busy'), sameNode: node === window.reviewResultNode, updateMs: window.reviewOutcomeElapsed ?? null };
              });
              polls.push({ ms: Date.now() - start, text: value.text, result: dom });
              await evaluate(() => window.acknowledgeOutcomePoll?.());
            }
            return value;
          };
          try {
            captured = await worker.waitForClaimOutcome(page, 3500, pin, index + 1, temp, { ...dispatch.actionBaseline, priorText: baseline }, frame);
            return captured;
          } finally { frame.evaluate = evaluate; }
        },
        persist: outcome => db.completeClaimAttempt(file, id, outcome)
      });
      const artifacts = await worker.saveOptionalClaimArtifacts(page, temp, 'claim-review', index + 1, captured.pageText);
      db.completeClaimAttempt(file, id, { ...result, ...artifacts });
      const stored = db.latestAttemptState(file, pin);
      const feedback = [];
      worker.emitPersistedClaimResult(stored, { row: index + 1 }, pin, (type, event) => feedback.push({ type, ...event }));
      const retry = db.canAutomaticallyAttempt(file, pin).allowed;
      const needsAttention = db.listClaimHistory(file).find(row => row.trackingNumber === pin).needsAttention;
      process.stdout.write(`[action-context] ${scenario} ${JSON.stringify({ status: stored.status, ticket: stored.confirmation_number, captureCode: captured.errorCode || '', retry, needsAttention, feedback: feedback[0].status, polls: polls.map(p => ({ ms: p.ms, result: p.result, old: /CP-1234567/.test(p.text) })) })}\n`);
      try {
        assert.equal(await page.locator('main > p#result').count(), 1, scenario);
        assert.equal(await page.locator('html').getAttribute('lang'), item.language, scenario);
        if (layout === 'named') {
          assert.equal(await page.locator('main > h1').textContent(), item.language === 'fr' ? 'Traitement' : 'Processing', scenario);
          const selector = name === 'labelledby' ? 'main > section[role="status"][aria-labelledby="other-name"]'
            : name === 'wrapper' ? 'main > div[aria-label] > section[role="alert"]' : 'main > section[role="status"][aria-label]';
          assert.equal(await page.locator(selector).count(), 1, scenario);
          assert.match(await page.locator(selector).textContent(), /CP-1234567/, scenario);
          const otherLabel = item.language === 'fr' ? 'Autres demandes' : 'Other requests';
          if (name === 'labelledby') assert.equal(await page.locator('#other-name').textContent(), otherLabel, scenario);
          else assert.equal(await page.locator(name === 'wrapper' ? 'main > div[aria-label]' : selector).getAttribute('aria-label'), otherLabel, scenario);
          assert.equal(await page.locator('#result').getAttribute('role'), null, scenario);
        }
        if (layout === 'busy') {
          assert.equal(await page.locator('main > #result[role="status"]').count(), 1, scenario);
          assert.match(await page.locator('main > section > section[role="status"] > p').textContent(), /CP-1234567/, scenario);
          assert.equal(polls[0].result.busy, 'true', scenario);
          assert.equal(await page.locator('#result').getAttribute('aria-busy'), outcome === 'timeout' ? 'true' : 'false', scenario);
          if (message === 'empty') assert.equal(polls[0].result.text, '', scenario);
        }
        if (layout === 'split') {
          assert.equal(await page.locator(placement === 'footer-between' ? 'footer[aria-busy="true"]' : 'aside[aria-busy="true"]').count(), 1, scenario);
          const children = await page.locator('main > section[role="status"]').evaluateAll(nodes => nodes.map(node => [...node.children].map(child => child.tagName).join(',')));
          assert.deepStrictEqual(children, { before: ['ASIDE,P,P'], between: ['P,ASIDE,P'], after: ['P,P,ASIDE'], 'footer-between': ['P,FOOTER,P'], distinct: ['P', 'P'], wrapped: ['DIV,ASIDE,DIV'] }[placement], scenario);
          if (expected === 'submitted') assert.equal(polls.length, 1, scenario);
        } else {
          assert.ok(polls.length >= 2, scenario + ': old ticket must be captured while processing, not submitted on first poll');
          assert.ok(polls.slice(0, 2).every(p => p.result.sameNode && p.result.text === polls[0].result.text && /CP-1234567/.test(p.text)), scenario);
          assert.ok(polls.every(p => p.result.sameNode), scenario);
          if (outcome === 'timeout') assert.ok(polls.every(p => p.result.text === polls[0].result.text), scenario);
          else {
            assert.notEqual(polls.at(-1).result.text, polls[0].result.text, scenario);
            assert.equal(polls[0].result.updateMs, null, scenario);
            assert.ok(polls.at(-1).result.updateMs >= 1500, scenario);
          }
        }
        assert.match(captured.pageText, /CP-1234567/, scenario);
        if (expected === 'submitted') assert.match(captured.pageText, /CP-777777/, scenario);
        if (expected === 'rejected') assert.match(captured.pageText, /not eligible|pas admissible/, scenario);
        assert.equal(captured.pageText, polls.at(-1).text, scenario);
        assert.equal(fs.readFileSync(stored.text_path, 'utf8'), captured.pageText + '\n', scenario);
        assert.equal(result.status, expected, scenario);
        assert.equal(stored.status, expected, scenario);
        assert.equal(stored.confirmation_number, expected === 'submitted' ? 'CP-777777' : '', scenario);
        assert.equal(captured.errorCode || '', { submitted: '', rejected: 'CLAIM_REJECTED', unknown: 'UNKNOWN_RESULT' }[expected], scenario);
        assert.equal(retry, false, scenario);
        assert.equal(needsAttention, expected === 'unknown', scenario);
        assert.equal(feedback[0].status, expected, scenario);
        assert.equal(feedback[0].type, { submitted: 'claim_submitted', rejected: 'claim_rejected', unknown: 'claim_error' }[expected], scenario);
        if (expected === 'unknown') assert.equal(stored.error_code, 'RECONCILIATION_REQUIRED', scenario);
      } catch (error) { failures.push(`${scenario}: ${error.message}`); }
    }
    assert.equal(failures.length, 0, failures.join('\n'));
  } finally { fs.rmSync(temp, { recursive: true, force: true }); }
}

async function runMockPortalTests(sectionScope) {
  const watchdog = setTimeout(() => {
    process.stderr.write(`Mock portal test exceeded ${TEST_TIMEOUT_MS} ms.\n`);
    process.exit(1);
  }, TEST_TIMEOUT_MS);
  try {
  const portal = createMockPortal();
  const origin = await portal.start();
  process.env.NODE_ENV = 'test';
  process.env.MOCK_PORTAL_ORIGIN = origin;
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  try {
    if (sectionScope === 'action-context') {
      await testActionContexts(page, origin);
    } else if (sectionScope === 'ancillary' || sectionScope === 'ancillary-nesting') {
      await testAncillaryScopes(page, origin, sectionScope === 'ancillary-nesting');
    } else if (sectionScope === 'peer') {
      await testPeerScopes(page, origin);
    } else if (sectionScope) {
      await testSectionScope(page, origin);
    } else {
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
    }
  } finally {
    const cleanup = await Promise.allSettled([
      withTimeout(browser.close(), 'Chromium shutdown'),
      withTimeout(portal.close(), 'Mock portal shutdown')
    ]);
    const failedCleanup = cleanup.find(result => result.status === 'rejected');
    if (failedCleanup) throw failedCleanup.reason;
  }
  process.stdout.write(sectionScope === 'action-context' ? 'Mock portal action-context tests passed.\n' : sectionScope === 'ancillary' || sectionScope === 'ancillary-nesting' ? 'Mock portal ancillary-scope tests passed.\n' : sectionScope === 'peer' ? 'Mock portal peer-scope tests passed.\n' : sectionScope ? 'Mock portal section-scope tests passed.\n' : 'Mock portal tests passed.\n');
  } finally {
    clearTimeout(watchdog);
  }
}

// The existing Windows mock step used about 250s of its 300s CI budget.
// Run the additional group independently, not by extending that gate or
// shortening timeouts. Separate processes own separate mock origins,
// Chromium instances and temporary databases; both exits are required.
function runActionContextChild() {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [__filename, '--action-context'], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(`Mock portal action-context group exited with ${signal || code}.`));
    });
  });
}

async function runRetainedMockGroups() {
  if (!process.argv.includes('--peer-scope')) {
    if (!process.argv.includes('--section-scope')) await runMockPortalTests(false);
    await runMockPortalTests(true);
  }
  if (!process.argv.includes('--section-scope')) await runMockPortalTests('peer');
  if (!process.argv.includes('--peer-scope') && !process.argv.includes('--section-scope')) await runMockPortalTests('ancillary');
}

(async () => {
  if (process.argv.includes('--action-context')) {
    await runMockPortalTests('action-context');
    return;
  }
  if (process.argv.includes('--ancillary-nesting')) {
    await runMockPortalTests('ancillary-nesting');
    return;
  }
  if (process.argv.includes('--ancillary-scope')) {
    await runMockPortalTests('ancillary');
    return;
  }
  if (process.argv.includes('--peer-scope') || process.argv.includes('--section-scope')) {
    await runRetainedMockGroups();
    return;
  }
  const results = await Promise.allSettled([runActionContextChild(), runRetainedMockGroups()]);
  const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
  if (failures.length) throw new AggregateError(failures, failures.map(error => error.stack || error.message).join('\n'));
})().catch(error => {
  process.stderr.write(`${error.stack || error.message}\n`);
  process.exit(1);
});
