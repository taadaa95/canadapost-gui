'use strict';

const http = require('http');
const { URL } = require('url');

// Keep registration and rendering of the nested-layout fixtures in sync.
const NESTED_SCOPE_SCENARIOS = Object.freeze([
  'scope-unrecognised', 'scope-unrecognised-inside', 'scope-unrecognised-delayed', 'scope-unrecognised-duplicate',
  'scope-unrecognised-rejection', 'scope-previous-demandes-fr', 'scope-previous-reclamations-fr', 'scope-count-attached',
  'scope-live-conflict', 'scope-live-secondary-error', 'scope-live-pending', 'scope-live-nested-card'
]);

// Role placement and section order are independent test dimensions. The
// heading text is intentionally not a classifier keyword contract.
const PEER_HEADINGS = [
  ['submission', 'Submission result', 'Other requests'],
  ['decision', 'Decision', 'More items'],
  ['fr', 'Résultat de la soumission', 'Autres demandes']
];
const PEER_SCOPE_CASES = Object.freeze([
  ...PEER_HEADINGS.flatMap(([language, currentHeading, otherHeading]) =>
    ['current-first', 'other-first'].flatMap(order => ['success', 'rejection'].map(outcome =>
      ({ language, currentHeading, otherHeading, order, outcome, role: 'other' })))),
  ...['success', 'rejection', 'duplicate'].flatMap(outcome =>
    ['current', 'none', 'both', ...(outcome === 'duplicate' ? ['other'] : [])].map(role =>
      ({ language: 'submission', currentHeading: 'Submission result', otherHeading: 'Other requests', order: 'current-first', outcome, role })))
].map(item => Object.freeze({ ...item, scenario: `peer-${item.language}-${item.order}-${item.outcome}-${item.role}` })));
const PENDING_SCOPE_CASES = Object.freeze([
  'peer-pending-no-role', 'peer-pending-plain-card', 'peer-pending-ambiguous-update',
  'peer-pending-competing-update', 'peer-pending-plain-delayed'
]);

// The action and secondary card are byte-for-byte identical across these
// variants. Only the excluded content (and its presentation) differs.
const ANCILLARY_CASES = Object.freeze(['en', 'fr'].flatMap(language =>
  ['success', 'rejection', 'timeout'].flatMap(outcome =>
    ['absent', 'visible', 'revealed'].map(ancillary => ({ language, outcome, ancillary }))))
  .concat([
    { language: 'en', outcome: 'timeout', ancillary: 'empty' },
    { language: 'en', outcome: 'success', ancillary: 'footer' },
    { language: 'fr', outcome: 'rejection', ancillary: 'duplicate' },
    { language: 'fr', outcome: 'timeout', ancillary: 'rejection' }
  ]).map(item => Object.freeze({ ...item, scenario: `ancillary-${item.language}-${item.outcome}-${item.ancillary}` })));
const HISTORY_FREE_CASES = Object.freeze(['scope-neighbor', 'history-current', 'history-delayed']
  .map(scenario => `${scenario}-no-history`));
const NESTED_ANCILLARY_CASES = Object.freeze(['history-current-nested-ancillary', 'scope-neighbor-nested-ancillary']);

// Hold the old card fixed while varying only the action's accessible name,
// busy state, or the placement of excluded content.
const ACTION_CONTEXT_CASES = Object.freeze(['en', 'fr'].flatMap(language => [
  ...['success', 'rejection', 'timeout'].map(outcome => ({ language, layout: 'named', outcome, name: 'label' })),
  ...['long', 'short', 'wait'].flatMap(message => ['success', 'rejection', 'timeout'].map(outcome =>
    ({ language, layout: 'busy', message, outcome }))),
  { language, layout: 'named', name: 'labelledby', outcome: 'rejection' },
  { language, layout: 'named', name: 'wrapper', outcome: 'success' },
  { language, layout: 'busy', message: 'empty', outcome: 'success' },
  { language, layout: 'busy', message: 'unfamiliar', outcome: 'timeout' },
  ...['before', 'between', 'after', 'footer-between'].map(placement => ({ language, layout: 'split', placement, outcome: 'success' })),
  { language, layout: 'split', placement: 'distinct', outcome: 'timeout' },
  { language, layout: 'split', placement: 'wrapped', outcome: 'timeout' }
]).map(item => Object.freeze({ ...item, scenario: ['action-context', item.language, item.layout, item.name || item.message || item.placement, item.outcome].join('-') })));

function actionContextHtml(item) {
  const { language, layout, name, message, outcome, placement } = item;
  const fr = language === 'fr';
  const heading = fr ? 'Traitement' : 'Processing';
  const other = fr ? 'Autres demandes' : 'Other requests';
  const assertion = fr ? 'Votre demande a été soumise.' : 'Your request was submitted.';
  const number = fr ? 'Numéro de confirmation :' : 'Confirmation number:';
  const pending = (fr ? { long: 'Traitement de votre demande…', short: 'Traitement en cours…', wait: 'Veuillez patienter…', empty: '', unfamiliar: 'Étape 4' }
    : { long: 'Processing your request…', short: 'Processing…', wait: 'Please wait…', empty: '', unfamiliar: 'Step 4' })[message || 'long'];
  const success = fr ? assertion + ' ' + number + ' CP-777777' : 'Your ticket was created. Ticket number: CP-777777';
  const rejection = fr ? 'Cet envoi n’est pas admissible à un remboursement.' : 'This package is not eligible for a late-delivery refund.';
  const current = outcome === 'success' ? success : outcome === 'rejection' ? rejection : '';
  const old = '<p>' + assertion + ' ' + number + ' CP-1234567</p>';
  let body;
  let script = '';
  if (layout === 'split') {
    const tag = placement === 'footer-between' ? 'footer' : 'aside';
    const history = '<' + tag + ' aria-busy="true"><h2>' + (fr ? 'Historique' : 'Claim history') + '</h2>' + old + '</' + tag + '>';
    const first = '<p>' + assertion + '</p>';
    const second = '<p>' + number + ' CP-777777</p>';
    const live = placement === 'distinct' ? '<section role="status">' + first + '</section>' + history + '<section role="status">' + second + '</section>'
      : placement === 'wrapped' ? '<section role="status"><div>' + first + '</div>' + history + '<div>' + second + '</div></section>'
        : '<section role="status">' + (placement === 'before' ? history : '') + first + (['between', 'footer-between'].includes(placement) ? history : '') + second + (placement === 'after' ? history : '') + '</section>';
    // Busy ancillary state cannot prevent a verified current confirmation.
    body = '<main><h1>' + heading + '</h1><p id="result">' + pending + '</p>' + live + '</main>';
  } else {
    const card = layout === 'busy' ? '<section><h2>' + other + '</h2><section role="status">' + old + '</section></section>'
      : name === 'labelledby' ? '<section role="status" aria-labelledby="other-name"><span id="other-name">' + other + '</span>' + old + '</section>'
        : name === 'wrapper' ? '<div aria-label="' + other + '"><section role="alert">' + old + '</section></div>'
          : '<section role="status" aria-label="' + other + '">' + old + '</section>';
    body = '<main>' + (layout === 'named' ? '<h1>' + heading + '</h1>' : '') + '<p id="result"' + (layout === 'busy' ? ' role="status" aria-busy="true"' : '') + '>' + pending + '</p>' + card + '</main>';
    script = `<script>
      const resultNode = document.getElementById('result');
      window.reviewResultNode = resultNode;
      const started = performance.now();
      let polls = 0, elapsed = false;
      const update = () => {
        if (elapsed && polls >= 2 && ${JSON.stringify(Boolean(current))}) {
          window.reviewOutcomeElapsed = performance.now() - started;
          resultNode.textContent = ${JSON.stringify(current)};
          if (${JSON.stringify(layout === 'busy')}) resultNode.setAttribute('aria-busy', 'false');
        }
      };
      window.acknowledgeOutcomePoll = () => { polls++; update(); };
      const ready = () => {
        const remaining = 1500 - (performance.now() - started);
        if (remaining > 0) setTimeout(ready, Math.ceil(remaining));
        else { elapsed = true; update(); }
      };
      setTimeout(ready, 1500);
    </script>`;
  }
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><title>Ticket outcome</title></head><body>${body}${script}</body></html>`;
}

function ancillaryOutcomeHtml({ language, outcome, ancillary }) {
  const fr = language === 'fr';
  const pending = fr ? 'Traitement de votre demande…' : 'Processing your request…';
  const old = fr ? 'Votre demande a été soumise. Numéro de confirmation : CP-1234567'
    : 'Your request was submitted. Confirmation number: CP-1234567';
  const current = outcome === 'success'
    ? (fr ? 'Votre demande a été soumise. Numéro de confirmation : CP-777777' : 'Your ticket was created. Ticket number: CP-777777')
    : outcome === 'rejection' ? (fr ? 'Cet envoi n’est pas admissible à un remboursement.' : 'This package is not eligible for a late-delivery refund.') : '';
  const historical = ancillary === 'duplicate' ? 'Une demande de remboursement existe déjà pour ce colis.'
    : ancillary === 'rejection' ? 'Cet envoi n’est pas admissible à un remboursement.'
      : old.replace('CP-1234567', 'CP-888888');
  const historyTag = ancillary === 'footer' ? 'footer' : 'aside';
  const history = ancillary === 'absent' ? '' : `<${historyTag} id="history"${ancillary === 'revealed' ? ' hidden' : ''}>${ancillary === 'empty' ? '' : `<h2>${fr ? 'Historique' : 'Claim history'}</h2><p>${historical}</p>`}</${historyTag}>`;
  // The 1.5s update is also gated by two actual worker captures. The test
  // acknowledges the first capture to reveal history, then the next capture
  // proves the sidebar was visible before the current result may change.
  return `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><title>Ticket outcome</title></head><body>
    <main><p id="result">${pending}</p><section><h2>${fr ? 'Autres demandes' : 'Other requests'}</h2><section role="status"><p>${old}</p></section></section></main>${history}
    <script>
      let polls = 0, elapsed = false;
      const update = () => { if (elapsed && polls >= 2 && ${JSON.stringify(Boolean(current))}) document.getElementById('result').textContent = ${JSON.stringify(current)}; };
      window.acknowledgeOutcomePoll = () => {
        polls++;
        if (polls === 1 && ${JSON.stringify(ancillary === 'revealed')}) document.getElementById('history').hidden = false;
        update();
      };
      setTimeout(() => { elapsed = true; update(); }, 1500);
    </script></body></html>`;
}

const SCENARIOS = Object.freeze([
  'success', 'invalid-credentials', 'cookie-banner', 'verification-required',
  'text-verification',
  'duplicate', 'validation-error', 'ineligible', 'session-expired', 'redirect',
  'disallowed-origin', 'unexpected-new-tab', 'slow-page', 'network-failure',
  'server-error', 'changed-selector', 'ambiguous-submit', 'delayed-submit',
  'browser-crash', 'worker-crash', 'missing-stage', 'rejection', 'timeout',
  'uncertain-confirmation', 'invalid-ticket', 'not-created', 'fr-enter-number',
  'fr-not-submitted', 'duplicate-question', 'hidden-confirmation', 'stale-confirmation',
  'contradictory-en', 'contradictory-fr', 'historical-failure', 'stale-case', 'unrelated-regions', 'split-success',
  'history-en', 'history-fr', 'history-nested-en', 'history-nested-fr', 'history-delayed', 'history-current', 'history-section', 'history-labelled-card', 'history-current-duplicate', 'history-current-rejection', 'history-current-two-tickets',
  'history-duplicate', 'history-rejection', 'history-duplicate-fr', 'history-rejection-fr', 'history-duplicate-plain-en', 'history-duplicate-plain-fr',
  'history-rejection-plain-en', 'history-rejection-plain-fr', 'history-duplicate-current', 'history-rejection-current',
  'split-error-alert', 'split-error-plain', 'history-frame', 'history-current-conflict', 'split-duplicate', 'split-rejection',
  'scope-direct', 'scope-wrapped', 'scope-delayed', 'scope-deep-fr', 'scope-count', 'scope-month',
  'scope-neighbor', 'scope-duplicate', 'scope-rejection', 'scope-current-duplicate', 'scope-current-rejection',
  'scope-conflict', 'scope-insufficient', 'scope-unscoped', 'scope-ambiguous-unscoped',
  ...NESTED_SCOPE_SCENARIOS, ...PEER_SCOPE_CASES.map(item => item.scenario), ...PENDING_SCOPE_CASES,
  ...ANCILLARY_CASES.map(item => item.scenario), ...HISTORY_FREE_CASES, ...NESTED_ANCILLARY_CASES, ...ACTION_CONTEXT_CASES.map(item => item.scenario)
]);

function escapeHtml(value) {
  return String(value || '').replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function page(title, body, script = '') {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title>
  <style>body{font-family:Arial,sans-serif;max-width:760px;margin:40px auto}label{display:block;margin:12px 0}button,a,select,input{font:inherit;padding:8px}#cookie{border:2px solid #333;padding:12px}</style></head>
  <body><main><h1>${escapeHtml(title)}</h1>${body}</main>${script ? `<script>${script}</script>` : ''}</body></html>`;
}

function scenarioFrom(url, fallback = 'success') {
  const scenario = String(url.searchParams.get('scenario') || fallback || 'success');
  return SCENARIOS.includes(scenario) ? scenario : 'success';
}

function send(response, status, body, headers = {}) {
  response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', ...headers });
  response.end(body);
}

function loginHtml(scenario) {
  if (scenario === 'text-verification') {
    return page('Text verification', '<p role="status">Verification code required. Enter the code sent by text message.</p><button id="complete_verification" type="button" onclick="location.href=\'/cpc/en/support/kb/claims/late-packages.page?scenario=success\'">Complete verification</button>');
  }
  if (scenario === 'verification-required') {
    return page('Manual verification required', '<p role="alert">Verify you are human. Complete the CAPTCHA manually.</p><div class="captcha" data-sitekey="local-qa-only">Local QA verification placeholder</div>');
  }
  const cookie = scenario === 'cookie-banner'
    ? '<aside id="cookie" role="dialog">Cookie preferences <button onclick="this.parentElement.remove()">Accept all</button></aside>'
    : '';
  return page('Local QA login', `${cookie}<form method="post" action="/login"><label>Username <input name="username" autocomplete="username"></label><label>Password <input name="password" type="password" autocomplete="current-password"></label><input type="hidden" name="scenario" value="${escapeHtml(scenario)}"><button type="submit">Sign in</button></form><p>This synthetic portal never contacts Canada Post.</p>`);
}

function supportHtml(scenario) {
  if (scenario === 'changed-selector') return page('Late package support', '<p>The expected ticket launcher is intentionally absent.</p>');
  if (scenario === 'missing-stage') return page('Late package support', '<a id="ticket_open" href="/claim?scenario=missing-stage&stage=reference">Open a ticket with a missing receiver stage</a>');
  const target = `/claim?scenario=${encodeURIComponent(scenario)}&stage=receiver`;
  if (scenario === 'unexpected-new-tab') {
    return page('Late package support', `<a id="ticket_open" target="_blank" href="${target}">Open a ticket</a>`);
  }
  if (scenario === 'disallowed-origin') {
    return page('Late package support', '<a id="ticket_open" href="https://example.invalid/blocked">Open a ticket</a>');
  }
  return page('Late package support', `<a id="ticket_open" href="${target}">Open a ticket</a>`);
}

function claimHtml(url, scenario) {
  const stage = String(url.searchParams.get('stage') || 'receiver');
  const next = nextStage => `/claim?scenario=${encodeURIComponent(scenario)}&stage=${nextStage}`;
  if (scenario === 'session-expired') return loginHtml('success');
  if (stage === 'receiver') return page('Create a service ticket', `<form method="get" action="/claim"><input type="hidden" name="scenario" value="${escapeHtml(scenario)}"><input type="hidden" name="stage" value="reference"><label>Receiver's country <select name="receiverCountry"><option value="CA">Canada</option></select></label><label>Receiver's postal code <input id="CreateTicket:receiverPostalCode" name="receiverPostalCode"></label><label>Tracking number <input id="CreateTicket:ZZ_KEYDOC" name="tracking"></label><button type="submit">Continue</button></form>`);
  if (stage === 'reference') return page('Reference details', `<form method="get" action="/claim"><input type="hidden" name="scenario" value="${escapeHtml(scenario)}"><input type="hidden" name="stage" value="sender"><label>Reference Number 1 <input name="referenceNumber"></label><button type="submit">Continue</button></form>`);
  if (stage === 'sender') return page('Sender and contact', `<form method="get" action="/claim"><input type="hidden" name="scenario" value="${escapeHtml(scenario)}"><input type="hidden" name="stage" value="review"><label>Street Number <input id="claimAddressAndContacts:userAddress:streetNumber" name="streetNumber"></label><label>Street Name <select name="streetName"><option>Example Street</option><option>Rue Exemple</option></select></label><label>City <input name="city"></label><label>Postal code <input name="senderPostalCode"></label><label>Main contact <input name="contactName"></label><label>Email <input name="email"></label><button type="submit">Continue</button></form>`);
  if (stage === 'review') return page('Review ticket', `<form method="get" action="/claim"><input type="hidden" name="scenario" value="${escapeHtml(scenario)}"><input type="hidden" name="stage" value="final"><button type="submit">Continue</button></form>`);
  if (stage === 'final') {
    const script = `document.querySelector('button').addEventListener('click',event=>{event.preventDefault();location.href='${next('outcome')}';});`;
    return page('Final review', '<button type="button">Create Ticket</button>' +
      (scenario === 'stale-confirmation' ? '<p>Previous ticket number: QA-12345</p>' : scenario === 'stale-case' ? '<p>Previous ticket number: cp-1234567</p>' : ''), script);
  }
  const actionContext = ACTION_CONTEXT_CASES.find(item => item.scenario === scenario);
  if (actionContext) return actionContextHtml(actionContext);
  const ancillary = ANCILLARY_CASES.find(item => item.scenario === scenario);
  if (ancillary) return ancillaryOutcomeHtml(ancillary);
  const noHistory = HISTORY_FREE_CASES.includes(scenario);
  if (noHistory) scenario = scenario.replace(/-no-history$/, '');
  const nestedAncillary = NESTED_ANCILLARY_CASES.includes(scenario);
  if (nestedAncillary) scenario = scenario.replace(/-nested-ancillary$/, '');
  const outcomes = {
    success: 'Your request was submitted. Confirmation number: QA-12345',
    duplicate: 'An inquiry or refund request already exists for this tracking number.',
    'validation-error': 'We could not process this request because required information is invalid.',
    ineligible: 'This package is not eligible for a late-delivery refund.',
    'ambiguous-submit': 'Thank you. Your request is being processed.',
    'uncertain-confirmation': 'Thank you. Your request may have been received; confirmation is not available.',
    rejection: 'Your request was rejected and was not submitted.',
    'invalid-ticket': 'Your ticket number CP-1234567 is invalid.',
    'not-created': 'Ticket number: CP-1234567 was not created.',
    'fr-enter-number': 'Saisissez votre numéro de confirmation : CP-1234567',
    'fr-not-submitted': 'La demande n’a pas été soumise. Numéro de confirmation : CP-1234567',
    'duplicate-question': 'Have you already received a refund request for this package?',
    'contradictory-en': 'Thank you. Service ticket number: CP-1234567. Your submission was unsuccessful.',
    'contradictory-fr': 'Votre demande a été soumise. Numéro de confirmation : CP-1234567. Échec de la soumission.',
    'historical-failure': 'Your last request was submitted on December 1. Confirmation number: CP-1234567. Your new claim failed.',
    'stale-case': 'Your ticket was created. Ticket number: CP-1234567',
    'stale-confirmation': 'Your request was submitted. Confirmation number: QA-12345',
    'worker-crash': 'Synthetic worker crash checkpoint reached.',
    'browser-crash': 'Synthetic browser crash checkpoint reached.'
  };
  if (scenario === 'delayed-submit') {
    return page('Processing', '<p id="result">Processing your request…</p>', `setTimeout(()=>{document.getElementById('result').textContent='Your request was submitted. Confirmation number: QA-DELAY-123';},1200);`);
  }
  const peer = PEER_SCOPE_CASES.find(item => item.scenario === scenario);
  if (peer) {
    const fr = peer.language === 'fr';
    const current = peer.outcome === 'success'
      ? (fr ? 'Votre demande a été soumise. Numéro de confirmation : CP-777777' : 'Your ticket was created. Ticket number: CP-777777')
      : peer.outcome === 'rejection' ? (fr ? 'Cet envoi n’est pas admissible à un remboursement.' : outcomes.ineligible)
        : outcomes.duplicate;
    const old = fr ? 'Votre demande a été soumise.</p><p>Numéro de confirmation : CP-1234567'
      : 'Your request was submitted.</p><p>Confirmation number: CP-1234567';
    const currentSection = `<section><h2>${peer.currentHeading}</h2><p${['current', 'both'].includes(peer.role) ? ' role="status"' : ''}>${current}</p></section>`;
    const otherSection = `<section><h2>${peer.otherHeading}</h2><div${['other', 'both'].includes(peer.role) ? ' role="status"' : ''}><p>${old}</p></div></section>`;
    const body = peer.order === 'current-first' ? currentSection + otherSection : otherSection + currentSection;
    return `<!doctype html><html lang="${fr ? 'fr' : 'en'}"><head><meta charset="utf-8"><title>Ticket outcome</title></head><body><main>${body}</main></body></html>`;
  }
  if (PENDING_SCOPE_CASES.includes(scenario)) {
    const plainCard = scenario === 'peer-pending-plain-card';
    const delayed = ['peer-pending-ambiguous-update', 'peer-pending-competing-update', 'peer-pending-plain-delayed'].includes(scenario);
    const card = `<div id="old"${plainCard ? '' : ' role="status"'}><p>Your request was submitted.</p><p>Confirmation number: CP-1234567</p></div>`;
    const secondary = plainCard ? card : `<section><h2>Other requests</h2>${card}</section>`;
    const newText = scenario === 'peer-pending-ambiguous-update'
      ? 'Your ticket was created. Ticket number: CP-777777. We couldn’t submit your claim.'
      : 'Your ticket was created. Ticket number: CP-777777';
    const competing = scenario === 'peer-pending-competing-update'
      ? ";document.getElementById('old').innerHTML='<p>Your request was submitted. Confirmation number: CP-888888</p>'" : '';
    const script = delayed
      ? `<script>setTimeout(()=>{document.getElementById('pending').textContent=${JSON.stringify(newText)}${competing}},1500);</script>` : '';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Ticket outcome</title></head><body><main><p id="pending">Processing your request…</p>${secondary}</main>${script}</body></html>`;
  }
  if (NESTED_SCOPE_SCENARIOS.includes(scenario)) {
    const heading = {
      'scope-previous-demandes-fr': 'Demandes précédentes',
      'scope-previous-reclamations-fr': 'Réclamations précédentes',
      'scope-count-attached': 'Claim history<span>1</span>'
    }[scenario] || 'Other requests';
    const fr = scenario.endsWith('-fr');
    const history = scenario === 'scope-unrecognised-duplicate' ? outcomes.duplicate
      : scenario === 'scope-unrecognised-rejection' ? outcomes.ineligible
        : fr ? 'Votre demande a été soumise.</p><p>Numéro de confirmation : CP-1234567'
          : 'Your request was submitted.</p><p>Confirmation number: CP-1234567';
    // A and B differ only in the card's location. Known historic headings
    // additionally enclose a status role, to test heading normalization even
    // when historical content has an otherwise plausible live-result role.
    const card = `<section><div><h2>${heading}</h2></div><div${fr || scenario === 'scope-count-attached' ? ' role="status"' : ''}><p>${history}</p></div></section>`;
    const delayed = scenario === 'scope-unrecognised-delayed';
    const pending = delayed ? '<p id="result" role="status">Processing your request…</p>' : '<p>Processing your request…</p>';
    const script = delayed ? `<script>setTimeout(()=>document.getElementById('result').textContent='Your ticket was created. Ticket number: CP-777777',1500);</script>` : '';
    let result = scenario === 'scope-unrecognised' ? '<main>Processing your request…</main>' + card : `<main>${pending}${card}</main>`;
    if (scenario === 'scope-live-conflict') result = `<main><p role="status">Your ticket was created. Ticket number: CP-777777</p><section role="status"><p>${history}</p></section></main>`;
    if (scenario === 'scope-live-secondary-error') result = `<main><p role="status">Your ticket was created. Ticket number: CP-777777</p><section><p>We couldn’t submit your claim.</p></section>${card}</main>`;
    if (scenario === 'scope-live-pending') result = `<main><p role="status">Processing your request…</p>${card.replace('<div><p>', '<div role="status"><p>')}</main>`;
    if (scenario === 'scope-live-nested-card') result = `<main role="status">${pending}${card}</main>`;
    return `<!doctype html><html lang="${fr ? 'fr' : 'en'}"><head><meta charset="utf-8"><title>Ticket outcome</title></head><body>${result}${script}</body></html>`;
  }
  if (scenario.startsWith('scope-')) {
    const fr = scenario.endsWith('-fr');
    const history = scenario === 'scope-duplicate' ? outcomes.duplicate
      : scenario === 'scope-rejection' ? outcomes.ineligible
        : fr ? 'Votre demande a été soumise.</p><p>Numéro de confirmation : CP-1234567'
          : 'Your request was submitted.</p><p>Confirmation number: CP-1234567';
    const heading = `<h2>${fr ? 'Historique' : scenario === 'scope-ambiguous-unscoped' ? 'Other requests' : 'Claim history'}${scenario === 'scope-count' ? ' <span class="count">(1)</span>' : ''}</h2>`;
    const title = ['scope-direct', 'scope-month', 'scope-count'].includes(scenario) ? heading
      : `<div class="section-title">${fr ? '<div>' + heading + '</div>' : heading}</div>`;
    let card = `<section>${title}${scenario === 'scope-month' ? '<h3>December</h3>' : ''}<div class="ticket-card"><p>${history}</p></div></section>`;
    if (noHistory) card = '';
    const current = '<section role="status"><p>Your ticket was created.</p><p>Ticket number: CP-777777</p>' +
      (nestedAncillary ? card.replace(/^<section>/, '<footer>').replace(/<\/section>$/, '</footer>') : '') + '</section>';
    if (nestedAncillary) card = '';
    let result = '<main>Processing your request…</main>';
    let neighboring = '';
    if (scenario === 'scope-neighbor') neighboring = `<section><h2>Submission result</h2>${current}</section>`;
    if (scenario === 'scope-unscoped') {
      result = '<div><p>Your ticket was created.</p><p>Ticket number: CP-777777</p></div>';
      card = '';
    }
    if (scenario === 'scope-ambiguous-unscoped') result = '<section><p>Processing your request…</p></section>';
    if (scenario === 'scope-current-duplicate') result = `<main><section role="status"><p>${outcomes.duplicate}</p></section></main>`;
    if (scenario === 'scope-current-rejection') result = `<main><section role="status"><p>${outcomes.ineligible}</p></section></main>`;
    if (scenario === 'scope-conflict') result = `<main>${current}<p role="alert">We couldn’t submit your claim.</p></main>`;
    if (scenario === 'scope-insufficient') result = '<main><p role="status">Ticket number: CP-777777</p></main>';
    // Keep the main and history as actual sibling sections, not children of
    // the generic mock page's main wrapper. This is the reviewed DOM shape.
    const script = scenario === 'scope-delayed'
      ? `<script>setTimeout(()=>document.querySelector('main').innerHTML=${JSON.stringify(current)},1500);</script>` : '';
    return `<!doctype html><html lang="${fr ? 'fr' : 'en'}"><head><meta charset="utf-8"><title>Ticket outcome</title></head><body>${result}${card}${neighboring}${script}</body></html>`;
  }
  if (scenario.startsWith('history-')) {
    const fr = scenario.endsWith('-fr');
    const heading = fr ? 'Historique' : 'Claim history';
    const history = scenario.startsWith('history-duplicate') ? (fr ? 'Une demande de remboursement existe déjà pour ce colis.' : outcomes.duplicate)
      : scenario.startsWith('history-rejection') ? (fr ? 'Cet envoi n’est pas admissible à un remboursement.' : outcomes.ineligible)
        : fr ? 'Votre demande a été soumise.</p><p>Numéro de confirmation : CP-1234567' : 'Your request was submitted.</p><p>Confirmation number: CP-1234567';
    const nested = !(['history-en', 'history-fr'].includes(scenario) || scenario.includes('-plain-'));
    const card = noHistory ? '' : `<aside><h2>${heading}</h2>${nested ? '<div>' : ''}<p>${history}</p>${nested ? '</div>' : ''}</aside>`;
    const current = '<section role="status"><p>Your request was submitted.</p><p>Confirmation number: CP-777777</p>' +
      (nestedAncillary ? card : '') + '</section>';
    if (scenario === 'history-delayed') return page('Processing', '<p>Processing your request…</p><div id="history"></div><div id="current"></div>',
      `setTimeout(()=>document.getElementById('history').innerHTML=${JSON.stringify(card)},100);setTimeout(()=>document.getElementById('current').innerHTML=${JSON.stringify(current)},1500);`);
    if (scenario === 'history-section') return page('Processing', '<p>Processing your request…</p>' + card.replace(/aside/g, 'section'));
    if (scenario === 'history-labelled-card') return page('Processing', '<p>Processing your request…</p><div aria-label="Previous requests"><div role="status"><p>Your request was submitted.</p><p>Confirmation number: CP-1234567</p></div></div>');
    if (scenario === 'history-current-duplicate') return page('Ticket outcome', card + '<p role="status">' + outcomes.duplicate + '</p>');
    if (scenario === 'history-current-rejection') return page('Ticket outcome', card + '<p role="status">' + outcomes.ineligible + '</p>');
    if (scenario === 'history-current-two-tickets') return page('Ticket outcome', card + current + '<p role="alert">Confirmation number: CP-888888</p>');
    if (scenario === 'history-frame') return page('Processing', '<p>Processing your request…</p><iframe srcdoc="Your request was submitted. Confirmation number: CP-1234567"></iframe>');
    return page('Processing', '<p>Processing your request…</p>' + (nestedAncillary ? '' : card) +
      (['history-current', 'history-current-conflict', 'history-duplicate-current', 'history-rejection-current'].includes(scenario) ? current : '') +
      (scenario === 'history-current-conflict' ? '<div role="alert">We couldn’t submit your claim.</div>' : ''));
  }
  if (scenario.startsWith('split-error-')) return page('Ticket outcome', '<div><p>Thank you. Service ticket number: CP-1234567.</p></div>' +
    (scenario.endsWith('alert') ? '<div role="alert">' : '<div>') + 'We couldn’t submit your claim.</div>');
  if (scenario === 'split-duplicate') return page('Ticket outcome', '<div role="status"><div>An inquiry or refund request</div><div>already exists for this tracking number.</div></div>');
  if (scenario === 'split-rejection') return page('Ticket outcome', '<div role="status"><div>This package</div><div>is not eligible for a late-delivery refund.</div></div>');
  if (scenario === 'split-success') return page('Ticket outcome', '<div role="status"><div>Your ticket was created.</div><div>Ticket number: Cp-1234567</div></div>');
  if (scenario === 'unrelated-regions') return page('Ticket outcome', '<section><p>Your request was submitted.</p></section><aside><p>Confirmation number: CP-1234567</p></aside>');
  if (scenario === 'hidden-confirmation') return page('Ticket outcome', '<p>Processing your request.</p><p style="opacity:0">Your request was submitted. Confirmation number: QA-12345</p><p hidden>An inquiry of this type already exists.</p>');
  return page('Ticket outcome', `<p role="status">${escapeHtml(outcomes[scenario] || outcomes.success)}</p>`);
}

function createMockPortal({ host = '127.0.0.1', port = 0, defaultScenario = 'success' } = {}) {
  let origin = '';
  const metrics = { requests: 0, loginPosts: 0, claimStages: {}, finalReviewVisits: 0, submittedClaims: 0 };
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    const url = new URL(request.url || '/', origin || `http://${host}`);
    const scenario = scenarioFrom(url, defaultScenario);
    metrics.requests += 1;
    if (request.method === 'POST' && url.pathname === '/login') metrics.loginPosts += 1;
    if (url.pathname === '/claim') {
      const stage = String(url.searchParams.get('stage') || 'receiver');
      metrics.claimStages[stage] = (metrics.claimStages[stage] || 0) + 1;
      if (stage === 'final') metrics.finalReviewVisits += 1;
      if (stage === 'outcome') metrics.submittedClaims += 1;
    }

    if (scenario === 'network-failure') return request.socket.destroy();
    if (scenario === 'server-error') return send(response, 503, page('Service unavailable', '<p role="alert">Synthetic server error.</p>'));
    if (scenario === 'slow-page') return setTimeout(() => send(response, 200, supportHtml(scenario)), 1500);
    if (scenario === 'timeout') {
      const timer = setTimeout(() => send(response, 504, page('Timed out', '<p>Synthetic timeout completed.</p>')), 35000);
      if (typeof timer.unref === 'function') timer.unref();
      return;
    }
    if (scenario === 'redirect') return send(response, 302, '', { location: `/cpc/en/support/kb/claims/late-packages.page?scenario=success` });

    if (url.pathname === '/' || url.pathname === '/login') {
      if (request.method === 'POST') {
        let body = '';
        request.on('data', chunk => { body += chunk.toString().slice(0, 8192); });
        request.on('end', () => {
          const values = new URLSearchParams(body);
          if (values.get('scenario') === 'invalid-credentials') return send(response, 401, page('Login failed', '<p role="alert">Invalid credentials.</p>'));
          return send(response, 302, '', { location: `/cpc/en/support/kb/claims/late-packages.page?scenario=${encodeURIComponent(values.get('scenario') || scenario)}` });
        });
        return;
      }
      return send(response, 200, loginHtml(scenario));
    }
    if (url.pathname === '/cpc/en/support/kb/claims/late-packages.page') return send(response, 200, supportHtml(scenario));
    if (url.pathname === '/claim') return send(response, 200, claimHtml(url, scenario));
    return send(response, 404, page('Not found', '<p>Synthetic route not found.</p>'));
  });

  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  return {
    scenarios: SCENARIOS,
    async start() {
      await new Promise((resolve, reject) => server.listen(port, host, error => error ? reject(error) : resolve()));
      const address = server.address();
      origin = `http://${host}:${address.port}`;
      return origin;
    },
    async close({ timeoutMs = 5000 } = {}) {
      if (!server.listening) {
        for (const socket of sockets) socket.destroy();
        sockets.clear();
        return;
      }

      let timeout = null;
      const closed = new Promise((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
      });

      try {
        if (typeof server.closeIdleConnections === 'function') server.closeIdleConnections();
        if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
        for (const socket of sockets) socket.destroy();

        await Promise.race([
          closed,
          new Promise((_, reject) => {
            timeout = setTimeout(
              () => reject(new Error(`Mock portal did not close within ${timeoutMs} ms.`)),
              timeoutMs
            );
          })
        ]);
      } finally {
        if (timeout) clearTimeout(timeout);
        for (const socket of sockets) socket.destroy();
        sockets.clear();
      }
    },
    stats() {
      return JSON.parse(JSON.stringify(metrics));
    }
  };
}

module.exports = { SCENARIOS, createMockPortal, PEER_SCOPE_CASES, PENDING_SCOPE_CASES, ANCILLARY_CASES, HISTORY_FREE_CASES, NESTED_ANCILLARY_CASES, ACTION_CONTEXT_CASES };

if (require.main === module) {
  const portal = createMockPortal({ port: Number(process.env.MOCK_PORTAL_PORT || 0) });
  portal.start().then(origin => process.stdout.write(`${origin}\n`));
}
