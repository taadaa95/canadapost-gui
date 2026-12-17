'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');
const db = require('../lib/claim-database');
const { selectBusinessProfile } = require('../lib/business-profile-path');
const { preserveOriginalStandards } = require('../lib/original-standards');
const { reusableTerminal } = require('../lib/terminal-tracking-cache');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cpcr-integration-'));
async function main() {
  const calls = [];
  let interrupt = true;
  const file = path.join(root, 'app.sqlite');
  const stop = path.join(root, 'stop');
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'POST') {
      res.end(
        JSON.stringify({
          token_type: 'Bearer',
          access_token: 'synthetic-token',
          expires_in: 3600,
          scope: 'merchant',
        }),
      );
      return;
    }
    const pin = decodeURIComponent(req.url.match(/pins\/([^/]+)/)?.[1] || '');
    calls.push(pin);
    if (interrupt && pin === 'SYNTHETIC00B') {
      fs.writeFileSync(stop, 'stop');
      res.destroy();
      return;
    }
    res.end(
      JSON.stringify({
        pin,
        activeExists: true,
        archiveExists: false,
        signatureImageExists: false,
        suppressSignature: false,
        expectedDeliveryDate: '2026-06-05',
        serviceName: 'Xpresspost',
        significantEvents: [
          {
            eventIdentifier: '1496',
            eventDescription: 'Delivered',
            eventDate: '2026-06-10',
            eventTime: '10:00:00',
            eventTimeZone: 'EDT',
          },
        ],
      }),
    );
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    fs.writeFileSync(
      path.join(root, 'tracking.csv'),
      'Tracking PIN,Shipment Date,Destination Province\nSYNTHETIC00A,2026-06-01,ON\nSYNTHETIC00B,2026-06-01,ON\n',
    );
    async function run() {
      const id = db.startRun(file, 'tracking');
      const child = spawn(
        process.execPath,
        [path.resolve(__dirname, '../scripts/get-tracking.js')],
        {
          env: {
            ...process.env,
            NODE_ENV: 'test',
            DATA_DIR: root,
            DATABASE_PATH: file,
            TRACKING_RUN_ID: String(id),
            STOP_FILE: stop,
            PROFILE_ACCOUNT_ID: '0001234567',
            CANADAPOST_API_ENVIRONMENT: 'test',
            CANADAPOST_SECRETS_STDIN: '1',
            CANADAPOST_MOCK_BASE_URL: `http://127.0.0.1:${server.address().port}`,
            TRACKING_RATE_LIMIT_DISABLE_WAIT: '1',
          },
          stdio: ['pipe', 'pipe', 'pipe'],
        },
      );
      child.stdin.end(
        JSON.stringify({
          clientId: 'synthetic',
          clientSecret: 'synthetic-secret',
          environment: 'test',
        }),
      );
      let output = '';
      let errors = '';
      child.stdout.on('data', (chunk) => (output += chunk));
      child.stderr.on('data', (chunk) => (errors += chunk));
      const code = await new Promise((resolve, reject) => {
        child.on('error', reject);
        child.on('close', resolve);
      });
      const events = output
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      const summary = events.find(
        (event) => event.type === 'tracking_complete',
      );
      db.finishRun(file, id, summary?.statePromoted ? 'complete' : 'stopped', {
        total: summary?.total || 2,
      });
      return { code, summary, events, errors };
    }
    const first = await run();
    assert(!first.summary?.statePromoted);
    assert.equal(
      db.currentClassification(file, 'SYNTHETIC00A'),
      null,
      'incomplete work cannot become authoritative',
    );
    assert(
      fs.existsSync(path.join(root, 'tracking-checkpoint.json')),
      JSON.stringify(first),
    );
    const checkpoint = JSON.parse(
      fs.readFileSync(path.join(root, 'tracking-checkpoint.json')),
    );
    assert(checkpoint.items['SYNTHETIC00A']);
    interrupt = false;
    fs.rmSync(stop, { force: true });
    const second = await run();
    assert.equal(second.code, 0, JSON.stringify(second));
    assert.equal(second.summary.statePromoted, true);
    assert.equal(
      calls.filter((pin) => pin === 'SYNTHETIC00A').length,
      1,
      'resume preserves completed API work',
    );
    assert.equal(
      db.currentClassification(file, 'SYNTHETIC00A').classification,
      'LATE_CANDIDATE',
    );
    assert(!fs.existsSync(path.join(root, 'tracking-checkpoint.json')));
    const row = {
      'Tracking PIN': 'SYNTHETIC00A',
      'Shipment Date': '2026-06-01',
      'Destination Province': 'ON',
    };
    assert(
      reusableTerminal(file, row),
      'validated delivered late evidence is reusable',
    );
    assert.equal(
      reusableTerminal(file, { ...row, 'Shipment Date': '2026-06-02' }),
      null,
      'different shipment identity cannot reuse tracking',
    );
    assert.equal(
      preserveOriginalStandards(file, [row])[0][
        'Original Delivery Standard Date'
      ],
      '2026-06-05',
    );
    const before = calls.length;
    const third = await run();
    assert.equal(third.code, 0, JSON.stringify(third));
    assert.equal(
      calls.length,
      before,
      'terminal shipments require no repeated tracking request',
    );
    assert.equal(third.summary.eligibleLateCount, 2);
    const queue = require('../lib/step3-queue-service');
    const csv = path.join(root, 'tracking.csv');
    const writeRows = rows => fs.writeFileSync(csv, 'Tracking PIN,Shipment Date,Destination Province,Reference #,Destination Postal Code\n' +
      rows.map(([pin, ref, postal]) => [pin, '2026-06-01', 'ON', ref, postal].join(',')).join('\n') + '\n');
    const A = 'SYNTHETIC00A', B = 'SYNTHETIC00B', C = 'SYNTHETIC00C';
    writeRows([[A, 'INV-A', 'H2Z1E8'], [B, 'INV-B', 'H2Z1E8'], [C, 'INV-C', 'H2Z1E8']]);
    assert.equal((await run()).code, 0);
    assert.equal(queue.previewCandidates(file).count, 3, 'fresh form fields on previously cached deliveries must be authoritative');
    writeRows([[A, '', 'H2Z1E8'], [B, 'INV-B2', ''], [C, '', '']]);
    assert.equal((await run()).code, 0);
    const invalid = queue.previewCandidates(file);
    assert.equal(invalid.count, 0, 'blank fresh form fields must clear stale values');
    assert.equal(invalid.invalidItems.length, 3, JSON.stringify(invalid));
    assert(invalid.invalidItems.every(item => item.submissionIssueCodes.length));
    writeRows([[A, 'INV-A2', 'H1A1A1'], [B, 'INV-B2', 'H1A1A1'], [C, 'INV-C2', 'H1A1A1']]);
    assert.equal((await run()).code, 0);
    const corrected = queue.previewCandidates(file);
    assert.equal(corrected.count, 3);
    assert(corrected.items.every(item => item.postalCode === 'H1A1A1' && item.referenceNumber.endsWith('2')));
    assert(corrected.items.every(item => item.originalExpectedDeliveryDate === '2026-06-05'));
    const incomplete = db.startRun(file, 'tracking');
    const old = db.currentClassification(file, 'SYNTHETIC00A');
    const badInput = {
      ...JSON.parse(old.input_json),
      originalExpectedDeliveryDate: '',
      expectedDeliveryDate: '',
    };
    db.recordClassification(
      file,
      'SYNTHETIC00A',
      require('../lib/policy-engine').classifyEligibility(badInput),
      badInput,
      { runId: incomplete },
    );
    db.finishRun(file, incomplete, 'failed');
    assert.equal(
      preserveOriginalStandards(file, [row])[0][
        'Original Delivery Standard Date'
      ],
      '2026-06-05',
      'an incomplete pointer cannot erase verified original evidence',
    );
    assert(
      require('../lib/tracking-workload')
        .loadCarryForwardRows(file)
        .some((item) => item['Tracking PIN'] === 'SYNTHETIC00A'),
      'incomplete promotion cannot hide an older outstanding candidate',
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  // Model the schema-8 predecessor without any product-pass tables.
  const migration = path.join(root, 'schema8.sqlite');
  db.upsertShipment(migration, { trackingNumber: 'SYN-LEGACY' });
  const raw = new DatabaseSync(migration);
  raw.exec(
    'DROP TABLE tracking_cache; DROP TABLE claim_outcomes; PRAGMA user_version=8;',
  );
  raw.close();
  await db.initializeDatabase(migration);
  assert(db.integrityCheck(migration).ok);
  assert.equal(
    db.withDatabase(
      migration,
      (c) => c.prepare('SELECT COUNT(*) AS n FROM shipments').get().n,
    ),
    1,
  );
  assert.equal(
    db.withDatabase(
      migration,
      (c) =>
        c
          .prepare(
            "SELECT COUNT(*) AS n FROM app_metadata WHERE key='business_profile_v1'",
          )
          .get().n,
    ),
    0,
    'migration cannot silently assign legacy records',
  );
  // Pagination and reconciliation share the same filtered count.
  for (let index = 0; index < 105; index++) {
    const id = db.beginClaimAttempt(migration, {
      trackingNumber: `SYN-PAGE-${String(index).padStart(3, '0')}`,
    });
    db.completeClaimAttempt(migration, id, {
      status: 'submitted',
      confirmationNumber: `CONF-${index}`,
    });
  }
  const page = db.listClaimHistory(migration, {
    latestOnly: true,
    limit: 100,
    withSummary: true,
    sort: 'oldest',
  });
  assert.equal(page.items.length, 100);
  assert.equal(page.summary.historyRecords, 105);
  assert.equal(
    db.listClaimHistory(migration, {
      latestOnly: true,
      limit: 100,
      offset: 100,
    }).length,
    5,
  );
  assert.equal(
    db.listClaimHistory(migration, { latestOnly: true, search: 'CONF-104' })
      .length,
    1,
  );
  const uncertain = db.beginClaimAttempt(migration, {
    trackingNumber: 'SYN-UNCERTAIN',
  });
  db.completeClaimAttempt(migration, uncertain, { status: 'unknown' });
  assert.throws(
    () => db.reconcileAttempt(migration, uncertain, 'retry'),
    /VERIFICATION/,
  );
  assert.throws(
    () =>
      db.reconcileAttempt(
        migration,
        uncertain,
        'retry',
        'Verified synthetic evidence',
        '',
        { verified: true },
      ),
    /NO_SUBMISSION/,
  );
  db.reconcileAttempt(
    migration,
    uncertain,
    'submitted',
    'Verified synthetic ticket',
    'CONF-VERIFIED',
    { verified: true },
  );
  assert.equal(
    db.listClaimHistory(migration, { search: 'CONF-VERIFIED' })[0].status,
    'submitted_manual',
  );
  // Profile selection routes both Chromium sessions and app data before startup.
  const routes = { userData: path.join(root, 'default') };
  const app = {
    getPath: (name) => routes[name],
    setPath: (name, value) => (routes[name] = value),
    setAppLogsPath: (value) => (routes.logs = value),
  };
  const selected = selectBusinessProfile(app, {
    CANADA_POST_CLAIM_RUNNER_BUSINESS_PROFILE: 'synthetic-business',
  });
  assert.equal(routes.sessionData, selected.root);
  assert.equal(routes.userData, selected.root);
  assert(routes.cache.startsWith(selected.root));
  assert.throws(
    () =>
      selectBusinessProfile(app, {
        CANADA_POST_CLAIM_RUNNER_BUSINESS_PROFILE: '../other',
      }),
    /profile name/,
  );
  console.log(
    'Product integration: loopback stop/resume, immutable promotion, terminal caching, schema 8 migration, pagination, verified resolution and profile paths passed.',
  );
}
main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(root, { recursive: true, force: true }));
