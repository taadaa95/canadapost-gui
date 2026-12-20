'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { _electron: electron } = require('playwright');
const claimDb = require('../lib/claim-database');
const accountProfile = require('../lib/account-profile');
const { classifyEligibility } = require('../lib/policy-engine');
const { createMockPortal } = require('../mock-portal/server');

const TEST_TIMEOUT_MS = Number(process.env.CPCR_STEP3_E2E_TIMEOUT_MS || 360000);
let currentPhase = 'initialization';

function phase(name) {
  currentPhase = name;
  process.stdout.write(`[step3-e2e] ${name}\n`);
}

function withTimeout(promise, label, timeoutMs) {
  let timeout = null;
  return Promise.race([
    Promise.resolve(promise),
    new Promise((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error(`${label} timed out after ${timeoutMs} ms during ${currentPhase}.`)),
        timeoutMs
      );
    })
  ]).finally(() => {
    if (timeout) clearTimeout(timeout);
  });
}

function forceKillApplication(application) {
  const child = application?.process?.();
  if (!child?.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true
    });
    return;
  }
  try {
    child.kill('SIGKILL');
  } catch (_error) {
    // GitHub runner cleanup remains the final fallback.
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function removeDirectoryWithRetries(directory, attempts = 12) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      fs.rmSync(directory, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100
      });
      return true;
    } catch (error) {
      if (attempt === attempts) {
        process.stderr.write(
          `[step3-e2e] temporary-directory cleanup warning after ${attempts} attempts: ${error.message}\n`
        );
        return false;
      }
      await delay(Math.min(1000, attempt * 150));
    }
  }
  return false;
}

function readProbe(probePath) {
  const probe = { events: [], runs: [] };
  const lines = fs.readFileSync(probePath, 'utf8').split('\n');
  // A read can overlap an append. Only consume complete newline-terminated
  // records; malformed complete records still fail the test.
  lines.pop();
  for (const line of lines) {
    if (!line) continue;
    const { collection, payload } = JSON.parse(line);
    probe[collection].push(payload);
  }
  return probe;
}

async function waitForProbe(probePath, collection, type, timeoutMs, messageKey = '') {
  const deadline = Date.now() + timeoutMs;
  do {
    const match = readProbe(probePath)[collection].find(item =>
      (item.type || item.status) === type && (!messageKey || item.messageKey === messageKey));
    if (match) return match;
    await delay(100);
  } while (Date.now() < deadline);
  throw new Error(`Timed out waiting for ${collection}: ${type}`);
}

const watchdog = setTimeout(() => {
  process.stderr.write(`[step3-e2e] global watchdog expired during ${currentPhase}.\n`);
  process.exit(1);
}, TEST_TIMEOUT_MS);

async function runScenario(mixed, early = false) {
  const root = path.resolve(__dirname, '..');
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'cpcr-step3-visible-submit-'));
  const dataDir = path.join(userData, 'data');
  const dbPath = path.join(userData, 'database', 'app.sqlite');
  fs.mkdirSync(dataDir, { recursive: true });
  const syntheticIdentity = { estCustomerNumber: '0000000001', webUsername: 'synthetic-user' };
  fs.writeFileSync(path.join(userData, 'config.json'), `${JSON.stringify({
    setupCompleted: true, rememberSettings: false, customerNumberPrivacyResetV1: true, ...syntheticIdentity
  })}\n`, { mode: 0o600 });
  // Bind only the disposable mock profile, using the real account-verification path.
  accountProfile.bindIdentity(dbPath, syntheticIdentity, true);
  assert.strictEqual(accountProfile.assertIdentity(dbPath, syntheticIdentity).username, syntheticIdentity.webUsername);
  const trackingNumber = '9900000000000001';
  fs.writeFileSync(path.join(dataDir, 'claims.csv'), [
    'Tracking PIN,Destination Postal Code,Expected Delivery Date,Original Delivery Standard Date,Actual Delivery Date,Reference #,Service Code,Status,Eligibility Reason',
    `${trackingNumber},K1A0B1,2026-07-15,2026-07-15,2026-07-18,SYNTHETIC-REFERENCE,DOM.EP,LATE CANDIDATE,Synthetic late delivery`
  ].join('\n') + '\n', { mode: 0o600 });
  const trackingRunId = claimDb.startRun(dbPath, 'tracking', { synthetic: true });
  const classificationInput = {
    trackingNumber,
    referenceNumber: 'SYNTHETIC-REFERENCE',
    destinationPostalCode: 'K1A0B1',
    destinationProvince: 'ON',
    serviceCode: 'DOM.EP',
    originalExpectedDeliveryDate: '2026-07-15',
    expectedDeliveryDate: '2026-07-15',
    firstAttemptDate: '2026-07-16',
    actualDeliveryDate: '2026-07-18',
    exclusionSignals: [],
    conflictCodes: [],
    normalizedEvents: []
  };
  const classification = classifyEligibility(classificationInput, {
    asOf: '2026-07-20',
    classificationTimestamp: '2026-07-20T12:00:00.000Z'
  });
  const classificationRecord = claimDb.recordClassification(dbPath, trackingNumber, classification, classificationInput, { runId: trackingRunId });
  const blockedPin = mixed ? '9900000000000002' : trackingNumber;
  if (mixed) {
    const input = { ...classificationInput, trackingNumber: blockedPin };
    const result = classifyEligibility(input, { asOf: '2026-07-20', classificationTimestamp: '2026-07-20T12:00:00.000Z' });
    claimDb.recordClassification(dbPath, blockedPin, result, input, { runId: trackingRunId });
  }
  const uncertainPin = early && mixed ? '9900000000000003' : '';
  if (uncertainPin) {
    const input = { ...classificationInput, trackingNumber: uncertainPin };
    const result = classifyEligibility(input, { asOf: '2026-07-20', classificationTimestamp: '2026-07-20T12:00:00.000Z' });
    claimDb.recordClassification(dbPath, uncertainPin, result, input, { runId: trackingRunId });
  }
  const total = (mixed ? 2 : 1) + Number(Boolean(uncertainPin));
  const blockedCount = 1 + Number(Boolean(uncertainPin));
  claimDb.finishRun(dbPath, trackingRunId, 'complete', { total, success: total }, { synthetic: true });
  const preview = require('../lib/step3-queue-service').previewCandidates(dbPath);
  assert(preview.items.some(item => item.recordId === classificationRecord.id));
  assert.equal(preview.items.length, total);
  const selectedClassificationRecords = preview.items.map(({ recordId, evidenceHash, submissionDataHash }) => ({ recordId, evidenceHash, submissionDataHash }));

  const portal = createMockPortal({ defaultScenario: 'text-verification' });
  phase('starting mock portal');
  const origin = await withTimeout(portal.start(), 'Mock portal startup', 10000);
  let application;
  try {
    phase('launching Electron');
    application = await withTimeout(electron.launch({
      args: [root],
      cwd: root,
      env: {
        ...process.env,
        NODE_ENV: 'test',
        CPCR_TEST_USER_DATA: userData,
        XDG_CONFIG_HOME: path.join(userData, 'xdg-config'),
        XDG_CACHE_HOME: path.join(userData, 'xdg-cache'),
        MOCK_PORTAL_ORIGIN: origin
      }
    }), 'Electron launch', 60000);
    phase('waiting for first window');
    const window = await withTimeout(application.firstWindow(), 'First Electron window', 30000);
    phase('waiting for renderer DOM');
    await withTimeout(
      window.waitForLoadState('domcontentloaded'),
      'Renderer DOM content loaded',
      30000
    );
    phase('installing non-interfering main-process event probes');
    const probePath = path.join(userData, 'step3-test-probe.jsonl');
    fs.writeFileSync(probePath, '', { mode: 0o600 });
    await withTimeout(application.evaluate(({ BrowserWindow }, file) => {
      const fs = process.getBuiltinModule('fs');
      const contents = BrowserWindow.getAllWindows()[0].webContents;
      const send = contents.send.bind(contents);

      // Preload subscriptions intentionally have a single owner. Observe the
      // actual messages before forwarding them to the unmodified renderer.
      contents.send = (channel, payload, ...rest) => {
        if (channel === 'event' && payload?.stage === 'submit') fs.appendFileSync(file, JSON.stringify({ collection: 'events', payload: payload.event }) + '\n');
        if (channel === 'run') fs.appendFileSync(file, JSON.stringify({ collection: 'runs', payload }) + '\n');
        return send(channel, payload, ...rest);
      };
    }, probePath), 'Main-process event probe installation', 15000);

    phase('validating hidden browser rejection');
    const hiddenStart = await withTimeout(window.evaluate(selection => window.cpApp.runSubmit({
      webUsername: 'synthetic-user', webPassword: 'synthetic-password', rememberSettings: false,
      claimStreetNumber: '1', claimStreetName: 'Example Street', claimCity: 'Ottawa', claimProvince: 'ON',
      claimPostalCode: 'K1A0B1', claimContactName: 'Synthetic Operator', claimContactEmail: 'operator@example.invalid',
      selectedClassificationRecords: selection, expectedClaimCount: selection.length, afterSubmitMs: 5000
    }), selectedClassificationRecords), 'Hidden-slot submission rejection', 45000);
    assert.strictEqual(hiddenStart.ok, false, 'submission must not start while the browser slot cannot be displayed');
    assert.strictEqual(hiddenStart.code, 'BROWSER_VISIBILITY_REQUIRED');
    assert.strictEqual(portal.stats().requests, 0, 'visibility watchdog failure must occur before portal navigation');

    phase('activating Step 3 browser slot');
    await withTimeout(window.evaluate(() => {
      window.activateTab('step3');
      document.getElementById('builtinBrowserSlot').scrollIntoView({ block: 'center' });
    }), 'Step 3 browser-slot activation', 15000);

    if (early) {
      fs.writeFileSync(path.join(dataDir, 'claim-run-summary.json'), JSON.stringify([{ trackingNumber: 'PREVIOUS-RUN', status: 'submitted' }]));
      // Inject only into the disposable private worker inputs, after the main
      // process has finalized the reviewed snapshot but before spawn.
      await application.evaluate((_electron, args) => {
        const requireApp = process.getBuiltinModule('module').createRequire(args.root + '/main.js');
        const fs = requireApp('node:fs');
        const workers = requireApp('./lib/runtime-workers');
        const database = requireApp('./lib/claim-database');
        const spawn = workers.spawnResolvedWorker;
        workers.spawnResolvedWorker = (resolution, options) => {
          if (options.env?.QUEUE_SNAPSHOT_PATH) {
            const file = options.env.CLAIMS_CSV;
            const original = fs.readFileSync(file, 'utf8');
            const changed = original.replace(args.blockedPin + ',SYNTHETIC-REFERENCE,', args.blockedPin + ',,');
            if (original === changed) throw new Error('Synthetic CSV mutation did not match the selected row');
            fs.writeFileSync(file, changed);
            if (args.uncertainPin) {
              const id = database.beginClaimAttempt(args.dbPath, { trackingNumber: args.uncertainPin });
              database.markFinalActionPending(args.dbPath, id);
            }
          }
          return spawn(resolution, options);
        };
      }, { root, dbPath, blockedPin, uncertainPin });
    }

    phase('starting executable synthetic submission');
    const started = await withTimeout(window.evaluate(selection => window.cpApp.runSubmit({
      webUsername: 'synthetic-user',
      webPassword: 'synthetic-password',
      rememberSettings: false,
      claimStreetNumber: '1',
      claimStreetName: 'Example Street',
      claimCity: 'Ottawa',
      claimProvince: 'ON',
      claimPostalCode: 'K1A0B1',
      claimContactName: 'Synthetic Operator',
      claimContactEmail: 'operator@example.invalid',
      selectedClassificationRecords: selection,
      expectedClaimCount: selection.length,
      afterSubmitMs: 5000
    }), selectedClassificationRecords), 'Executable synthetic submission start', 60000);
    if (!started.ok) {
      const measurement = await window.evaluate(async () => ({ active: document.getElementById('step3').hidden === false,
        rect: document.getElementById('builtinBrowserSlot').getBoundingClientRect().toJSON(),
        viewport: { width: window.innerWidth, height: window.innerHeight }, visibility: document.visibilityState,
        target: await window.cpApp.builtinBrowserTargetState() }));
      throw new Error(`Mock submission did not start: ${JSON.stringify({ started, measurement, portal: portal.stats() })}`);
    }

    if (!early || mixed) {
    phase('waiting for manual verification event');
    try {
      await waitForProbe(probePath, 'events', 'manual_verification_required', 60000);
    } catch (_error) {
      const debug = { ...readProbe(probePath), target: await window.evaluate(() => window.cpApp.builtinBrowserTargetState()) };
      const embedded = await application.evaluate(({ webContents }) => webContents.getAllWebContents()
        .filter(contents => contents.getType() !== 'window')
        .map(contents => ({ type: contents.getType(), url: contents.getURL(), title: contents.getTitle() })));
      throw new Error(`Manual verification event timed out: ${JSON.stringify({ debug, embedded, portal: portal.stats() })}`);
    }
    phase('waiting for verification browser display readiness');
    await window.waitForFunction(async () => {
      const state = await window.cpApp.builtinBrowserTargetState();
      const placeholder = document.querySelector('#builtinBrowserSlot .browser-slot-placeholder');
      const status = document.getElementById('builtinBrowserStatus')?.textContent || '';
      const slot = document.getElementById('builtinBrowserSlot')?.getBoundingClientRect();
      return Boolean(
        state?.attached &&
        state?.visible &&
        state?.bounds?.width > 0 &&
        state?.bounds?.height > 0 &&
        placeholder?.hidden &&
        slot &&
        slot.top < window.innerHeight &&
        /Manual verification required|Browser ready|Loading Canada Post|Waiting for manual action|Canada Post loaded/.test(status)
      );
    }, null, { timeout: 30000, polling: 100 });

    phase('validating stable verification browser');
    const verificationDisplay = await withTimeout(window.evaluate(async () => ({
      state: await window.cpApp.builtinBrowserTargetState(),
      placeholderHidden: document.querySelector('#builtinBrowserSlot .browser-slot-placeholder').hidden,
      status: document.getElementById('builtinBrowserStatus').textContent,
      slot: document.getElementById('builtinBrowserSlot').getBoundingClientRect().toJSON()
    })), 'Verification browser display read', 15000);
    process.stdout.write(
      `[step3-e2e] verification display ${JSON.stringify(verificationDisplay)}\n`
    );
    const targetState = verificationDisplay.state;
    assert.strictEqual(targetState.attached, true, 'manual verification target was not attached');
    assert.strictEqual(targetState.visible, true, 'manual verification target was not visible');
    assert(targetState.bounds.width > 0 && targetState.bounds.height > 0, 'manual verification target had empty bounds');
    assert.strictEqual(verificationDisplay.placeholderHidden, true, 'placeholder covered the visible native browser');
    assert.match(
      verificationDisplay.status,
      /Manual verification required|Browser ready|Loading Canada Post|Waiting for manual action|Canada Post loaded/
    );
    assert(verificationDisplay.slot.top < await window.evaluate(() => window.innerHeight));

    phase('validating synthetic verification page contents');
    const mockPage = await withTimeout(application.evaluate(({ webContents }, expectedOrigin) => {
      const target = webContents.getAllWebContents().find(contents => contents.getURL().startsWith(expectedOrigin));
      if (!target) return { found: false };
      const bounds = target.getOwnerBrowserWindow ? target.getOwnerBrowserWindow()?.getContentBounds?.() : null;
      return target.executeJavaScript(`({
        title: document.title,
        text: document.body.innerText,
        buttonVisible: Boolean(document.getElementById('complete_verification')?.getBoundingClientRect().height)
      })`, true).then(value => ({ found: true, ...value, ownerBounds: bounds }));
    }, origin), 'Synthetic verification page inspection', 30000);
    assert.strictEqual(mockPage.found, true);
    assert.match(mockPage.title, /Text verification/);
    assert.match(mockPage.text, /Verification code required/);
    assert.strictEqual(mockPage.buttonVisible, true, 'mock verification page was loaded but not visibly laid out');

    // The reviewed snapshot and worker already exist. Change only the
    // authoritative DB form while the worker is waiting on local verification.
    if (!early) claimDb.withDatabase(dbPath, connection => connection.prepare('UPDATE shipments SET reference_number=? WHERE tracking_number=?').run('UNREVIEWED', blockedPin));
    phase('completing synthetic verification');
    await withTimeout(application.evaluate(async ({ webContents }, expectedOrigin) => {
      const target = webContents.getAllWebContents().find(contents => contents.getURL().startsWith(expectedOrigin));
      if (!target) throw new Error('Synthetic verification target disappeared.');
      await target.executeJavaScript("document.getElementById('complete_verification').click(); true", true);
    }, origin), 'Synthetic verification completion', 30000);

    }

    phase('waiting for synthetic submission completion');
    await waitForProbe(probePath, 'events', 'submit_complete', 90000);
    const expectedStatus = mixed ? 'complete_with_warnings' : 'blocked';
    await waitForProbe(probePath, 'runs', expectedStatus, 30000, uncertainPin ? 'event.submit.blockedCombinedInstruction' : 'event.submit.blockedInstruction');
    await window.waitForFunction(args => document.getElementById('step3OutcomeCounts').textContent.includes('Blocked: ' + args.count) &&
      document.getElementById('step3RunStatus').textContent === args.status &&
      (args.history ? /reconcile in History: 1/.test(document.getElementById('step3CurrentAction').textContent)
        : /Blocked \(refresh and review\): 1/.test(document.getElementById('step3CurrentAction').textContent)),
    { count: blockedCount, status: mixed ? 'Warnings' : 'Blocked', history: Boolean(uncertainPin) }, { timeout: 15000 });
    const probe = readProbe(probePath);
    /* global operations */
    const ui = await window.evaluate(() => ({
      counts: document.getElementById('step3OutcomeCounts').textContent,
      runStatus: document.getElementById('step3RunStatus').textContent,
      runAction: document.getElementById('step3CurrentAction').textContent,
      logHeight: document.getElementById('step3Log').clientHeight,
      needsReview: operations.needsReview.map(item => ({ tracking: item.tracking, kind: item.kind, issue: item.issue }))
    }));
    const result = {
      ...ui,
      complete: probe.events.find(event => event?.type === 'submit_complete'),
      claim: probe.events.find(event => event?.type === 'claim_submitted'),
      errors: probe.events.filter(event => event?.type === 'error' || event?.type === 'claim_error'),
      runs: probe.runs,
      blocked: probe.events.find(event => event?.type === 'claim_revalidation_blocked' && event.trackingNumber === blockedPin),
      blocks: probe.events.filter(event => event?.type === 'claim_revalidation_blocked')
    };
    assert.strictEqual(result.complete.total, total, JSON.stringify(result));
    assert.strictEqual(result.complete.succeeded, mixed ? 1 : 0);
    assert.strictEqual(result.complete.blocked, blockedCount);
    assert.strictEqual(result.complete.unknown, 0);
    assert.equal(result.blocked.trackingNumber, blockedPin);
    assert.equal(result.blocked.reason, early ? 'STEP3_REFERENCE_INVALID' : 'STEP3_FORM_CHANGED');
    assert.equal(result.blocks.length, blockedCount);
    assert(result.counts.includes('Blocked: ' + blockedCount));
    assert.match(result.runStatus, mixed ? /Warnings/ : /Blocked/);
    if (uncertainPin) assert.match(result.runAction, /reconcile in History: 1/);
    else assert.match(result.runAction, /Blocked \(refresh and review\): 1/);
    assert(result.logHeight > 0, 'warning summary must leave the bounded live log visible');
    assert(result.needsReview.some(item => item.tracking === blockedPin && item.kind === 'blocked' && /Refresh the queue/i.test(item.issue)));
    const persisted = claimDb.latestRunByType(dbPath, 'submission');
    assert.equal(persisted.status, expectedStatus);
    assert.equal(persisted.total_items, total);
    assert.equal(persisted.success_count, mixed ? 1 : 0);
    assert.equal(persisted.warning_count, blockedCount);
    assert.equal(persisted.failure_count, 0);
    const saved = JSON.parse(fs.readFileSync(result.complete.summaryPath, 'utf8'));
    assert.equal(saved.length, total);
    assert(saved.some(item => item.status === 'blocked' && item.trackingNumber === blockedPin && item.errorCode === (early ? 'STEP3_REFERENCE_INVALID' : 'STEP3_FORM_CHANGED')));
    assert.equal(claimDb.latestAttemptState(dbPath, blockedPin), null);
    if (early) {
      assert.equal(new Set(saved.map(item => item.trackingNumber)).size, total);
      assert(!saved.some(item => item.trackingNumber === 'PREVIOUS-RUN'));
      const archive = fs.readdirSync(dataDir).find(name => /^claim-run-summary-.*\.json$/.test(name));
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dataDir, archive), 'utf8')), saved);
      if (uncertainPin) {
        assert(result.blocks.some(item => item.trackingNumber === uncertainPin && item.errorCode === 'STEP3_UNRESOLVED_ATTEMPT' && item.blockInstruction === 'reconcile'));
        assert(result.needsReview.some(item => item.tracking === uncertainPin && /reconcile/i.test(item.issue)));
        assert.equal(claimDb.latestAttemptState(dbPath, uncertainPin).status, 'unknown');
        assert.equal(claimDb.listClaimHistory(dbPath).filter(item => item.trackingNumber === uncertainPin && item.attemptNumber > 0).length, 1);
      }
    }
    assert.strictEqual(result.complete.failed, 0);
    assert.equal(Boolean(result.claim), mixed, 'unexpected mock submission');
    assert.strictEqual(result.errors.length, 0, JSON.stringify(result.errors));

    const stats = portal.stats();
    if (early && !mixed) assert.equal(stats.requests, 0, 'entirely blocked selection must make no portal requests');
    if (mixed) {
      assert(stats.claimStages.receiver >= 1);
      assert(stats.claimStages.reference >= 1);
      assert(stats.claimStages.sender >= 1);
      assert(Number(stats.claimStages.review || 0) >= 1, 'mock review stage was not reached');
      assert(stats.finalReviewVisits >= 1, 'mock final review was not reached');
    } else assert.equal(Number(stats.claimStages.receiver || 0), 0);
    assert.strictEqual(stats.submittedClaims, mixed ? 1 : 0, 'blocked claim must not be submitted');

    phase('validating history and diagnostics');
    const history = claimDb.listClaimHistory(dbPath, { status: 'submitted' });
    assert.strictEqual(history.length, mixed ? 1 : 0);
    if (!early || mixed) {
    const diagnosticRoot = path.join(userData, 'logs', 'step3-runs');
    const latest = fs.readdirSync(diagnosticRoot).sort().at(-1);
    const runDirectory = path.join(diagnosticRoot, latest);
    const electronDiagnostics = fs.readFileSync(path.join(runDirectory, 'electron-browser.jsonl'), 'utf8');
    const timeline = fs.readFileSync(path.join(runDirectory, 'timeline.jsonl'), 'utf8');
    for (const expected of [
      'browser-visibility-measurement', 'worker-browser-display-ready',
      'manual-verification-detected', 'verification-browser-display-ready'
    ]) assert(electronDiagnostics.includes(expected), `missing visibility diagnostic ${expected}`);
    // Windows may attach the native view before the active run diagnostic directory
    // is selected. The live state assertions above prove attachment; require either
    // the attachment transition or the subsequent visible-view diagnostic here.
    assert(
      electronDiagnostics.includes('browser-child-view-attached') || electronDiagnostics.includes('browser-view-visible'),
      'missing native browser attachment/visibility diagnostic'
    );
    assert(timeline.includes('manual-verification-display-ready'));
    const diagnosticText = `${electronDiagnostics}\n${timeline}`;
    for (const forbidden of ['synthetic-password', 'operator@example.invalid', 'Example Street']) {
      assert(!diagnosticText.includes(forbidden), `diagnostics exposed sensitive fixture value ${forbidden}`);
    }

    }
    phase('assertions complete');
    process.stdout.write('Step 3 visible mock verification and synthetic live submission passed.\n');
  } catch (error) {
    error.step3Phase = currentPhase;
    throw error;
  } finally {
    phase('cleanup');
    if (application) {
      try {
        await withTimeout(application.close(), 'Electron application close', 15000);
      } catch (error) {
        process.stderr.write(`[step3-e2e] graceful Electron close failed: ${error.message}\n`);
        forceKillApplication(application);
        await delay(1000);
      }
    }
    await portal.close({ timeoutMs: 5000 }).catch(error => {
      process.stderr.write(`[step3-e2e] mock portal cleanup warning: ${error.message}\n`);
    });
    await removeDirectoryWithRetries(userData);
  }
}

(async () => { await runScenario(true); await runScenario(false); await runScenario(false, true); await runScenario(true, true); })().then(() => {
  clearTimeout(watchdog);
}).catch(error => {
  clearTimeout(watchdog);
  process.stderr.write(
    `[step3-e2e] failed during ${error.step3Phase || currentPhase}: ${error.stack || error.message}\n`
  );
  process.exit(1);
});
