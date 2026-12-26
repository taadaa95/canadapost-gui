'use strict';

const patterns = Object.freeze({
  duplicate: [
    /\b(?:inquiry of this type|inquiry or refund request) already exists(?: for this tracking number)?\b/i,
    /\b(?:we have |we've )?already received a refund request(?: for this package| for this tracking number)?\b/i,
    /\b(?:a |the )?(?:refund request|claim|inquiry) for (?:this package|this tracking number) (?:has already been (?:received|submitted)|already exists)\b/i,
    /\b(?:une demande de remboursement|une demande de service|une réclamation) (?:a déjà été (?:reçue|soumise)|existe déjà) pour (?:ce colis|ce numéro de repérage)\b/i
  ],
  success: [
    /(?:service\s*)?ticket\s*(?:number|#)/i,
    /confirmation\s*(?:number|#)/i,
    /numéro\s+(?:de confirmation|de billet|de demande de service)/i,
    /your\s+(?:service\s*)?ticket\s+(?:has been|was)\s+(?:created|submitted|received)/i,
    /thank you[^.]{0,160}(?:request|ticket|inquiry)[^.]{0,120}(?:submitted|received|created)/i,
    /(?:request|inquiry)[^.]{0,120}(?:has been|was)\s+(?:submitted|received|created)/i,
    /votre (?:demande|réclamation|billet)[^.]{0,80}a été (?:soumise|soumis|reçue|créé)/i
  ],
  failure: [
    /there (?:is|are) (?:an? )?(?:error|errors) on (?:the|this) page/i,
    /(?:unable|not able) to (?:create|submit|process)/i, /(?:cannot|can not|can[’']t|couldn[’']t) (?:create|submit|process)/i,
    /something went wrong/i, /please give us a call/i, /try again later/i,
    /technical (?:error|problem|issue)/i,
    /\b(?:submission|claim|request|ticket|transaction|processing|transmission)\b[^.!?;\n]{0,80}\b(?:failed|unsuccessful|not successful|could not be (?:submitted|created|processed))\b/i,
    /\b(?:failed|unable|could not) to (?:submit|create|process|complete|send)\b/i,
    /\b(?:submission|processing|transaction) (?:failure|error)\b/i,
    /(?:échec|erreur) (?:de |lors de |dans )?(?:la |l[’'])?(?:soumission|transmission|traitement|demande|création|envoi)\b/i,
    /\b(?:soumission|transmission|traitement|demande|réclamation|création|envoi)\b[^.!?;\n]{0,80}(?:a échoué|sans succès|non réussie|infructueux|infructueuse)(?=\s|[.!?;]|$)/i, /une erreur (?:technique|est survenue)/i, /veuillez réessayer plus tard/i
  ],
  rejection: [/\b(?:this|the) (?:shipment|package|claim|request) is not eligible/i, /\b(?:this|the) (?:shipment|package|claim|request) does not qualify/i, /\b(?:ce colis|cet envoi|cette demande) n[’\']est pas admissible/i, /(?:demande|réclamation) a été refusée/i, /request (?:was|has been) (?:declined|rejected)/i, /claim (?:was|has been) (?:declined|rejected)/i]
});

const oneLine = value => String(value || '').replace(/\s+/g, ' ').trim();
const matches = (text, values) => values.some(pattern => pattern.test(text));
// Evaluate the whole surrounding sentence, not just text before the match.
function sentenceContext(source, index, length) {
  const before = source.slice(0, index).split(/[.!?;\n]/).pop();
  const after = source.slice(index + length).match(/^[^.!?;\n]*[.!?;]?/)?.[0] || '';
  return before + source.slice(index, index + length) + after;
}
const nonAssertion = /(?<![\p{L}\p{N}_])(?:have you|has your|did you|do you|can you|how to|avez-vous|est-ce que|comment|if|whether|unless|example|sample|check|verify|enter|provide|specify|previous|prior|historical|history|last (?:request|claim|ticket|inquiry|submission)|last (?:time|month|year|week)|previously|formerly|earlier|past (?:request|claim|ticket|submission)|would|could|might|may|not|never|invalid|incorrect|unavailable|si|exemple|vérifi(?:ez|er)|saisi(?:ssez|r)|entrez|indiquez|précédent(?:e|s|es)?|derni(?:er|ère) (?:demande|réclamation|billet|soumission)|ancien(?:ne|s|nes)?|historique|invalide|incorrect|indisponible|pas|jamais)(?![\p{L}\p{N}_])|n[’']/iu;
function explicitMatches(source, values, allowNegation = false) {
  return values.some(pattern => {
    const matches = source.matchAll(new RegExp(pattern.source, pattern.flags + 'g'));
    for (const match of matches) {
      const context = sentenceContext(source, match.index, match[0].length);
      // A genuine rejection is itself a negative statement. Remove its matched
      // predicate before checking whether the surrounding language negates it.
      const surrounding = allowNegation ? context.replace(match[0], '').replace(/\b(?:and )?(?:was|has been) not submitted\b/gi, '') : context;
      if (!context.includes('?') && !nonAssertion.test(surrounding)) return true;
    }
    return false;
  });
}

// Existing portal fixtures contain numeric and alphanumeric identifiers. Require
// an explicitly labelled token containing a digit, not a guessed provider prefix.
const normalizeTicketId = value => String(value || '').normalize('NFKC').trim().toUpperCase();

function confirmationNumbers(text, { includeContext = true } = {}) {
  const source = String(text || '');
  const pattern = /(?:\b(?:service\s*)?ticket\s*(?:number|#)|\bconfirmation\s*(?:number|#)|\bnuméro\s+(?:de confirmation|de billet|de demande de service))\s*[:#]?\s*([A-Z0-9][A-Z0-9-]{3,})(?![A-Z0-9-])/gi;
  const values = [];
  for (const match of source.matchAll(pattern)) {
    const token = match[1];
    if (!/\d/.test(token) || /^(?:0+|[xX0-]+|(?:test|pending|unknown|placeholder|example|sample|dummy)-?\d*)$/i.test(token)) continue;
    const context = sentenceContext(source, match.index, match[0].length);
    if (includeContext && (context.includes('?') || nonAssertion.test(context) || /\b(?:existing|support|help|instructions|format|existant|aide)\b/i.test(context))) continue;
    if (/[-]$/.test(token) || /[/_]/.test(source[match.index + match[0].length] || '')) continue;
    values.push(token);
  }
  return values.filter((value, index) => values.findIndex(other => normalizeTicketId(other) === normalizeTicketId(value)) === index);
}

function extractConfirmationNumber(text) {
  const values = confirmationNumbers(text);
  return values.length === 1 ? values[0] : '';
}

function classifyAutomationFailure(error, text = '', url = '') {
  const explicitCode = String(error?.code || '');
  const message = String(error?.message || error || 'Unknown automation failure');
  const combined = `${message} ${text}`;
  const explicit = {
    STOP_REQUESTED: ['STOP_REQUESTED', 'unknown'], INCORRECT_CREDENTIALS: ['INCORRECT_CREDENTIALS', 'failed'],
    AUTHENTICATION_NOT_COMPLETED: ['AUTHENTICATION_NOT_COMPLETED', 'unknown'], AUTHENTICATION_EXPIRED: ['AUTHENTICATION_EXPIRED', 'unknown'],
    AUTHENTICATION_VERIFICATION_TIMEOUT: ['AUTHENTICATION_VERIFICATION_TIMEOUT', 'unknown'], CAPTCHA_TIMEOUT: ['CAPTCHA_TIMEOUT', 'unknown'],
    UNEXPECTED_LAYOUT: ['UNEXPECTED_LAYOUT', 'unknown'], CLAIM_FORM_NOT_READY: ['CLAIM_FORM_NOT_READY', 'failed'],
    COUNTRY_SELECTION_FAILED: ['COUNTRY_SELECTION_FAILED', 'failed'], DRY_RUN_SAFETY_BLOCK: ['DRY_RUN_SAFETY_BLOCK', 'unknown'],
    FINAL_ACTION_GUARD: ['FINAL_ACTION_GUARD', 'unknown'], CLAIM_NAVIGATION_CHANGED: ['CLAIM_NAVIGATION_CHANGED', 'failed'],
    CLAIM_NAVIGATION_STALLED: ['CLAIM_NAVIGATION_STALLED', 'failed'], CLAIM_TICKET_LAUNCHER_NOT_FOUND: ['CLAIM_TICKET_LAUNCHER_NOT_FOUND', 'failed']
  };
  if (explicit[explicitCode]) return { errorCode: explicit[explicitCode][0], status: explicit[explicitCode][1] };
  if (/incorrect|invalid|unable to sign in|authentication failed/i.test(combined) && /username|password|sign in/i.test(combined)) return { errorCode: 'INCORRECT_CREDENTIALS', status: 'failed' };
  if (/temporarily unavailable|service unavailable|maintenance|technical difficulties|try again later|ECONNRESET|ENOTFOUND|ETIMEDOUT/i.test(combined)) return { errorCode: 'TEMPORARY_OUTAGE', status: 'failed' };
  if (/claim navigation|ticket launcher|late package ticket|late-delivery support page/i.test(message)) return { errorCode: 'CLAIM_NAVIGATION_CHANGED', status: 'failed' };
  if (/captcha|verify you are human|i'?m not a robot/i.test(combined)) return { errorCode: 'CAPTCHA_PENDING', status: 'unknown' };
  if (/verification code|text verification|security code/i.test(combined)) return { errorCode: 'AUTHENTICATION_VERIFICATION_REQUIRED', status: 'unknown' };
  if (matches(combined, patterns.rejection)) return { errorCode: 'CLAIM_REJECTED', status: 'rejected' };
  if (/validation|already exists|already received a refund request/i.test(combined)) return { errorCode: 'KNOWN_VALIDATION_ERROR', status: 'failed' };
  if (/locator|selector|strict mode|waiting for|getByRole|getByLabel|not found|could not click/i.test(combined)) return { errorCode: 'SELECTOR_MISSING', status: 'failed' };
  if (/login|sign in|session|authentication/i.test(combined) || /\/login/i.test(String(url || ''))) return { errorCode: 'AUTHENTICATION_EXPIRED', status: 'unknown' };
  if (/outside the allowed Canada Post domain|unexpected page|layout/i.test(combined)) return { errorCode: 'UNEXPECTED_LAYOUT', status: 'unknown' };
  return { errorCode: 'AUTOMATION_FAILURE', status: 'failed' };
}

// Section labels are interpreted separately from assertions. A heading applies
// to its enclosing section, including nested cards and live status elements.
function isSupplementaryHeading(label) {
  // Counts are presentation metadata, not a different section name. Normalize
  // a trailing numeric badge (with or without brackets), not arbitrary words.
  const heading = oneLine(label).replace(/\s*[:–-]\s*$/u, '').replace(/(?:\s*\(\s*\d+\s*\)|\s*\[\s*\d+\s*\]|\s*\d+)$/u, '').trim();
  return /^(?:claim history|ticket history|request history|submission history|history|previous (?:claims|tickets|requests|submissions)|help(?: and support)?|support|instructions?|examples?|navigation|historique(?: des (?:demandes|réclamations|billets|soumissions))?|(?:demandes|réclamations|billets) précédent(?:e)?s?|aide(?: et soutien)?|soutien|instructions?|exemples?)\s*[:–-]?$/iu.test(heading);
}

// Only fragments of the very same live region and section can be
// reassembled, and only when they are adjacent after auxiliary filtering.
// A second actionable card (even with identical labels) is a boundary.
function sameRegionContext(a, b) {
  return Number.isInteger(a.regionId) && a.regionId === b.regionId &&
    a.scopeId === b.scopeId && a.sectionId === b.sectionId &&
    a.sectionParentId === b.sectionParentId && a.sectionGrandparentId === b.sectionGrandparentId &&
    a.live === b.live && a.primary === b.primary && a.standaloneLive === b.standaloneLive &&
    JSON.stringify(a.labels) === JSON.stringify(b.labels) &&
    JSON.stringify(a.nameSources) === JSON.stringify(b.nameSources);
}

function adjacentResultBlocks(previous, region) {
  const left = previous.blocks?.at(-1);
  const right = region.blocks?.[0];
  if (!left || !right) return false;
  // Split inline text may belong to one block. Otherwise require sibling
  // paragraphs, not merely the same outer live landmark: neutral div
  // wrappers can be independent cards even without semantic roles.
  return Number.isInteger(left.id) && left.id === right.id ||
    Number.isInteger(left.parentId) && left.parentId === right.parentId && left.tag === 'P' && right.tag === 'P';
}

function currentOutcomeRegions(evidence) {
  if (evidence && Array.isArray(evidence.regions)) {
    const regions = [];
    for (const region of evidence.regions) {
      if (region.ancillary || region.labels.some(isSupplementaryHeading)) continue;
      const previous = regions.at(-1);
      if (previous?.text && region.text && previous.live && Number.isInteger(region.scopeId) &&
          sameRegionContext(previous, region) && adjacentResultBlocks(previous, region)) {
        regions[regions.length - 1] = { ...previous, text: previous.text + '\n' + region.text,
          blocks: [...previous.blocks, ...region.blocks] };
      } else regions.push(region);
    }
    return regions;
  }
  // Plain-text callers lack DOM scope boundaries. After an isolated auxiliary
  // heading, do not credit subsequent text to the current result.
  const regions = [];
  for (const region of String(evidence || '').split(/\n\s*\n/)) {
    const lines = region.split('\n');
    const heading = lines.findIndex(isSupplementaryHeading);
    if (heading >= 0) {
      if (heading > 0) regions.push({ text: lines.slice(0, heading).join('\n') });
      break;
    }
    regions.push({ text: region });
  }
  return regions;
}

// Group by capture scope, never by main ancestry or equal heading text.
function outcomeScopes(regions) {
  const scopes = new Map();
  for (const region of regions) {
    const key = region.scopeId ?? region;
    if (!scopes.has(key)) scopes.set(key, []);
    scopes.get(key).push(region);
  }
  return [...scopes.values()];
}

const terminal = outcome => ['submitted', 'already_submitted', 'rejected'].includes(outcome?.status);
const sameOutcome = (a, b) => a?.status === b?.status &&
  normalizeTicketId(a?.confirmationNumber) === normalizeTicketId(b?.confirmationNumber);

// Pending is an assertion about processing, not a result-heading keyword.
// Include the supported portal languages without giving any heading priority.
const pendingText = /(?:\bprocessing (?:your|the) (?:request|claim|submission)\b|\b(?:your|the) (?:request|claim|submission) (?:is being processed|is pending|is in progress)\b|\btraitement (?:de votre|de la) (?:demande|réclamation|soumission)\b|\b(?:votre|la) (?:demande|réclamation|soumission) (?:est en cours de traitement|est en cours)\b)/iu;

function outcomeBlocks(regions) {
  return regions.flatMap(region => (region.blocks || [{ id: region.regionId, text: region.text }])
    .map(block => ({ region, ...block })));
}

function pendingBlocks(regions) {
  const pending = outcomeBlocks(regions).filter(block => block.busy ||
    (pendingText.test(block.text) && !classifyCurrentRegions([block.text])));
  // A busy paragraph and its visible processing text describe one action
  // block. Prefer the explicit marker so the same-node transition also
  // works for empty/short/unfamiliar messages.
  const byBlock = new Map();
  for (const block of pending) {
    const key = Number.isInteger(block.id) ? block.id : block;
    if (!byBlock.has(key) || block.busy) byBlock.set(key, block);
  }
  return [...byBlock.values()];
}

function hasPendingOutcome(evidence) {
  return pendingBlocks(currentOutcomeRegions(evidence)).length > 0;
}

function unchangedRegion(region, previous) {
  return previous.some(before => sameRegionContext(region, before) && before.text === region.text &&
    JSON.stringify(before.blocks) === JSON.stringify(region.blocks));
}

// A terminal assertion may supersede static competing cards only when the
// same visible processing block actually changed in this action document.
// A role, position, heading or a newly appeared ID cannot establish this.
function correlatedOutcome(regions, previous, pending, classify) {
  const prior = pendingBlocks(previous);
  if (prior.length !== 1 || !Number.isInteger(prior[0].id) || pending.length) return null;
  const linkedBlocks = outcomeBlocks(regions).filter(block => block.id === prior[0].id &&
    block.region.sectionId === prior[0].region.sectionId && block.region.sectionParentId === prior[0].region.sectionParentId);
  if (linkedBlocks.length !== 1) return null;
  const linked = linkedBlocks[0];
  // Clearing aria-busy alone does not make an already observed terminal
  // message a new assertion. Require a changed action block.
  if (outcomeBlocks(previous).some(block => block.id === linked.id && block.text === linked.text)) return null;
  const outcome = classifyCurrentRegions([linked.text]);
  // Do not extract a success from a contradictory or incomplete region.
  if (!terminal(outcome) || !sameOutcome(classify([linked.region]), outcome)) return null;
  const outside = regions.filter(region => region !== linked.region);
  const outsideOutcome = classify(outside);
  if (!outsideOutcome) return outcome;
  // An unlabelled failure remains a contradiction even if static. Any newly
  // appeared or changed competing result likewise prevents disambiguation.
  if (matches(outside.map(region => region.text).join('\n\n'), patterns.failure) ||
      outside.some(region => region.regionId === linked.region.regionId && classify([region])) ||
      !outside.every(region => unchangedRegion(region, previous))) return null;
  return outcome;
}

// Scopes passed here contain only actionable regions. A heading inside an
// excluded sidebar/footer (even if nested in the live landmark) is irrelevant.
function standaloneLiveScope(scope) {
  return scope.some(region => region.standaloneLive) && !outcomeBlocks(scope).some(block => block.heading);
}

// An explicit accessible name of the candidate (or its separate layout
// wrapper) establishes an independent context, not an inherited action
// heading. Only name declarations already shared by the anchor are common
// context. Unknown independently named cards need an action-linked update.
function sharesNameContext(scope, anchor) {
  const inherited = anchor.flatMap(region => region.nameSources || []);
  return scope.every(region => (region.nameSources || []).every(name =>
    inherited.some(other => other.ownerId === name.ownerId && other.source === name.source && other.value === name.value)));
}

// Consider only headings captured in the *actionable* section itself, not
// labels imported from an excluded card or a live role on a nested card.
// A single action heading and its directly owned result channel, or a
// separately named submission-result section beside the processing section,
// are the two supported static neighboring-result layouts.
function associatedPendingResult(scope, pending, regions) {
  if (!standaloneLiveScope(scope) || pending.length !== 1 || pending[0].busy || pending[0].region.live || !pending[0].region.primary) return false;
  const processing = pending[0].region;
  if (!Number.isInteger(processing.sectionId)) return false;
  const blocks = outcomeBlocks(regions);
  const hasHeading = (sectionId, pattern) => {
    const headings = blocks.filter(block => block.heading && block.region.sectionId === sectionId);
    return headings.length === 1 && pattern.test(oneLine(headings[0].text));
  };
  return scope.some(region => region.standaloneLive && (
    (region.sectionParentId === processing.sectionId &&
      hasHeading(processing.sectionId, /^(?:Processing|Traitement)$/iu) && sharesNameContext(scope, [processing])) ||
    (Number.isInteger(region.sectionGrandparentId) &&
      region.sectionGrandparentId === processing.sectionParentId &&
      region.sectionParentId !== processing.sectionId && region.sectionParentId !== processing.sectionParentId &&
      hasHeading(region.sectionParentId, /^(?:Submission result|Résultat de la soumission)$/iu) &&
      sharesNameContext(scope, regions.filter(anchor => anchor.sectionId === region.sectionParentId &&
        outcomeBlocks([anchor]).some(block => block.heading))))
  ));
}

function classifyClaimOutcome(evidence, priorPendingEvidence = null) {
  const regions = currentOutcomeRegions(evidence);
  const classify = values => classifyCurrentRegions(values.map(region => region.text));
  const outcome = classify(regions);
  if (!Array.isArray(evidence?.regions)) return outcome;

  const scopes = outcomeScopes(regions);
  const pending = pendingBlocks(regions);
  // IDs are valid only for one tracked action document. A fresh navigation
  // must not accidentally join a new card to the previous processing node.
  const previous = Number.isInteger(evidence.generation) && evidence.generation === priorPendingEvidence?.generation
    ? currentOutcomeRegions(priorPendingEvidence) : [];
  if (previous.length) {
    const correlated = correlatedOutcome(regions, previous, pending, classify);
    if (correlated) return correlated;
    // If the tracked block now asserts a failure or contradictory evidence,
    // preserve the full ambiguity rather than choosing an unchanged card.
  }

  const matching = terminal(outcome) ? scopes.filter(scope => sameOutcome(classify(scope), outcome)) : [];
  // A standalone live scope is only a candidate. Its action association
  // must be established independently; even a nested secondary card can
  // contain its own unheaded semantic live section.
  const standalone = matching.filter(standaloneLiveScope);
  if (pending.length) {
    // Excluded content is retained in the evidence artifact, but cannot
    // authorize a result, accelerate polling or resolve a contradiction.
    if (standalone.some(scope => associatedPendingResult(scope, pending, regions))) return outcome;
    if (outcome?.status === 'unknown' && scopes.some(scope =>
      terminal(classify(scope)) && associatedPendingResult(scope, pending, regions))) return outcome;
    // A nested or otherwise unassociated live card is not the result of the
    // current processing block. Wait for its action-linked transition.
    return null;
  }
  if (!terminal(outcome)) return outcome;
  if (previous.length) {
    // A disappeared processing block alone does not license an older card.
    // A new, independently coherent standalone result is still supported.
    const prior = pendingBlocks(previous);
    return prior.length === 1 && !classify(previous) && standalone.some(scope => sharesNameContext(scope, [prior[0].region]) && scope.some(region =>
      region.sectionParentId === prior[0].region.sectionId &&
      !previous.some(before => before.sectionId === region.sectionId || before.regionId === region.regionId))) ? outcome : null;
  }
  if (!matching.length) return null;

  // Without a pending transition, check ALL plausible current evidence, not
  // just the live roles or main. The aggregate above retains peer conflicts.
  const primary = regions.filter(region => region.primary);
  if (!primary.length) return scopes.length === 1 ? outcome : null;
  return matching.some(scope => scope.some(region => region.primary)) ? outcome : null;
}

function classifyCurrentRegions(regions) {
  const source = regions.join('\n\n');
  const duplicate = regions.some(region => explicitMatches(region.replace(/\s+/g, ' '), patterns.duplicate));
  const rejected = regions.some(region => explicitMatches(region.replace(/\s+/g, ' '), patterns.rejection, true));
  const failure = matches(source, patterns.failure);
  const numbers = confirmationNumbers(source);
  const confirmationNumber = numbers.length === 1 ? numbers[0] : '';
  // A success assertion and its labelled identifier must be in the same
  // result region, in the same or adjacent sentences. Do not borrow a ticket
  // from another frame, help section, or history card.
  const successStatement = Boolean(confirmationNumber) && regions.some(region => {
    const sentences = region.match(/[^.!?;\n]+[.!?;]?/g) || [];
    return sentences.some((sentence, index) => {
      if (!confirmationNumbers(sentence).some(value => normalizeTicketId(value) === normalizeTicketId(confirmationNumber))) return false;
      const before = sentences[index - 1] || '';
      const after = sentences[index + 1] || '';
      const currentAssertion = value => explicitMatches(value, patterns.success.slice(3));
      // A historical assertion cannot lend meaning to the adjacent label.
      if (nonAssertion.test(before) || nonAssertion.test(sentence)) return false;
      return currentAssertion(sentence) || currentAssertion(before) || currentAssertion(after) ||
        /^\s*(?:thank you|merci)[.!]?\s*$/i.test(before) ||
        /^\s*(?:thank you|merci)[,:]?\s*(?:your |votre )?(?:(?:service )?ticket (?:number|#)|confirmation (?:number|#)|numéro (?:de confirmation|de billet|de demande de service))/i.test(sentence);
    });
  });
  const rawNumbers = confirmationNumbers(source, { includeContext: false });
  const ambiguousStatement = rawNumbers.length > 0 && (rawNumbers.length !== numbers.length ||
    /\b(?:not|never|invalid|incorrect|wasn[’']t|hasn[’']t|n[’']a pas|n[’']est pas|invalide|incorrect|pas été)\b/i.test(source));
  if (ambiguousStatement || (matches(source, patterns.duplicate) && !duplicate)) {
    return { status: 'unknown', ok: false, message: 'Ambiguous confirmation or duplicate evidence. Manual reconciliation is required.', errorCode: 'AMBIGUOUS_RESULT' };
  }
  if (numbers.length > 1 || (successStatement && (duplicate || rejected || failure)) ||
    [duplicate, rejected, failure, Boolean(confirmationNumber)].filter(Boolean).length > 1) {
    return { status: 'unknown', ok: false, message: 'Contradictory confirmation evidence. Manual reconciliation is required.', errorCode: 'AMBIGUOUS_RESULT' };
  }
  if (duplicate) return { status: 'already_submitted', ok: false, message: 'Claim already submitted: Canada Post says an inquiry/refund request already exists for this tracking number.', errorCode: 'DUPLICATE_CLAIM' };
  if (rejected) return { status: 'rejected', ok: false, message: 'Canada Post rejected the claim as ineligible.', reason: oneLine(source).slice(0, 2000), errorCode: 'CLAIM_REJECTED', businessOutcome: true };
  if (failure) return { status: 'failed', ok: false, message: 'Canada Post displayed a submission error after Create Ticket.', errorCode: 'SUBMISSION_ERROR' };
  if (confirmationNumber && successStatement) return { status: 'submitted', ok: true, message: 'Canada Post accepted the claim and displayed a confirmation/ticket number.', confirmationNumber };
  if (confirmationNumber) return { status: 'unknown', ok: false, message: 'A ticket identifier without a current success assertion requires reconciliation.', errorCode: 'AMBIGUOUS_RESULT' };
  if (matches(source, patterns.success)) return { status: 'unknown', ok: false, message: 'Canada Post displayed success-like text but no confirmation/ticket number was captured. Manual reconciliation is required.', errorCode: 'CONFIRMATION_NUMBER_MISSING' };
  return null;
}

function summarizeClaimResults(results = []) {
  const values = Array.isArray(results) ? results : [];
  const count = status => values.filter(result => result.status === status).length;
  const succeeded = count('submitted'); const dryRunReady = count('dry_run_ready');
  const alreadySubmitted = count('already_submitted'); const rejected = count('rejected');
  const unknown = count('unknown'); const blocked = count('blocked');
  const failed = values.filter(result => !['submitted', 'dry_run_ready', 'already_submitted', 'rejected', 'unknown', 'blocked'].includes(result.status)).length;
  return { total: values.length, succeeded, dryRunReady, alreadySubmitted, rejected, unknown, failed, blocked };
}

module.exports = { normalizeTicketId, patterns, confirmationNumbers, extractConfirmationNumber, classifyAutomationFailure, classifyClaimOutcome, hasPendingOutcome, summarizeClaimResults };
