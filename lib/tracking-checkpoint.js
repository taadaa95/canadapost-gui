'use strict';

const fs = require('fs');
const path = require('path');
const { sha256Canonical } = require('./canonical-json');
const { validateTrackingStagingItem } = require('./tracking-run-staging');
const { TRACKING_PARSER_VERSION } = require('./tracking-json');
const { policy } = require('./policy-engine');

class TrackingCheckpoint {
  constructor(filePath, binding) {
    this.filePath = filePath;
    this.binding = sha256Canonical({
      ...binding,
      parser: TRACKING_PARSER_VERSION,
      classification: policy.dataVersion,
    });
    this.items = {};
    if (!fs.existsSync(filePath)) return;
    const stored = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const { checksum, ...body } = stored;
    if (checksum !== sha256Canonical(body))
      throw new Error(
        'Tracking checkpoint integrity check failed. Discard incomplete work explicitly before retrying.',
      );
    if (body.version !== 2 || body.binding !== this.binding) return; // Different input/account/parser: no reuse.
    for (const [pin, entry] of Object.entries(body.items || {})) {
      validateTrackingStagingItem(entry.item, 'checkpoint');
      if (entry.item.pin !== pin) throw new Error('Tracking checkpoint identity mismatch.');
      if (entry.semantics?.passed !== true)
        throw new Error('Tracking checkpoint contains unverified evidence.');
    }
    if (!body.items || typeof body.items !== 'object' || Array.isArray(body.items)) throw new Error('Tracking checkpoint items are invalid.');
    this.items = body.items;
  }
  get(pin) {
    const entry = this.items[pin];
    // Resume recent work only; old unfinished runs need fresh tracking evidence.
    return entry && isRecent(entry.savedAt)
      ? entry
      : null;
  }
  save(item, semantics, retrievedAt) {
    // A rewrite without new retrieval evidence must not extend freshness.
    const original = retrievedAt ?? this.items[item.pin]?.savedAt ?? new Date().toISOString();
    validateTrackingStagingItem(item, 'checkpoint-save');
    if (semantics?.passed !== true || !isRecent(original)) return;
    this.items[item.pin] = {
      item,
      semantics,
      savedAt: original,
    };
    const body = { version: 2, binding: this.binding, items: this.items };
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${this.filePath}.tmp`;
    const fd = fs.openSync(temporary, 'w', 0o600);
    try {
      fs.writeFileSync(
        fd,
        JSON.stringify({ ...body, checksum: sha256Canonical(body) }),
      );
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(temporary, this.filePath);
  }
  clear() {
    fs.rmSync(this.filePath, { force: true });
  }
}
function isRecent(value, now = Date.now()) {
  const timestamp = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(timestamp) && timestamp <= now && now - timestamp < 86400000;
}

// A scheduled audit should not be blocked forever by an expired/corrupt file.
// A compatible recent interrupted checkpoint still requires deliberate resume.
function hasUsableCheckpoint(filePath) {
  if (!fs.existsSync(filePath)) return false;
  try {
    const { checksum, ...body } = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (body.version !== 2 || checksum !== sha256Canonical(body)) return false;
    if (!body.items || typeof body.items !== 'object' || Array.isArray(body.items)) return false;
    let recent = false;
    for (const [pin, entry] of Object.entries(body.items)) {
      validateTrackingStagingItem(entry.item, 'checkpoint');
      if (entry.item.pin !== pin || entry.semantics?.passed !== true) return false;
      recent ||= isRecent(entry.savedAt);
    }
    return recent;
  } catch (_) { return false; }
}
module.exports = { TrackingCheckpoint, hasUsableCheckpoint };
