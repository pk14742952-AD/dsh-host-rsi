import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureFromContext, captureUserCorrection, captureUserInstruction } from '../lib/capture.js';

test('self-REFUTED turn -> trusted corrective lesson with fix', () => {
  const r = captureFromContext({
    task: { text: 'off-by-one loop' },
    answerText: 'wrong bound\n[VERIFY: REFUTED; conf=0.9; lesson=use <=n; fix=for i in 0..=n; reason=loop bound]',
  });
  assert.equal(r.lesson.layer, 'L2');
  assert.equal(r.lesson.trusted, true);
  assert.equal(r.lesson.fix, 'for i in 0..=n');
  assert.equal(r.capture, true);
});

test('L1 failing test -> trusted corrective lesson (no self-tag needed)', () => {
  const r = captureFromContext({
    task: { text: 'run the suite' },
    answerText: 'done',
    toolResults: [{ name: 'jest', ok: false }],
  });
  assert.equal(r.lesson.layer, 'L1');
  assert.equal(r.lesson.trusted, true);
  assert.match(r.lesson.summary, /FAILED/);
});

test('confident self-CONFIRMED -> trusted L2; low conf -> quarantined', () => {
  const hi = captureFromContext({ task: { text: 'x' }, answerText: '[VERIFY: CONFIRMED; conf=0.9; lesson=works]' });
  assert.equal(hi.lesson.trusted, true);
  assert.equal(hi.lesson.layer, 'L2');
  const lo = captureFromContext({ task: { text: 'x' }, answerText: '[VERIFY: CONFIRMED; conf=0.2; lesson=maybe]', threshold: 0.6 });
  assert.equal(lo.lesson.trusted, false);
  assert.equal(lo.lesson.layer, 'Q');
});

test('nothing to remember -> capture=false', () => {
  const r = captureFromContext({ task: { text: 'hi' }, answerText: 'hello' });
  assert.equal(r.capture, false);
});

test('generic tool failure with NO lesson/fix is NOT persisted (v0.3.2 noise fix)', () => {
  // A bare failure carrying no actionable guidance is exactly the placeholder noise that
  // produced 118 "re-derive and verify before finalizing" rows. It must NOT be captured;
  // the raw trajectory is still written by the caller for dashboard visibility.
  const r = captureFromContext({
    task: { text: 'query the database' },
    answerText: 'the query failed',
    toolResults: [{ name: 'sql', ok: false }],
  });
  assert.equal(r.capture, false, 'a failure with no real lesson/fix must not enter the index');
});

test('failure WITH a real self-tag lesson IS captured', () => {
  const r = captureFromContext({
    task: { text: 'query the database' },
    answerText: 'the query failed [VERIFY: REFUTED; conf=0.9; lesson=always parameterize SQL; fix=use bound params]',
    toolResults: [{ name: 'sql', ok: false }],
  });
  assert.equal(r.capture, true, 'a failure carrying a real lesson/fix must be captured');
});

test('explicit user correction becomes a trusted L3 lesson', () => {
  const r = captureUserCorrection({ taskText: 'write python script', correctionText: 'do not use requests, use httpx' });
  assert.ok(r, 'user correction should capture');
  assert.equal(r.capture, true);
  assert.equal(r.lesson.layer, 'L3');
  assert.equal(r.lesson.trusted, true);
  assert.equal(r.lesson.domain, 'user-correction');
  assert.match(r.lesson.summary, /User correction/);
});

test('durable user instruction/preference becomes a trusted L3 lesson', () => {
  const r = captureUserInstruction({ instructionText: 'always use httpx for HTTP requests', durable: true });
  assert.ok(r, 'user instruction should capture');
  assert.equal(r.capture, true);
  assert.equal(r.lesson.layer, 'L3');
  assert.equal(r.lesson.trusted, true);
  assert.equal(r.lesson.domain, 'user-instruction');
  assert.match(r.lesson.summary, /User instruction/);
});

test('generic one-off user task is recorded but quarantined', () => {
  const r = captureUserInstruction({ instructionText: 'write a python downloader script', durable: false });
  assert.ok(r, 'user task should still be recorded');
  assert.equal(r.capture, true);
  assert.equal(r.lesson.layer, 'Q');
  assert.equal(r.lesson.trusted, false);
  assert.equal(r.lesson.domain, 'user-instruction');
  assert.match(r.lesson.summary, /User instruction/);
});

test('project-aware user instruction records a per-project domain + tag', () => {
  const r = captureUserInstruction({ instructionText: 'always use httpx for HTTP requests', durable: true, project: 'E:\\DSH\\dsh-host-rsi' });
  assert.ok(r);
  assert.equal(r.lesson.domain, 'user-instruction/dsh-host-rsi');
  assert.ok(r.lesson.tags.includes('project:dsh-host-rsi'));
  assert.equal(r.trajectory.project, 'E:\\DSH\\dsh-host-rsi');
});

test('project-aware user correction records a per-project domain + tag', () => {
  const r = captureUserCorrection({ taskText: 'build downloader', correctionText: 'do not use requests, switch to httpx', project: 'dsh-host-rsi' });
  assert.ok(r);
  assert.equal(r.lesson.domain, 'user-correction/dsh-host-rsi');
  assert.ok(r.lesson.tags.includes('project:dsh-host-rsi'));
});
