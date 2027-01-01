'use strict';

const $ = id => document.getElementById(id);
const tabs = Array.from(document.querySelectorAll('[data-tab]'));
const categories = {
  GL_REJECTION: 'Posting rejected', GL_WRAPPER: 'Header failure only', GL_PARTIAL: 'Incomplete finance signature',
  PREMIUM_DETAILS: 'Premium details not found', USER_LIMIT: 'Sum insured exceeds user limit',
  SAVEPOINT: 'Savepoint invalid or missing', DIVISION: 'Invalid division code', OTHER: 'Other message'
};
const modes = { HISTORICAL: 'Historical replay', SYNTHETIC: 'Synthetic test', CONNECTED: 'Connected mode' };
const paths = { STARTUP: 'Startup', MANUAL: 'Manual check', SCHEDULED: 'Scheduled check' };
const qualityText = {
  COMPLETE: 'Complete', EMPTY: 'Empty', PARTIAL: 'Partial', UNAVAILABLE: 'Unavailable', NOT_CHECKED: 'Not checked'
};
const mailStates = {
  DRAFTED: 'Drafted', QUEUED: 'Queued', SUBMITTED: 'Submitted', RECEIVED: 'Receipt verified',
  FAILED: 'Failed', UNKNOWN: 'Unknown · reconcile before any retry'
};
const state = { data: null, selected: null, tab: 'matched', offset: 0, busy: false, pageRequest: 0, view: 0,
  archive: '', reviewKey: '', draft: 'RCA', copyBlocked: false, refresh: null, markers: new Map() };
const draftTabs = Array.from(document.querySelectorAll('[data-draft]'));
const jumps = Array.from(document.querySelectorAll('[data-jump]'));
const monitorChannel = 'BroadcastChannel' in window ? new BroadcastChannel('logpulse-monitor') : null;
const wording = {
  GEMINI: 'Live Gemini', OPENAI: 'Live OpenAI', GROK: 'Live Grok', TEST_DOUBLE: 'Simulated model', RULE_FALLBACK: 'Local rule',
  KNOWN_SIGNATURE: 'Known signature', GENERIC_PARSING: 'Generic parsing', UNMAPPED: 'Unmapped · generic capture',
  NEEDS_REVIEW: 'Needs human review', UNASSESSED: 'Unassessed', KEEP_IN_LOG: 'Keep in log',
  NOT_CONSULTED: 'Not consulted', NO_MATCH: 'No useful precedent', NEEDS_DATA: 'More evidence requested',
  PAIR_CONFIRMED_BY_EXISTING_POLICY: 'Linked failure and independent control verified',
  RULE_MATCHES_REVIEWED_ZERO_BRANCH: 'Reviewed body matches; branch execution is unproven',
  PACKAGE_CHANGED: 'Body changed; new review required', PAIR_CONTRADICTS: 'Failure had matching details',
  ENDORSEMENT_PAIR: 'Linked comparison', PACKAGE_RULE: 'Package check', CAPACITY_AT_EVENT: 'Space at event time',
  GL_PACKAGE_RULE: 'Finance package', FINANCE_RECONCILIATION: 'Finance reconciliation',
  GL_COMPARISON_BODY_MATCHES: 'Reviewed finance package matches; execution unproven',
  GROUP_DIFFERENCE_REPRODUCED: 'A linked group differs outside tolerance',
  NO_GROUP_DIFFERENCE: 'Reviewed groups did not reproduce the reported difference',
  FINANCE_CONTROL: 'Financial control', REPORTED_TOTALS_DIFFER: 'The validation reported differing totals',
  DEBIT_CREDIT_MESSAGE: 'Debit and credit message', FINANCE_HEADER_FAILED: 'Header insert failed',
  SERVICE_HEALTH: 'Service health', VALIDATION_RULE: 'Validation rule', TRANSACTION_IMPACT: 'Transaction outcomes',
  DYNAMIC_PACKAGE_SOURCE: 'Dynamic package source (ALL_SOURCE)',
  SOURCE_VALIDATION_CONDITION: 'Validation condition inspected in package body',
  SOURCE_EXCEPTION_PROPAGATION: 'Exception propagation / error wrapper only',
  SOURCE_MISSING_CONFIGURATION: 'Missing configuration lookup detected in package body',
  SOURCE_INCORRECT_DATA: 'Data integrity / input check detected in package body',
  SOURCE_CALCULATION_FAILURE: 'Calculation / balance comparison guard detected in package body',
  SOURCE_APPLICATION_DEFECT: 'Application defect / runtime exception path detected',
  SOURCE_WRAPPED: 'Package body is wrapped / obfuscated — inspect original source manually',
  SOURCE_INCONCLUSIVE: 'Package source inspected, but failure condition was inconclusive — review manually',
  NO_STACK_TO_INSPECT: 'No ORA-06512 frame in this event — no package source to inspect (not a failed check)',
  QUOTA_EXCEEDED: 'Quota exceeded (HTTP 429)', API_PERMISSION: 'API permission error (HTTP 401/403)',
  UNSUPPORTED_MODEL: 'Unsupported model (HTTP 404)', SCHEMA_REJECTED: 'Schema rejected (HTTP 400)',
  HTTP_500_INTERNAL: 'Provider server error (HTTP 500)', HTTP_502_BAD_GATEWAY: 'Provider bad gateway (HTTP 502)',
  HTTP_503_UNAVAILABLE: 'Provider temporarily unavailable (HTTP 503)',
  HTTP_504_GATEWAY_TIMEOUT: 'Provider gateway timeout (HTTP 504)',
  HTTP_5XX_UNAVAILABLE: 'Provider server error (5xx)',
  BUDGET_EXHAUSTED: 'Retry skipped — call budget exhausted',
  CALL_CAP_EXHAUSTED: 'Authorized provider call cap reached for this live run',
  CONSENT_EXPIRED: 'Authorized live consent window expired — renew privately',
  NETWORK_ERROR: 'Network / TLS error',
  APPLICATION_DB_CONNECTION_FAILURE_CONFIRMED: 'Application-to-database connection failure confirmed',
  MONITOR_UNREACHABLE: 'Monitoring unavailable; not proof of downtime', MANUAL: 'Manual investigation',
  CHECK_UNAVAILABLE: 'Unavailable — follow up manually', OTHER: 'Unmapped', INAIA: 'INAIA review'
};

function describe(value) {
  if (!value) return '—';
  return wording[value] || (value[0] + value.slice(1).toLowerCase().replaceAll('_', ' '));
}

function title(item) {
  if (item.family !== 'Candidate review') return item.family;
  const marker = state.markers.get(item.id);
  const tag = marker?.signals?.split(',')[0];
  return [marker?.operation, tag].filter(v => v && v !== 'OTHER').map(describe).join(' · ') || 'Unmapped error';
}

function element(type, text, className) {
  const node = document.createElement(type);
  if (text != null) node.textContent = text;
  if (className) node.className = className;
  return node;
}

function tag(node, text, style) {
  node.textContent = text;
  node.className = `tag ${style}`;
  return node;
}

function reviewTag(node, value) {
  return tag(node, value[0] + value.slice(1).toLowerCase(),
    value === 'OPEN' ? 'pending' : value === 'ACKNOWLEDGED' ? 'info' : 'good');
}

function notice(message = '', warning = false) {
  $('notice').hidden = !message;
  $('notice').classList.toggle('warn', warning);
  $('notice').textContent = message;
}

function numberLabel(number, singular, plural = singular + 's') {
  return `${number} ${number === 1 ? singular : plural}`;
}

// Source values have no offset. Keep them as wall time; convert only service instants to local time.
function day(value) {
  return new Date(value.slice(0, 10) + 'T00:00:00Z').toLocaleDateString('en-GB',
    { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function wall(value) {
  return value.slice(11, 19).padEnd(8, ':00');
}

function serviceTime(value, withDate = false) {
  if (!value) return 'Not yet checked';
  return new Date(value).toLocaleString('en-GB', { ...(withDate ? { dateStyle: 'medium' } : {}), timeStyle: 'medium' });
}

function idLabel(incident) {
  return `LP-${String(incident.id).padStart(3, '0')}`;
}

async function api(path, method = 'GET') {
  const headers = method === 'POST' ? { 'X-CSRF-TOKEN': state.data.csrf } : {};
  if (method === 'POST' && path.includes('/review/')) {
    const displayed = state.data.selected?.reviewToken;
    if (!displayed) throw new Error('No completed current assessment. Refresh to review the case.');
    headers['X-Review-Version'] = displayed;
  }
  const response = await fetch(`/api/${path}`, {
    method, credentials: 'same-origin', mode: 'same-origin', cache: 'no-store', redirect: 'error',
    headers
  });
  if (!response.ok) {
    if (response.status === 404 && path.startsWith('dashboard?') && state.data?.monitor) {
      // Another tab may have disconnected. Read the current public monitor state, never retry a write.
      state.offset = 0;
      return api('dashboard');
    }
    if (response.status === 403) throw new Error('Session rejected. Refresh this page before trying again.');
    if (response.status === 409) {
      state.copyBlocked = true;
      throw new Error('The state changed or a check is in progress. Refresh before copying or retrying.');
    }
    if (response.status === 429) throw new Error('This site has reached its investigation limit. Try again in a minute.');
    throw new Error('The local request failed. Refresh to verify the current state.');
  }
  return response.status === 204 ? null : response.json();
}

function renderSource(data) {
  const { scope, poll, totals, monitor } = data;
  const complete = ['COMPLETE', 'EMPTY'].includes(poll.quality);
  $('runner').hidden = !data.runner;
  if (!data.runner) $('runResult').textContent = $('runSummary').textContent = '';
  if (data.runner) {
    const r = data.runner;
    const origin = r.outcome.endsWith('_EXCEPTION') ? 'Runner exception' : 'Runner observation';
    $('runResult').textContent = `${origin} · ${r.alias} · ${describe(r.outcome)}`;
    $('runSummary').textContent = `Rollback: ${describe(r.rollback)} · Business state: ${describe(r.postState)}`
      + ` · ${r.candidates} candidate logs in the independent read. No automatic retry.`;
  }
  $('monitor').hidden = !monitor;
  $('mode').textContent = monitor ? (data.simulated ? 'Simulated JDBC monitor' : 'Oracle monitor') : modes[scope.mode];
  if (monitor) {
    tag($('profile'), monitor.configured ? `${scope.environment} · ${scope.site}` : 'Profile unavailable',
      monitor.configured ? 'info' : 'quiet');
    const aged = data.stale && ['COMPLETE','EMPTY'].includes(monitor.state);
    tag($('connection'), aged ? 'Stale' : describe(monitor.state),
      monitor.readable && !aged && monitor.state !== 'PARTIAL' ? 'good' : 'pending');
    $('connectionReason').textContent = aged ? 'The prior reading is no longer current.' : monitor.reason;
    $('probe').textContent = 'Last successful probe: ' + (monitor.lastProbe ? serviceTime(monitor.lastProbe, true) + ' local' : 'none');
  }
  $('sourceTitle').textContent = monitor && data.simulated ? 'Simulated Premia log' : data.source;
  $('sourceContext').textContent = scope.mode === 'HISTORICAL'
    ? 'Replay only · time zone unknown' : `${scope.environment} · ${scope.site}`;
  $('window').textContent = poll.start && poll.end
    ? `${day(poll.start)} · ${wall(poll.start)} – ${poll.start.slice(0, 10) === poll.end.slice(0, 10) ? '' : day(poll.end) + ' '}${wall(poll.end)}`
    : 'No current window';
  $('readCount').textContent = ['UNAVAILABLE', 'NOT_CHECKED'].includes(poll.quality)
    ? 'No current reading' : `${numberLabel(poll.rowsRead, 'row')} · ${poll.added} new`;
  $('lastCheck').textContent = monitor && !monitor.configured ? 'Select a private profile and restart'
    : monitor && !monitor.readable ? (monitor.authenticated ? 'Check log access with the DBA' : 'Use Test connection first')
    : poll.trigger ? `${paths[poll.trigger]} · ${serviceTime(poll.checkedAt)} local` : 'Run the first controlled check';
  const interval = data.pollIntervalSeconds >= 60 && data.pollIntervalSeconds % 60 === 0
    ? `${data.pollIntervalSeconds / 60} min` : `${data.pollIntervalSeconds} s`;
  $('schedule').textContent = data.scheduled ? `Every ${interval}` : 'Manual only';
  tag($('quality'), complete && data.stale ? 'Stale' : qualityText[poll.quality], complete && !data.stale ? 'good' : 'pending');
  const notes = [monitor?.reason === poll.note ? '' : poll.note];
  if (data.deferred) notes.push('Some investigations were deferred. Check the affected cases and retry after a minute.');
  if (poll.late) notes.push(`${numberLabel(poll.late, 'late arrival')} in the overlap.`);
  if (poll.ambiguous) notes.push('Overlapping counts decreased. Earlier occurrences were retained; review possible changes.');
  if (scope.mode === 'CONNECTED' && (!complete || data.stale)) {
    notes.push('Current visibility is limited. Stored results do not confirm downtime.');
    if (monitor?.readable && data.stale && poll.quality !== 'PARTIAL') notes.push('Use Check now for a current reading.');
  }
  $('sourceNote').textContent = notes.filter(Boolean).join(' ');
  $('sourceNote').hidden = !$('sourceNote').textContent;
  $('freshness').textContent = `Last complete collection: ${poll.completedAt ? serviceTime(poll.completedAt, true) + ' local' : 'none'}`
    + ` · ${data.scheduled ? `Scheduled every ${interval}` : 'Manual checks only'} · Source windows exclude the end time.`;
  $('total').textContent = totals.total;
  $('leading').textContent = totals.leading06502;
  $('matches').textContent = totals.matches;
  $('financeCount').textContent = totals.total - totals.matches - totals.separate;
  $('separate').textContent = totals.separate;
  $('otherCount').textContent = totals.separate;
}

function renderQueue() {
  renderList(state.data.incidents, $('incidentList'), $('incidentCount'), 'incidents');
  renderList(state.data.candidates, $('candidateList'), $('candidateCount'), 'candidates');
}

function renderList(items, list, count, group) {
  const urgent = item => state.markers.get(item.id)?.urgent && item.status !== 'RESOLVED';
  const filtered = items.filter(item => !$('filter').value || item.status === $('filter').value)
    .sort((a, b) => Number(!!urgent(b)) - Number(!!urgent(a)));
  count.textContent = filtered.length;
  list.replaceChildren();
  for (const item of filtered) {
    const marker = state.markers.get(item.id);
    const ticket = element('button', null, urgent(item) ? 'ticket urgent' : 'ticket');
    ticket.type = 'button';
    ticket.setAttribute('aria-current', String(state.data.selected?.incident.id === item.id));
    const head = element('span', null, 'row');
    head.append(element('span', idLabel(item), 'ticket-id'), reviewTag(element('span'), item.status));
    ticket.append(head, element('strong', title(item)),
      element('span', `${numberLabel(item.occurrences, 'event')} · Last ${wall(item.lastSeen)}`, 'muted'));
    if (marker?.route) ticket.append(element('span',
      `${describe(marker.priority)} · ${describe(marker.route)}`, 'priority'));
    ticket.addEventListener('click', () => {
      if (state.busy) return;
      state.tab = 'matched';
      state.offset = 0;
      load(null, item.id, '');
    });
    list.append(ticket);
  }
  if (!filtered.length) list.append(element('p', items.length ? `No ${group} match this filter.` : `No ${group} recorded.`, 'muted'));
}

function clearDetail() {
  state.selected = null;
  state.archive = state.reviewKey = '';
  state.offset = 0;
  state.draft = 'RCA';
  state.tab = 'other';
  $('opinionPanel').open = false;
  $('question').value = $('draft').value = $('opinion').value = $('requested').value = '';
  for (const id of ['caseSource','preflight','incidentId','family','priorityTag','reviewState','occurrences','matchedCount','labels','first','last',
    'span','impact','codes','condition','financeNext','financeEvidence','financeLevel','suggestion','origin','explanation',
    'nextCheck','evidenceLevel','modelNote','basis','limits','missing','versions','investigationStatus','urgent',
    'planHeadline','planText','planStatus','finalHeadline','finalText','finalStatus','policyHeadline','policyText','policyRule',
    'reasons','level','facts','findings','enabledChecks','reviewed','draftEdit','mailCount','mailSummary','mailReason',
    'subject','body','suppression','outbox','historyList','eventRows','range']) $(id).replaceChildren();
}

function forgetMonitor() {
  // Invalidate requests still rendering in this tab, including a slow page of events.
  ++state.view;
  ++state.pageRequest;
  clearTimeout(state.refresh);
  state.data = null;
  state.markers.clear();
  clearDetail();
  for (const id of ['caseNav','detail','investigation','mailCard','draftPanel','runner','workspace']) $(id).hidden = true;
  for (const id of ['runResult','runSummary','incidentList','candidateList','incidentCount','candidateCount',
    'total','matches','leading','financeCount','separate','otherCount','window','readCount','sourceNote']) $(id).replaceChildren();
  busy(false);
}

async function verifyMonitor() {
  const before = state.data;
  if (!before) return true;
  if (!before.monitor?.readable) {
    if (before.monitor || document.hidden || document.activeElement?.closest('.queue, .investigation')) return true;
    try {
      const active = await api('monitor/lifecycle');
      if (state.data === before && active.localRevision !== before.localRevision) {
        await load();
        return false;
      }
    } catch {}
    return true;
  }
  try {
    const active = await api('monitor/lifecycle');
    if (state.data !== before) return false;
    const deadline = before.selected?.triage.packageValidUntil;
    if (active.visible && active.generation === before.generation && (!deadline || Date.parse(deadline) > Date.parse(active.now))) {
      if (active.localRevision !== before.localRevision && !document.activeElement?.closest('.queue, .investigation')) {
        await load();
        return false;
      }
      if (before.stale || Date.parse(before.poll.completedAt) > Date.parse(active.freshSince)) return true;
      // Age the reading even with focus in an editor. A GET keeps choices on the same review; it never polls Oracle.
      await load();
      return false;
    }
    forgetMonitor();
    await load(); // Only reload the public state. Never replay a mutation.
  } catch {
    if (state.data === before) {
      forgetMonitor();
      notice('Monitor status unavailable. Refresh this page to check the connection.', true);
    }
  }
  return false;
}

function renderDetail(data) {
  const detail = data.selected;
  $('empty').hidden = !!detail;
  $('caseNav').hidden = $('detail').hidden = $('mailCard').hidden = $('investigation').hidden = !detail;
  for (const button of tabs) button.hidden = !detail && button.dataset.tab !== 'other';
  if (!detail) {
    $('draftPanel').hidden = true;
    clearDetail();
    $('emptyMessage').textContent = data.poll.quality === 'UNAVAILABLE' || data.stale
      ? 'No confirmed reading is available. The source may still be operating.'
      : 'No events have been recorded in this scope.';
    return;
  }
  const { incident, evidence, brief, preview, notifications, history } = detail;
  const resolved = incident.status === 'RESOLVED';
  $('incidentId').textContent = `${idLabel(incident)} · Episode ${incident.episode}`;
  reviewTag($('reviewState'), incident.status);
  $('family').textContent = title(incident);
  $('eventTitle').textContent = incident.family === 'Candidate review' ? 'Candidate events' : 'Matching events';
  $('actions').hidden = resolved || detail.triage.archived;
  $('simulated').hidden = !data.simulated;
  const marker = state.markers.get(incident.id);
  $('priorityTag').hidden = !marker?.priority || marker.priority === 'UNASSESSED';
  if (marker?.priority) tag($('priorityTag'), describe(marker.priority), marker.urgent ? 'critical' : 'pending');
  $('ack').textContent = incident.status === 'ACKNOWLEDGED' ? 'Return to open' : 'Acknowledge';
  $('occurrences').textContent = $('matchedCount').textContent = incident.occurrences;
  $('labels').textContent = incident.labels;
  for (const [id, at] of [['first', incident.firstSeen], ['last', incident.lastSeen]]) {
    $(id).replaceChildren(wall(at), element('small', day(at)));
  }
  const seconds = Math.round((Date.parse(incident.lastSeen + 'Z') - Date.parse(incident.firstSeen + 'Z')) / 1000);
  $('span').textContent = seconds < 120 ? `${seconds} s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  $('impact').textContent = 'Counts represent logged events and distinct masked labels, not confirmed affected customers.';
  const panel = detail.triage;
  const finance = panel.facts.operation === 'FINANCIAL_POSTING';
  const source = data.monitor ? `${data.simulated ? 'Simulated · ' : ''}${data.scope.environment} · ${data.scope.site}`
    : data.scope.mode === 'SYNTHETIC' ? 'Simulated case' : modes[data.scope.mode];
  const closed = resolved && !panel.assessment;
  const provenance = panel.assessment ? describe(panel.assessment.result.origin) : closed ? 'Closed · No current assessment' : 'Pending';
  const context = panel.archived ? ' · Archive' : data.stale || data.poll.quality === 'PARTIAL' ? ' · Stored only'
    : resolved && panel.assessment ? ' · Resolved' : '';
  $('caseSource').textContent = `${source} · ${provenance}${context}`;
  for (const label of $('detail').querySelectorAll('.next strong')) label.textContent = resolved ? 'Recorded check' : 'Next check';
  for (const jump of jumps) {
    jump.disabled = ['opinionPanel','draftPanel'].includes(jump.dataset.jump) && !panel.assessment;
    if (jump.dataset.jump === 'detail') jump.textContent = (finance || brief) && !panel.archived && !resolved ? 'Next check' : 'Summary';
  }
  $('finance').hidden = !finance || panel.archived;
  if (finance && !panel.archived) {
    const full = incident.family !== 'Candidate review';
    const result = panel.assessment?.result;
    const linked = panel.link;
    $('impact').textContent = `Confirmed attempts: ${linked?.confirmedAttempts ?? 'unknown'} · `
      + `Confirmed documents: ${linked?.confirmedDocuments ?? 'unknown'} · `
      + (linked?.runAlias ? `Reviewed run link: ${linked.runAlias}` : 'No verified runner link');
    $('financeLevel').textContent = result?.level === 3 ? 'Level 3 · Immediate condition only'
      : full ? 'Level 2 · Reported rejection' : 'Level 1 · Partial signal';
    $('suggestion').textContent = full ? `Isolated case: ${describe(panel.floor)} minimum · ${panel.rule}` : 'Manual review';
    const codes = panel.facts.codes;
    const leading = codes.filter(code => code.startsWith('ORA-')).join(', ') || 'not disclosed';
    $('codes').textContent = `Leading: ${leading} · Wrapper: ${codes.includes('01-30000064') ? '01-30000064' : 'missing'}`
      + ` · Inner: ${codes.includes('FP-210023') ? 'FP-210023' : 'unconfirmed'}`;
    $('condition').textContent = full
      ? 'The finance header was rejected. The control reported unequal debit and credit totals. The underlying cause is unverified.'
      : 'The nested signature is incomplete. This record cannot establish a debit or credit mismatch.';
    $('financeNext').textContent = full
      ? 'Ask the finance owner for the event-time breakdown by posting group and currency, and the active comparison rule.'
      : 'Confirm the complete nested message and affected operation.';
    $('financeEvidence').textContent = result?.level === 3
      ? 'The reviewed package matches and a linked event-time group exceeded tolerance. This does not establish the upstream cause.'
      : full ? `${evidence.basis} ${evidence.limitation}` : 'Evidence from other records cannot complete this signature.';
  }
  $('brief').hidden = !brief || panel.archived || closed && brief.outcome === 'PENDING';
  if (brief) {
    tag($('evidenceLevel'), evidence.contradictory ? 'Conflict · hypothesis withdrawn'
      : brief.outcome === 'PENDING' ? 'Awaiting current checks'
      : evidence.level === 3 ? 'Level 3 · Linked case only' : 'Level 2 · Likely condition', 'info');
    $('origin').textContent = brief.outcome === 'OK' ? `${brief.origin} · ${brief.latencyMs} ms`
      : `Reviewed rule · ${incident.ruleOrigin.toLowerCase()}`;
    $('generate').hidden = !data.geminiEnabled || data.stale || !['COMPLETE', 'EMPTY'].includes(data.poll.quality);
    $('explanation').textContent = `${brief.content.summary} ${brief.content.hypothesis}`;
    $('nextCheck').textContent = brief.content.suggestedCheck;
    $('basis').textContent = evidence.basis + (evidence.caseTime ? ` Tester-assisted · ${day(evidence.caseTime)} ${wall(evidence.caseTime)}.` : '');
    $('limits').textContent = evidence.limitation;
    $('missing').textContent = brief.content.missingEvidence;
    $('modelNote').hidden = ['OK', 'DISABLED', 'READY', 'PENDING', 'WITHDRAWN'].includes(brief.outcome);
    $('modelNote').textContent = `Gemini: ${brief.outcome.toLowerCase().replaceAll('_', ' ')} (${brief.latencyMs} ms). Showing the reviewed rule.`;
  }
  renderInvestigation(detail);
  $('historyList').replaceChildren(...history.map(entry => {
    const item = element('li');
    item.append(reviewTag(element('span'), entry.status), element('span', serviceTime(entry.at, true) + ' local', 'muted'));
    return item;
  }));
  $('mailCount').textContent = notifications.length;
  const latest = notifications.at(-1);
  $('mailSummary').textContent = latest?.state === 'DRAFTED' ? numberLabel(notifications.length, 'grouped draft')
    : mailStates[latest?.state] || 'Preview only · no alert';
  $('mailReason').textContent = $('suppression').textContent = preview.suppression;
  $('subject').textContent = preview.subject;
  $('body').textContent = preview.body;
  $('outbox').replaceChildren(...notifications.map(entry => {
    const item = element('li');
    item.append(element('strong', entry.slot === 0 ? 'Initial' : `Reminder ${entry.slot}`),
      tag(element('span'), mailStates[entry.state], ['FAILED', 'UNKNOWN'].includes(entry.state) ? 'pending' : 'quiet'),
      element('span', serviceTime(entry.updatedAt, true) + ' local', 'muted'));
    return item;
  }));
}

function renderRecommendation(prefix, proposal, origin, stage, withdrawn) {
  const accepted = origin !== 'RULE_FALLBACK' && stage.status === 'ACCEPTED';
  $(prefix + 'Headline').textContent = accepted
    ? `${describe(proposal.category)} · ${describe(proposal.severity)}` : 'No AI recommendation';
  const requested = proposal.requests.map(describe).join(', ');
  const retryable = !accepted && stage.status !== 'NOT_RUN' && stage.status !== 'DISABLED' && !stage.status.startsWith('PREFLIGHT_');
  const nextHint = stage.cause && stage.cause.startsWith('HTTP_5') ? ' Click Retry AI to retry the provider.'
    : stage.cause === 'TIMEOUT' || stage.cause === 'BUDGET_EXHAUSTED' ? ' Click Retry AI when ready.'
    : retryable ? ' Check provider diagnostics or use local rules.' : '';
  $(prefix + 'Text').textContent = withdrawn ? 'Hypothesis withdrawn. Reconcile the conflicting evidence.'
    : accepted
    ? `${describe(proposal.verdict)}. Hypothesis: ${describe(proposal.hypothesis)}. Next: ${describe(proposal.nextCheck)}.`
      + (requested ? ` Requested: ${requested}.` : '')
      + (proposal.rationale ? ` Rationale: ${proposal.rationale}` : '')
      + (proposal.evidenceGap ? ` Missing info: ${proposal.evidenceGap}` : '')
      + (proposal.recommendedAction ? ` Resolution: ${proposal.recommendedAction}` : '')
    : `Use the local evidence and reviewed rules.${nextHint}`;
  const attemptMeta = stage.attempts > 1 ? ` · ${stage.attempts} attempts` : '';
  const httpMeta = stage.httpStatus != null ? ` · HTTP ${stage.httpStatus}` : '';
  const causeMeta = !accepted && stage.cause && stage.cause !== stage.status ? ` · ${describe(stage.cause)}` : '';
  $(prefix + 'Status').textContent = accepted
    ? `${describe(origin)} · ${stage.latencyMs} ms${attemptMeta}`
    : stage.status.startsWith('PREFLIGHT_') ? `Not sent · preflight failed${httpMeta}`
    : stage.status === 'NOT_RUN' ? 'Not run'
    : `${describe(stage.status)}${httpMeta}${causeMeta}${attemptMeta} · ${stage.latencyMs} ms`;
}

function renderInvestigation({ incident, triage: panel }) {
  const { assessment, archived, pending, revision, version, facts, history } = panel;
  const key = `${incident.id}/${revision}/${version}/${archived}`;
  const changed = key !== state.reviewKey;
  if (changed) {
    $('opinion').value = $('requested').value = '';
    if (!state.reviewKey.startsWith(`${incident.id}/`)) {
      $('opinionPanel').open = false;
      state.draft = 'RCA';
    }
    state.reviewKey = key;
  }
  const label = `Evidence ${revision} · Review ${version}`;
  const latest = history[0];
  const selection = $('versions');
  const resolved = incident.status === 'RESOLVED';
  const heading = resolved ? (assessment && !archived ? 'Assessment at closure' : 'Closed episode') : 'Current assessment';
  selection.replaceChildren(new Option(heading, ''));
  for (const entry of history) {
    if (!panel.stale && !panel.expired && !archived && entry.revision === revision && entry.version === version) continue;
    selection.add(new Option(`E${entry.revision} / R${entry.version} · ${describe(entry.kind)} · ${serviceTime(entry.at, true)}`,
      `${entry.revision}/${entry.version}`));
  }
  selection.value = state.archive;
  const closed = resolved && !assessment;
  $('checkEvidence').hidden = !panel.canRetry || !panel.canCheckEvidence;
  $('checkEvidence').disabled = !panel.canCheckEvidence;
  $('investigate').disabled = !panel.canInvestigate;
  $('reassess').disabled = !panel.writable || resolved || pending || archived;
  $('investigate').textContent = resolved ? 'Closed' : pending ? 'Investigating…' : panel.expired ? 'Recheck package'
    : panel.canRetry ? 'Retry AI' : panel.canCheckEvidence ? 'Check evidence' : 'Investigate';
  $('investigate').title = resolved ? 'Closed episodes are read-only' : panel.canInvestigate
    ? 'Start a bounded assessment' : 'Completed results are reused for this evidence';
  const summary = archived ? 'Read-only snapshot. The incident header and outbox show the current episode.'
    : closed ? 'Episode closed. ' + (panel.expired ? 'The package check expired. ' : 'Evidence changed after review. ')
      + (history.length ? 'Select a saved version to see the original assessment.' : 'No assessment was saved.')
    : panel.stale ? 'Evidence has changed. Use Check now to refresh the case.'
    : pending ? 'Investigation in progress. Collection remains available.'
    : panel.expired ? 'The package check expired. Prior versions remain in history. Recheck after a complete monitor read.'
    : !assessment ? 'No completed decision yet. Use Investigate when available.'
    : `Saved ${serviceTime(latest?.at, true)} by ${latest?.reviewer}.`;
  $('investigationStatus').textContent = `${label} · ${summary}`
    + (panel.packageValidUntil ? ` Package check valid until ${serviceTime(panel.packageValidUntil, true)} local.` : '')
    + (!archived && !panel.providerEnabled ? ' Live investigation disabled.' : '');
  const probe = assessment?.plan.preflight || assessment?.decision.preflight;
  $('preflight').hidden = !probe;
  $('preflight').textContent = !probe ? '' : `Preflight · ${describe(probe.origin)} · `
    + (probe.status === 'REUSED' ? 'Reused original acceptance' : describe(probe.status))
    + ` · ${probe.latencyMs} ms · fictitious input only`;
  $('urgent').hidden = !panel.urgent;
  $('urgent').textContent = 'Critical · alert candidate flagged independently of AI or INIA.';
  $('facts').textContent = `${describe(panel.basis)} · ${describe(facts.operation)} · ${facts.signals.map(describe).join(', ')} · `
    + `${facts.codes.join(' · ') || 'No approved codes'} · ${numberLabel(facts.events, 'event')}, `
    + `${numberLabel(facts.referenceLabels, 'masked label')}, ${facts.spanSeconds} s.`;
  const findings = assessment?.result.findings || panel.confirmed;
  const displayed = { ...findings };
  const posting = facts.operation === 'FINANCIAL_POSTING';
  const full = posting && !facts.signals.includes('INCOMPLETE_POSTING_SIGNATURE');
  for (const option of $('requested').options) {
    const isGL = ['GL_PACKAGE_RULE', 'FINANCE_RECONCILIATION'].includes(option.value);
    const isPremium = ['PACKAGE_RULE', 'ENDORSEMENT_PAIR'].includes(option.value);
    option.hidden = option.disabled = (isGL && !full) || (posting && isPremium);
  }
  if (full) for (const key of ['GL_PACKAGE_RULE', 'FINANCE_RECONCILIATION']) {
    if (!panel.enabled.includes(key) && !displayed[key]) displayed[key] = 'CHECK_UNAVAILABLE';
  }
  if (facts.operation === 'PREMIUM_ALLOCATION' && facts.codes.includes('20039015') && facts.codes.includes('20048214')) {
    for (const key of ['PACKAGE_RULE', 'ENDORSEMENT_PAIR']) {
      if (!panel.enabled.includes(key) && !displayed[key]) displayed[key] = 'CHECK_UNAVAILABLE';
    }
  }
  $('findings').replaceChildren(...Object.entries(displayed).map(([name, value]) => {
    const row = element('div');
    const issue = /UNAVAILABLE|INCONCLUSIVE|CHANGED|CONTRADICTS|UNREACHABLE|UNCLEAR|NO_GROUP_DIFFERENCE/.test(value);
    row.append(element('dt', describe(name)), element('dd', describe(value), issue ? 'missing' : ''));
    return row;
  }));
  const remaining = panel.enabled.filter(name => !findings[name]).map(describe);
  $('enabledChecks').textContent = remaining.length ? 'Available on request: ' + remaining.join(', ')
    : 'No additional checks authorised. Missing evidence is not a zero result.';
  $('decisionBody').hidden = $('draftPanel').hidden = $('opinionPanel').hidden = !assessment;
  $('level').textContent = assessment ? `Level ${assessment.result.level}` : closed ? 'No current assessment' : 'Pending';
  if (!assessment) {
    $('draft').value = $('question').value = '';
    for (const id of ['planHeadline','planText','planStatus','finalHeadline','finalText','finalStatus',
      'policyHeadline','policyText','policyRule','reasons','reviewed','draftEdit']) $(id).replaceChildren();
    return;
  }
  const result = assessment.result;
  const withdrawn = facts.operation === 'PREMIUM_ALLOCATION'
    && (findings.PACKAGE_RULE === 'PACKAGE_CHANGED' || findings.ENDORSEMENT_PAIR === 'PAIR_CONTRADICTS');
  renderRecommendation('plan', result.before, assessment.firstOrigin, assessment.plan, withdrawn);
  renderRecommendation('final', result.after, result.origin, assessment.decision, withdrawn);
  $('policyHeadline').textContent = `${describe(result.severity)} · ${describe(result.route)}`;
  $('policyText').textContent = `${describe(result.verdict)} · ${describe(result.category)}. INIA: ${describe(result.inaia)}.`;
  $('policyRule').textContent = `Minimum: ${describe(panel.floor)} · ${panel.rule}`;
  $('reasons').replaceChildren(...result.reasons.map(reason => element('li', reason)));
  $('question').value = assessment.question;
  $('simulationNote').hidden = !state.data.simulated;
  $('reviewed').textContent = assessment.reviewedAt
    ? `${describe(result.inaia)}${assessment.request ? ' · ' + describe(assessment.request) : ''}`
      + `${assessment.manualOnly ? ' · Manual follow-up' : ''} · ${assessment.reviewer} · ${serviceTime(assessment.reviewedAt, true)}`
    : 'Not consulted. This optional step does not delay triage.';
  for (const id of ['opinion', 'requested']) $(id).disabled = !panel.writable;
  $('skipReview').disabled = !panel.writable || (!!assessment.reviewedAt && result.inaia === 'NOT_CONSULTED');
  updateChoice();
  if (changed) {
    $('draftEdit').replaceChildren(...Object.entries(panel.editOptions).map(([value, text]) => new Option(text, value)));
  }
  renderDraft(changed);
}

function updateChoice() {
  const need = $('opinion').value === 'NEEDS_DATA';
  $('requestedLabel').hidden = !need;
  const panel = state.data.selected.triage;
  const previous = panel.assessment;
  const duplicate = previous.reviewedAt && previous.result.inaia === $('opinion').value
    && (!need || (previous.manualOnly ? 'MANUAL' : previous.request) === $('requested').value);
  $('recordReview').disabled = !panel.writable || !$('opinion').value || (need && !$('requested').value) || !!duplicate;
}

function renderDraft(reset) {
  const panel = state.data.selected.triage;
  const { edits, result } = panel.assessment;
  for (const button of draftTabs) button.setAttribute('aria-pressed', String(button.dataset.draft === state.draft));
  $('draft').value = result.drafts[state.draft.toLowerCase()];
  const saved = edits[state.draft] || 'NONE';
  if (reset) $('draftEdit').value = saved;
  $('draftEdit').disabled = !panel.writable;
  $('saveEdit').disabled = !panel.writable || $('draftEdit').value === saved;
}

function copyAllowed() {
  const data = state.data;
  return !state.copyBlocked && !!data?.selected?.reviewToken && !!data.selected.triage.assessment
    && (!data.monitor || (!data.stale && ['COMPLETE', 'EMPTY'].includes(data.poll.quality)));
}

async function copyText(id) {
  const { data, view } = state;
  const text = $(id).value;
  const unchanged = () => data === state.data && view === state.view && $(id).value === text;
  if (state.busy || !text || !copyAllowed() || !await verifyMonitor() || !unchanged() || state.busy) return;
  busy(true);
  try {
    // A different tab can amend the advice without changing monitor generation or freshness.
    // Verify the displayed version with a local GET, never a source poll or a repeated mutation.
    const latest = await api(`dashboard?incidentId=${data.selected.incident.id}`).catch(() => null);
    if (!unchanged()) return;
    if (latest?.selected?.reviewToken !== data.selected.reviewToken) {
      state.copyBlocked = true;
      if (data.monitor && latest?.generation !== data.generation) {
        forgetMonitor();
        if (latest) await load();
      }
      notice('Could not confirm the current review. Refresh the case before copying.', true);
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      if (unchanged()) notice(id === 'question' ? 'Masked question copied. Review it before pasting into INAIA.' : 'Review draft copied.');
    } catch {
      if (!unchanged()) return;
      $(id).focus();
      $(id).select();
      notice('Clipboard unavailable. The text is selected; use Ctrl+C to copy it.', true);
    }
  } finally {
    if (view === state.view) busy(false);
  }
}

function triageAction(action) {
  const { incident, triage } = state.data.selected;
  const permitted = action === 'investigate' ? triage.canInvestigate : action === 'evidence' ? triage.canCheckEvidence : triage.writable;
  if (permitted && !state.busy) load(`triage/${incident.id}/${triage.revision}/${triage.version}/${action}`);
}

function eventRow(event) {
  const row = element('tr');
  const time = element('td', wall(event.at));
  time.append(element('small', day(event.at)));
  if (event.late) time.append(tag(element('span'), 'Late', 'pending'));
  const category = element('td', categories[event.category] || 'Other');
  if (event.classification === 'CANDIDATE') category.append(tag(element('span'), 'Review candidate', 'pending'));
  if (event.classification === 'UNASSIGNED') category.append(tag(element('span'), 'Unassigned · verify episode', 'pending'));
  const observed = element('td', event.observed ? serviceTime(event.observed, true) : 'Unknown');
  if (event.path) observed.append(element('small', paths[event.path]));
  row.append(time, element('td', event.leading || '—'), element('td', event.codes.join(' · ') || '—'),
    category, element('td', event.label || '—'), observed);
  return row;
}

async function showTab(name, offset = 0) {
  state.tab = name;
  state.offset = offset;
  const request = ++state.pageRequest;
  for (const button of tabs) button.setAttribute('aria-pressed', String(button.dataset.tab === name));
  $('eventPane').hidden = !['matched', 'other'].includes(name);
  $('historyPane').hidden = name !== 'history';
  $('emailPane').hidden = name !== 'email';
  if ($('eventPane').hidden) return;
  const id = name === 'matched' ? `&incidentId=${state.data.selected.incident.id}` : '';
  const body = $('eventRows');
  body.replaceChildren();
  $('pageControls').hidden = true;
  try {
    const page = await api(`events?offset=${offset}${id}`);
    if (request !== state.pageRequest) return;
    body.replaceChildren(...page.rows.map(eventRow));
    if (!page.rows.length) body.insertRow().insertCell().append('No events in this group.');
    $('pageControls').hidden = page.total <= 50;
    $('previous').disabled = offset === 0;
    $('next').disabled = offset + page.rows.length >= page.total;
    $('range').textContent = `${offset + 1}–${offset + page.rows.length} of ${page.total}`;
  } catch (error) {
    if (request === state.pageRequest) notice(error.message, true);
  }
}

function busy(active) {
  state.busy = active;
  $('versions').disabled = active || $('versions').length < 2;
  $('copyDraft').disabled = $('copyQuestion').disabled = active || !copyAllowed();
  $('ack').disabled = $('resolve').disabled = active || !state.data?.selected?.reviewToken;
  $('generate').disabled = active || !state.data?.geminiEnabled;
  $('checkNow').disabled = active || !state.data;
  const monitor = state.data?.monitor;
  $('connect').disabled = active || !monitor?.configured || monitor.readable;
  $('disconnect').disabled = active || !monitor?.authenticated;
  if (monitor && !monitor.readable) $('checkNow').disabled = true;
  $('workspace').setAttribute('aria-busy', String(active));
}

async function load(action = null, selected = state.selected, archive = state.archive) {
  if (state.busy) return;
  const view = state.view;
  clearTimeout(state.refresh);
  busy(true);
  try {
    if (action) {
      notice(action.startsWith('monitor/') ? 'Updating the monitor connection…' :
        action === 'check' ? 'Checking the selected source…' : action.endsWith('explain')
        ? 'Requesting a validated explanation…' : 'Saving the review action…');
      await api(action, 'POST');
      if (view !== state.view) return;
      if (action.startsWith('monitor/') || action === 'check' && state.data?.monitor) {
        selected = null;
        archive = '';
        state.offset = 0;
      }
    }
    const query = new URLSearchParams();
    if (selected != null) query.set('incidentId', selected);
    if (archive) {
      const [revision, version] = archive.split('/');
      query.set('revision', revision);
      query.set('version', version);
    }
    const previous = state.data;
    const next = await api('dashboard' + (query.size ? `?${query}` : ''));
    if (view !== state.view) return;
    // Commit the navigation only when its dashboard arrives. A failed read leaves the displayed review selected.
    state.selected = next.selected?.incident.id === selected ? selected : null;
    state.archive = next.selected?.triage.archived ? archive : '';
    state.data = next;
    state.copyBlocked = false;
    if (previous?.monitor && previous.generation !== next.generation) monitorChannel?.postMessage('check');
    if (!previous?.selected && state.data.selected) state.tab = 'matched';
    state.markers = new Map(state.data.markers.map(item => [item.id, item]));
    renderSource(state.data);
    renderQueue();
    renderDetail(state.data);
    $('workspace').hidden = false;
    if (action?.startsWith('triage/') && state.data.selected) {
      notice(state.data.selected.triage.pending ? 'Investigation queued. You can continue working.' : 'Local review saved.');
    } else notice();
    await showTab(state.tab, state.offset);
  } catch (error) {
    if (view !== state.view) return;
    if (state.data?.monitor && error instanceof TypeError) {
      forgetMonitor();
      notice('Monitor unavailable. Refresh this page to verify the connection.', true);
      return;
    }
    notice(error instanceof TypeError ? 'Local service unavailable. Any displayed data is from the last successful refresh.' : error.message, true);
  } finally {
    if (view === state.view) {
      busy(false);
      if (state.data?.selected?.triage.pending) {
        state.refresh = setTimeout(() => { if (!document.hidden) load(); }, 2000);
      }
    }
  }
}

function incidentAction(action) {
  if (state.data?.selected) load(`incidents/${state.data.selected.incident.id}/${action}`);
}

$('filter').addEventListener('change', renderQueue);
for (const button of jumps) button.addEventListener('click', () => {
  const section = $(button.dataset.jump);
  if (section.hidden) return;
  if (section.tagName === 'DETAILS') section.open = true;
  (section.querySelector(':scope > summary') || section).focus({preventScroll: true});
  section.scrollIntoView({block:'start'});
});
$('connect').addEventListener('click', () => load('monitor/connect'));
$('disconnect').addEventListener('click', () => load('monitor/disconnect'));
$('checkNow').addEventListener('click', () => load('check'));
$('ack').addEventListener('click', () => incidentAction(
  state.data.selected.incident.status === 'ACKNOWLEDGED' ? 'review/OPEN' : 'review/ACKNOWLEDGED'));
$('resolve').addEventListener('click', () => {
  if (window.confirm('Resolve this incident? Replaying existing events will not reopen it.')) incidentAction('review/RESOLVED');
});
$('generate').addEventListener('click', () => incidentAction('explain'));
$('investigate').addEventListener('click', () => {
  const panel = state.data.selected.triage;
  triageAction(panel.canCheckEvidence && !panel.canRetry ? 'evidence' : 'investigate');
});
$('checkEvidence').addEventListener('click', () => triageAction('evidence'));
$('reassess').addEventListener('click', () => {
  const incident = state.data?.selected?.incident;
  if (incident && !state.busy && window.confirm(`Re-assess LP-${incident.id}? The accepted decision stays in history; a new version is saved.`)) {
    incidentAction(`reassess`);
  }
});
$('versions').addEventListener('change', () => {
  const requested = $('versions').value;
  $('versions').value = state.archive;
  if (!state.busy) load(null, state.data.selected.incident.id, requested);
});
$('opinion').addEventListener('change', updateChoice);
$('requested').addEventListener('change', updateChoice);
$('copyQuestion').addEventListener('click', () => copyText('question'));
$('skipReview').addEventListener('click', () => triageAction('inaia/NOT_CONSULTED/NONE'));
$('recordReview').addEventListener('click', () => {
  const opinion = $('opinion').value;
  triageAction(`inaia/${opinion}/${opinion === 'NEEDS_DATA' ? $('requested').value : 'NONE'}`);
});
for (const button of draftTabs) button.addEventListener('click', () => {
  state.draft = button.dataset.draft;
  renderDraft(true);
});
$('copyDraft').addEventListener('click', () => copyText('draft'));
$('draftEdit').addEventListener('change', () => renderDraft(false));
$('saveEdit').addEventListener('click', () => triageAction(`draft/${state.draft}/${$('draftEdit').value}`));
for (const button of tabs) button.addEventListener('click', () => showTab(button.dataset.tab));
$('openMail').addEventListener('click', () => {
  showTab('email');
  $('records').scrollIntoView({ block: 'nearest' });
});
$('previous').addEventListener('click', () => showTab(state.tab, Math.max(0, state.offset - 50)));
$('next').addEventListener('click', () => showTab(state.tab, state.offset + 50));
monitorChannel?.addEventListener('message', verifyMonitor);
document.addEventListener('visibilitychange', () => { if (!document.hidden && !state.busy) verifyMonitor(); });
setInterval(() => { if (!state.busy) verifyMonitor(); }, 2000);
load();
setInterval(() => {
  if (!document.hidden && !state.busy && !document.activeElement.closest('.queue, .investigation')) load();
}, 60_000);

async function loadCustomRules() {
  try {
    const res = await fetch('/api/rules', { credentials: 'same-origin' });
    if (!res.ok) return;
    const list = await res.json();
    const tbody = $('customRulesRows');
    tbody.replaceChildren();
    if (!list.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 8;
      td.textContent = 'No custom or saved decision rules yet.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    for (const r of list) {
      const tr = document.createElement('tr');
      for (const val of [r.site || 'ALL', r.matchCode, r.category, r.severity, r.route, r.source, r.recommendedAction]) {
        const td = document.createElement('td');
        td.textContent = val || '';
        tr.appendChild(td);
      }
      const tdAct = document.createElement('td');
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = 'Delete';
      del.addEventListener('click', async () => {
        const dRes = await fetch(`/api/rules/${r.id}/delete`, {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'X-CSRF-TOKEN': state.data?.csrf || '' }
        });
        if (dRes.ok) {
          $('ruleStatus').textContent = `Deleted rule for ${r.matchCode}.`;
          loadCustomRules();
        }
      });
      tdAct.appendChild(del);
      tr.appendChild(tdAct);
      tbody.appendChild(tr);
    }
  } catch { /* ignore transient offline */ }
}

$('customRuleForm')?.addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const payload = {
    site: $('ruleSite')?.value || 'ALL',
    matchCode: $('ruleCode').value.trim(),
    category: $('ruleCategory').value.trim(),
    severity: $('ruleSeverity').value,
    route: $('ruleRoute').value,
    recommendedAction: $('ruleAction').value.trim(),
    source: 'SUPPORT_CUSTOM'
  };
  const res = await fetch('/api/rules', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': state.data?.csrf || '' },
    body: JSON.stringify(payload)
  });
  if (res.ok) {
    $('ruleStatus').textContent = `Saved custom rule for ${payload.matchCode.toUpperCase()}.`;
    $('ruleCode').value = '';
    $('ruleAction').value = '';
    loadCustomRules();
  } else {
    $('ruleStatus').textContent = `Failed to save rule (HTTP ${res.status}).`;
  }
});

$('saveDecisionAsRule')?.addEventListener('click', async () => {
  const sel = state.data?.selected;
  const assessment = sel?.triage?.assessment?.result;
  const codes = sel?.triage?.facts?.codes || [];
  if (!assessment || !codes.length) {
    $('ruleStatus').textContent = 'Select an assessed incident with an error code first.';
    return;
  }
  const code = codes.find(c => !c.startsWith('ORA-')) || codes[0];
  const payload = {
    matchCode: code,
    category: assessment.category || 'FINANCE_CONTROL',
    severity: assessment.severity || 'MEDIUM',
    route: assessment.route || 'ANALYST_REVIEW',
    recommendedAction: assessment.before?.recommendedAction || 'Follow verified incident decision.',
    source: 'LEARNED_DECISION'
  };
  const res = await fetch('/api/rules', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': state.data?.csrf || '' },
    body: JSON.stringify(payload)
  });
  if (res.ok) {
    $('ruleStatus').textContent = `Saved decision for ${code} as a reusable rule.`;
    loadCustomRules();
  } else {
    $('ruleStatus').textContent = `Could not save decision as rule (HTTP ${res.status}).`;
  }
});

loadCustomRules();

async function loadMailHistory() {
  try {
    const res = await fetch('/api/mail/history', { credentials: 'same-origin' });
    if (!res.ok) return;
    const list = await res.json();
    const tbody = $('mailHistoryRows');
    if (!tbody) return;
    tbody.replaceChildren();
    if (!list.length) {
      const tr = document.createElement('tr');
      const td = document.createElement('td');
      td.colSpan = 6;
      td.textContent = 'No alert emails dispatched yet.';
      tr.appendChild(td);
      tbody.appendChild(tr);
      return;
    }
    for (const m of list) {
      const tr = document.createElement('tr');
      for (const val of [m.sentAt, `LP-${m.incidentId}`, m.severity, m.mode, m.status, m.detail]) {
        const td = document.createElement('td');
        td.textContent = val || '';
        tr.appendChild(td);
      }
      tbody.appendChild(tr);
    }
  } catch { /* ignore transient offline */ }
}

$('sendAlertMail')?.addEventListener('click', async () => {
  const id = state.data?.selected?.incident?.id;
  if (!id) {
    $('mailDispatchStatus').textContent = 'Select an incident first.';
    return;
  }
  $('mailDispatchStatus').textContent = 'Dispatching alert email...';
  const res = await fetch(`/api/incidents/${id}/alert-mail`, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'X-CSRF-TOKEN': state.data?.csrf || '' }
  });
  if (res.ok) {
    const d = await res.json();
    $('mailDispatchStatus').textContent = `Alert ${d.status} (${d.mode}): ${d.detail}`;
    loadMailHistory();
  } else {
    $('mailDispatchStatus').textContent = `Failed to dispatch alert (HTTP ${res.status}).`;
  }
});

let cachedServerLogs = [];

function renderServerLogRows() {
  const tb = $('serverLogRows');
  if (!tb) return;
  const filter = $('opsSevFilter')?.value || 'ALL';
  const filtered = cachedServerLogs.filter(f => {
    if (filter === 'UNDER_HIGH') return f.severity === 'LOW' || f.severity === 'MEDIUM';
    if (filter === 'HIGH_CRIT') return f.severity === 'HIGH' || f.severity === 'CRITICAL';
    return true;
  });
  tb.replaceChildren();
  if (!filtered.length) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 10;
    td.textContent = cachedServerLogs.length
      ? 'No findings match the selected severity filter.'
      : 'Click "Ingest & Analyze Server Logs" to analyze Mada or Primary logs.';
    tr.appendChild(td);
    tb.appendChild(tr);
    return;
  }
  for (const f of filtered) {
    const tr = document.createElement('tr');
    const ticketInfo = [f.ticketTitle, f.recommendedAction].filter(Boolean).join(' — ');
    for (const v of [f.site, `${f.envMode} (${f.sourceOrigin || 'REPLAY'})`, f.signatureKey, f.severity, f.route,
      String(f.occurrences), f.cacheHit ? 'HIT' : 'MISS', f.iniaNote, ticketInfo, f.rcaSummary]) {
      const td = document.createElement('td');
      td.textContent = v || '';
      tr.appendChild(td);
    }
    tb.appendChild(tr);
  }
}

$('opsSevFilter')?.addEventListener('change', renderServerLogRows);

async function loadHackathonOps() {
  try {
    const [logsRes, reconRes, histRes, iniaRes] = await Promise.all([
      fetch('/api/sites/ALL/logs', { credentials: 'same-origin' }),
      fetch('/api/recon', { credentials: 'same-origin' }),
      fetch('/api/history', { credentials: 'same-origin' }),
      fetch('/api/inia/status', { credentials: 'same-origin' })
    ]);
    if (iniaRes.ok) {
      const inia = await iniaRes.json();
      if ($('iniaModeBadge')) $('iniaModeBadge').textContent = `INIA: ${inia.mode}`;
    }
    if (logsRes.ok && $('serverLogRows')) {
      cachedServerLogs = await logsRes.json();
      renderServerLogRows();
    }
    if (reconRes.ok && $('reconRows')) {
      const data = await reconRes.json();
      const tb = $('reconRows');
      tb.replaceChildren();
      const runs = data.runs || [];
      if (!runs.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td'); td.colSpan = 8; td.textContent = 'Click "Run SQL DB Recon" to execute real SQL reconciliation check.';
        tr.appendChild(td); tb.appendChild(tr);
      } else {
        for (const r of runs) {
          const tr = document.createElement('tr');
          for (const v of [r.checkedAt, r.checkName, r.tableName, `${r.sqlEngine || 'H2_SQL_LIVE'} (${r.queryMs || 1}ms)`,
            String(r.recordsFound), r.severity, r.alertStatus, r.summary]) {
            const td = document.createElement('td'); td.textContent = v || ''; tr.appendChild(td);
          }
          tb.appendChild(tr);
        }
      }
    }
    if (histRes.ok && $('historyCacheRows')) {
      const hist = await histRes.json();
      const tb = $('historyCacheRows');
      tb.replaceChildren();
      if (!hist.length) {
        const tr = document.createElement('tr');
        const td = document.createElement('td'); td.colSpan = 7; td.textContent = 'No cached RCA decisions yet.';
        tr.appendChild(td); tb.appendChild(tr);
      } else {
        for (const h of hist) {
          const tr = document.createElement('tr');
          for (const v of [h.signatureKey, h.site, h.severity, h.route, String(h.hitCount), h.source, h.rcaSummary]) {
            const td = document.createElement('td'); td.textContent = v || ''; tr.appendChild(td);
          }
          tb.appendChild(tr);
        }
      }
    }
  } catch { /* ignore transient offline */ }
}

$('runMadaIngest')?.addEventListener('click', async () => {
  const site = $('opsSite')?.value || 'MADA';
  const envMode = $('opsEnvMode')?.value || 'DEMO_REPLAY';
  const dryRun = Boolean($('opsDryRun')?.checked);
  const logText = $('opsCustomLog')?.value?.trim() || null;
  $('opsStatus').textContent = `Ingesting ${site} logs (${envMode})...`;
  const res = await fetch(`/api/sites/${site}/ingest`, {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': state.data?.csrf || '' },
    body: JSON.stringify({ envMode, logText, dryRun })
  });
  if (res.ok) {
    const out = await res.json();
    $('opsStatus').textContent = `${out.site} (${out.envMode} · ${out.sourceOrigin}): parsed ${out.linesParsed} events into ${out.uniquePatterns} patterns · ${out.cacheHits} cache hit(s) · ${out.criticalAlerts} critical alert(s).`;
    loadHackathonOps(); loadMailHistory();
  } else {
    $('opsStatus').textContent = `Ingest failed (HTTP ${res.status}).`;
  }
});

$('runLmrecirssRecon')?.addEventListener('click', async () => {
  const checkName = $('opsReconCheck')?.value || 'LMRECIRSS_MONTH_END';
  const envMode = $('opsEnvMode')?.value || 'DEMO_REPLAY';
  const dryRun = Boolean($('opsDryRun')?.checked);
  $('opsStatus').textContent = `Executing SQL DB recon ${checkName} (${envMode})...`;
  const res = await fetch('/api/recon/run', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': state.data?.csrf || '' },
    body: JSON.stringify({ checkName, envMode, dryRun })
  });
  if (res.ok) {
    const out = await res.json();
    $('opsStatus').textContent = `SQL Recon [${out.sqlEngine}, ${out.queryMs}ms] ${out.tableName}: ${out.recordsFound} record(s) · ${out.severity} · ${out.alertStatus}`;
    loadHackathonOps(); loadMailHistory();
  } else {
    $('opsStatus').textContent = `DB Recon failed (HTTP ${res.status}).`;
  }
});

$('runIniaCheck')?.addEventListener('click', async () => {
  const site = $('opsSite')?.value || 'MADA';
  const sig = site === 'MADA' ? 'WFLY_DEPLOY_FAILURE' : 'FP-210023';
  const res = await fetch('/api/inia/check', {
    method: 'POST', credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', 'X-CSRF-TOKEN': state.data?.csrf || '' },
    body: JSON.stringify({ site, signature: sig, currentSeverity: 'HIGH' })
  });
  if (res.ok) {
    const out = await res.json();
    $('opsStatus').textContent = `INIA ${out.inheritedRule} (${out.mode}, conf ${Math.round(out.confidence * 100)}%): ${out.recommendedSeverity}/${out.recommendedRoute} — ${out.rationale}`;
  } else {
    $('opsStatus').textContent = `INIA check failed (HTTP ${res.status}).`;
  }
});

loadHackathonOps();

loadMailHistory();
