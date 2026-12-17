'use strict';

// Shared by backup/restore, retention and privacy deletion. Global and CAPTCHA
// artifacts can exist without an attempt row (e.g. a crash during navigation).
function isClaimEvidenceFile(name) {
  return typeof name === 'string' && /^claim-(?:error|error-global|already-submitted|submitted|rejected|captcha|dry-run)-row-[^/\\]+\.(?:png|txt)$/i.test(name);
}

module.exports = { isClaimEvidenceFile };
