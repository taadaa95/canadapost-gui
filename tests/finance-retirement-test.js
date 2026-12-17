'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ownership, createFocusedRegistrar } = require('../main/ipc');
const read = (name) => fs.readFileSync(path.join(__dirname, '..', name), 'utf8');
const html = read('index.html');
assert.doesNotMatch(html, /financePanel|financeOutcomePanel|financeRecord|financialSummary|renderer\/finances\.js|data-i18n="finance\./);
assert.doesNotMatch(read('renderer.js'), /financialOutcomeEligible|finance:select-claim/);
assert.doesNotMatch(read('preload.js'), /finance:|recordFinancialOutcome|exportFinancialReport|financialSummary/);
assert.doesNotMatch(read('main.js'), /registerProductServices|finance:(?:get|record|export)/);
assert.doesNotMatch(read('lib/ipc-contracts.js'), /finance:(?:get|record|export)/);
const register = createFocusedRegistrar({ handle() {} });
for (const channel of ['finance:get', 'finance:record', 'finance:export']) {
  assert(!ownership.has(channel));
  assert.throws(() => register(channel, () => {}), /no focused module owner/);
}
for (const channel of ['history:list', 'history:export', 'reconciliation:update', 'schedules:get', 'schedules:save']) {
  assert(ownership.has(channel));
}
for (const id of ['historySearch', 'historySort', 'historyStatusFilter', 'historyMore', 'schedulePanel', 'backupCadence']) {
  assert(html.includes(`id="${id}"`));
}
assert.doesNotMatch(read('lib/claim-database.js'), /financial_outcome_eligible|financialOutcomeEligible/);
assert.match(read('lib/database-migrations.js'), /SCHEMA_VERSION\s*=\s*10/);
assert.match(read('lib/database-migrations.js'), /claim_outcomes/);
assert.match(read('lib/privacy-deletion.js'), /claim_outcomes/);
console.log('Financial UI and IPC retired; History, schedules, schema 10 and privacy support retained.');
