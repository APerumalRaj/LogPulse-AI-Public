// Exercise the executable artifact in separate JVMs. No browser, npm, Oracle, model or sender.
import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {join} from 'node:path';
import {createInterface} from 'node:readline';
import {fileURLToPath} from 'node:url';

const java = process.argv[2] || 'java';
const platform = input => Object.fromEntries(Object.keys(input)
  .filter(name => /^(systemroot|windir|temp|tmp|comspec|systemdrive|path|home|userprofile|localappdata|appdata)$/i.test(name))
  .map(name => [name, input[name]]));
assert.deepEqual(platform({LP_PRIVATE_SENTINEL: 'SYNTHETIC', JAVA_TOOL_OPTIONS: 'SYNTHETIC',
  SPRING_APPLICATION_JSON: 'SYNTHETIC', Path: 'test'}), {Path: 'test'});
const clean = platform(process.env);
const version = spawnSync(java, ['-version'], {encoding: 'utf8', env: clean});
assert.match(version.stderr || '', /version "(?:17|21)[."]/, 'Use an approved JDK 17 or 21 for this child process');
const target = fileURLToPath(new URL('../../target/', import.meta.url));
const jar = join(target, 'logpulse-connected-1.0.0.jar');
const state = mkdtempSync(join(target, 'packaged-test-'));

async function run(mode, verify, site = 'BETA') {
  const child = spawn(java, ['-jar', jar, '--server.port=0', '--logpulse.state-dir=./private', `--logpulse.mode=${mode}`], {
    cwd: state, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'], timeout: 90000,
    env: {...clean, LP_SYNTHETIC_SITE: site, LP_ORACLE_APPROVED: 'false', LP_ENVIRONMENT: '',
      LP_GEMINI_ENABLED: 'false', LP_CASE_REVIEWED: 'false', LP_IMPACT_REVIEWED: 'false', LP_PACKAGE_REVIEWED: 'false',
      LP_TRIAGE_FACTS_APPROVED: 'false', LP_REVIEWER_ALIAS: 'SMOKE_ANALYST'}
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  try {
    for await (const line of createInterface({input: child.stdout})) {
      const base = /^LogPulse ready \| (http:\/\/127\.0\.0\.1:\d+)\/$/.exec(line)?.[1];
      if (!base) continue;
      const get = path => fetch(base + path, {redirect: 'error', signal: AbortSignal.timeout(8000)});
      const page = await get('/');
      assert.equal(page.status, 200);
      assert.match(await page.text(), /Incident review/);
      const response = await get('/api/dashboard');
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.equal(data.scope.mode, mode);
      assert.equal(data.geminiEnabled, false);
      const cookie = response.headers.get('set-cookie').split(';')[0];
      const post = async (route, reviewToken) => {
        const headers = {cookie, origin: base, 'X-CSRF-TOKEN': data.csrf};
        if (reviewToken) headers['X-Review-Version'] = reviewToken;
        const result = await fetch(`${base}/api/${route}`, {method: 'POST', redirect: 'error',
          headers, signal: AbortSignal.timeout(8000)});
        assert.equal(result.status, 204);
      };
      await verify(data, get, post);
      return;
    }
    throw new Error(`Packaged ${mode} service did not become ready`);
  } finally {
    // Terminate only this disposable JVM, then reopen the same file store in the next JVM.
    if (child.exitCode === null) child.kill();
    await closed;
  }
}

try {
  await run('HISTORICAL', async (data, get, post) => {
    assert.deepEqual(data.totals, {total: 8, leading06502: 7, matches: 5, labels: 5, separate: 3});
    const id = data.selected.incident.id;
    assert.equal(data.selected.evidence.level, 2);
    assert.equal(data.selected.brief.origin, 'Rule');
    assert.equal(data.selected.triage.assessment.result.origin, 'RULE_FALLBACK');
    assert.equal(data.selected.triage.facts.spanSeconds, 79);
    assert.equal(data.candidates.length, 3);
    assert.equal((await (await get(`/api/events?incidentId=${id}`)).json()).total, 5);
    assert.equal((await (await get('/api/events')).json()).total, 3);
    await post(`incidents/${id}/review/ACKNOWLEDGED`, data.selected.reviewToken);
    const acknowledged = (await (await get(`/api/dashboard?incidentId=${id}`)).json()).selected;
    assert.equal(acknowledged.incident.status, 'ACKNOWLEDGED');
    assert.notEqual(acknowledged.reviewToken, data.selected.reviewToken);
    await post(`incidents/${id}/review/RESOLVED`, acknowledged.reviewToken);
    await post('check');
    const replay = await (await get('/api/dashboard')).json();
    assert.equal(replay.poll.added, 0);
    assert.equal(replay.selected.notifications.length, 1);
  });
  console.log('PASS | Packaged replay, review actions and duplicate poll');
  await run('SYNTHETIC', async data => {
    assert.equal(data.totals.matches, 3);
    assert.equal(data.totals.labels, 2);
    assert.equal(data.selected.incident.ruleOrigin, 'SITE');
    assert.equal(data.selected.incident.status, 'OPEN');
    assert.equal(data.selected.notifications.length, 1);
  });
  console.log('PASS | Isolated synthetic site and override');
  await run('CONNECTED', async data => {
    assert.equal(data.poll.quality, 'UNAVAILABLE');
    assert.equal(data.scheduled, false);
    assert.equal(data.totals.total, 0);
    assert.equal(data.selected, null);
  });
  console.log('PASS | Unconfigured connected mode has no replay data');
  await run('HISTORICAL', async data => {
    assert.equal(data.poll.added, 0);
    assert.equal(data.selected.incident.status, 'RESOLVED');
    assert.equal(data.selected.history.length, 3);
    assert.equal(data.selected.notifications.length, 1);
    assert.equal(data.selected.notifications[0].state, 'DRAFTED');
  });
  console.log('PASS | Restart retained the resolved episode, three transitions and one draft');
  let urgentId;
  await run('SYNTHETIC', async (data, get, post) => {
    assert.equal(data.scope.site, 'LAB_TRIAGE');
    assert.equal(data.candidates.length, 4);
    assert.equal(data.selected.triage.urgent, true);
    assert.equal(data.selected.triage.assessment.result.route, 'ALERT_CANDIDATE');
    assert.equal(data.selected.triage.assessment.result.origin, 'RULE_FALLBACK');
    urgentId = data.selected.incident.id;
    const id = data.markers.find(i => i.operation === 'POLICY_APPROVAL').id;
    const validation = (await (await get(`/api/dashboard?incidentId=${id}`)).json()).selected;
    assert.equal(validation.triage.assessment.result.route, 'KEEP_IN_LOG');
    assert.equal(validation.notifications.length, 0);
    const page = await (await get('/')).text();
    for (const label of ['Investigate', 'Copy masked question', 'Record INAIA review', 'Continue without INAIA',
      'Review drafts', 'Jira / JSM', 'Save edit', 'Simulated case']) assert.ok(page.includes(label));
    await post(`triage/${urgentId}/1/1/inaia/DISAGREES/NONE`);
    await post(`triage/${urgentId}/1/2/draft/EMAIL/IMPACT_REVIEW`);
    await post('check');
  }, 'TRIAGE');
  console.log('PASS | Simulated outage, validation, manual opinion and local draft edit');
  await run('SYNTHETIC', async (data, get) => {
    assert.equal(data.selected.incident.id, urgentId);
    assert.equal(data.selected.triage.assessment.result.inaia, 'DISAGREES');
    assert.equal(data.selected.triage.assessment.result.severity, 'CRITICAL');
    assert.equal(data.selected.triage.assessment.reviewer, 'SMOKE_ANALYST');
    assert.equal(data.selected.triage.history.length, 3);
    assert.equal(data.selected.notifications.length, 1);
    assert.equal(data.selected.notifications[0].state, 'DRAFTED');
    assert.match(data.selected.preview.body, /Analyst note:/);
    const previous = await (await get(`/api/dashboard?incidentId=${urgentId}&revision=1&version=1`)).json();
    assert.equal(previous.selected.triage.writable, false);
    assert.doesNotMatch(previous.selected.triage.assessment.result.drafts.email, /Analyst note:/);
  }, 'TRIAGE');
  console.log('PASS | Restart retained three versions, prior draft, protected priority and one unsent outbox entry');
} finally {
  rmSync(state, {recursive: true, force: true, maxRetries: 3});
}
