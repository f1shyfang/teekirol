import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createCaseWithOrigin } from '../../lib/case-origin.mjs';
import { check } from './report.mjs';

export const QA_AUTHORIZATION_CASES = [
  'f8a71111-0000-4000-8000-000000000001',
  'f8a71111-0000-4000-8000-000000000002',
  'f8a71111-0000-4000-8000-000000000003',
  'f8a71111-0000-4000-8000-000000000004',
  'f8a71111-0000-4000-8000-000000000005',
];
const CASE_DATES = ['2026-03-01','2026-03-01','2026-02-27','2026-02-27','2026-02-28'];
const runKey = (caseIndex, suffix) => `coach-qa-authority-${caseIndex}-${suffix}`;
const view = (response) => response.json?.data;
const fingerprint = (row) => createHash('sha256').update(JSON.stringify({
  inputDigest: row.inputDigest, generation: row.generation, rubricId: row.rubricId, rubricVersion: row.rubricVersion,
  rubricDigest: row.rubricDigest, evaluatorBuild: row.evaluatorBuild, rulesVersion: row.rulesVersion,
  promptVersion: row.promptVersion, projectionVersion: row.projectionVersion, findings: row.findings,
  definitions: row.definitions, totalState: row.totalState, totalTenths: row.totalTenths,
  supersedes: row.supersedesAssessmentId, authorization: row.authorizationReviewId,
})).digest('hex');

export async function runQaAuthorizations({
  client, apiUrl, webUrl, outDir, companyId, clock, caseRow, request, sessionCookie, settle, composition,
  createConciergeStore, createAnalyticsEvaluationRunner, createAnalyticsWorker, pause,
  reviewerToken, operatorToken, operatorActor, reviewerActor,
}) {
  const checks = [];
  const oracles = {};
  const add = (id, expected, observed, detail) => checks.push(check(`coach.qa.authorization.${id}`, expected, observed, detail));
  const at = clock();
  const store = createConciergeStore({ prisma: client, clock: () => new Date(at) });
  const [correctedCase, regradeCase, movedCase, deletedCase, parentCase] = QA_AUTHORIZATION_CASES;
  const rubrics = await client.analyticsRubricVersion.findMany({
    where: { companyId, status: 'published' }, orderBy: { effectiveFrom: 'asc' },
  });
  const alternate = rubrics.find((row) => row.rubricId === 'booking_quality_alternate' && row.version === '9.1.0');
  if (alternate === undefined) throw new Error('The normal rubric publication did not supply the alternate pin.');
  const targetOf = (rubric) => ({ id: rubric.rubricId, version: rubric.rubricVersion ?? rubric.version });
  const casePath = (caseId) => `/analytics/cases/${caseId}`;
  const detail = (caseId, token = reviewerToken) => request(apiUrl, casePath(caseId), { token });
  const post = (caseId, body, token = reviewerToken) => request(apiUrl, casePath(caseId) + '/assessment-reviews', {
    token, method: 'POST', body,
  });
  const binding = (response) => ({
    assessmentId: view(response)?.assessment?.assessmentId, revision: view(response)?.assessment?.reviewRevision,
    evidenceGeneration: view(response)?.evidenceGeneration,
  });
  const correctionFor = (row, find = () => true) => {
    const proof = row.findings.find((finding) => finding.criterionId === 'next_step_clarity').evidence
      .find((pointer) => pointer.source === 'case_message' && find(pointer));
    return { kind: 'customer_deadline_reversed', messageId: proof.sourceId, sourceVersion: proof.sourceVersion };
  };
  const form = async (caseId, body) => {
    const correction = body.correction;
    const response = await fetch(`${webUrl}/operator/coach/cases/${caseId}`, {
      method: 'POST', headers: { cookie: sessionCookie(reviewerToken) },
      body: new URLSearchParams({
        intent: correction === undefined ? 'assessment-regrade' : 'assessment-correction',
        assessmentId: body.assessmentId, revision: String(body.revision),
        evidenceGeneration: String(body.evidenceGeneration), requestKey: body.requestKey, reason: body.reason,
        ...(correction === undefined
          ? { rubricId: body.targetRubric.id, rubricVersion: body.targetRubric.version }
          : { correctionEvidence: `${correction.messageId}|${correction.sourceVersion}` }),
      }),
    });
    return response.status === 200 && (await response.text()).includes(
      correction === undefined ? 'Versioned regrade queued' : 'QA correction queued',
    );
  };
  const reviewBody = async (caseId, requestKey, disposition, targetRubric) => ({
    ...binding(await detail(caseId)), requestKey, disposition,
    reason: 'Synthetic supervisor decision against the cited retained QA result.',
    ...(targetRubric === undefined ? {} : { targetRubric }),
  });
  const subject = (caseId) => client.analyticsSubject.findFirstOrThrow({ where: { companyId, caseId } });
  const readRows = (subjectId) => client.analyticsAssessment.findMany({
    where: { companyId, subjectId }, orderBy: { revision: 'asc' },
  });
  const readWork = (subjectId) => client.analyticsWorkItem.findFirstOrThrow({ where: { companyId, subjectId, component: 'qa' } });
  const readReview = (requestKey) => client.analyticsAssessmentReview.findFirstOrThrow({ where: { companyId, requestKey } });
  const publication = (ticket, reviewId) => view(ticket)?.reviews?.find((row) => row.reviewId === reviewId)?.publication;
  const current = (rows) => rows.filter((row) => row.state === 'published');
  const summarize = (row) => ({ id: row.assessmentId, revision: row.revision, generation: row.generation,
    state: row.state, kind: row.kind, rubric: [row.rubricId,row.rubricVersion,row.rubricDigest], parent: row.supersedesAssessmentId,
    review: row.authorizationReviewId, findingsDigest: fingerprint(row) });
  const grouped = async () => {
    const response = await request(apiUrl, '/analytics/overview?from=2026-03-01T00%3A00%3A00.000Z&to=2026-03-02T00%3A00%3A00.000Z', { token: reviewerToken });
    const cases = view(response)?.coverage?.cases;
    return { status: response.status, total: cases?.total, scored: cases?.scored, pending: cases?.pending,
      meanRubric: cases?.meanScore?.rubricVersion ?? null, samples: cases?.meanScore?.sampleSize ?? 0,
      mean: cases?.meanScore?.score ?? null };
  };
  const receive = async (caseId, when, text) => {
    const messageId = randomUUID();
    await store.transaction(companyId, ({ messages }) => messages.recordInbound({
      contractVersion: '1.0', companyId, caseId, messageId,
      delivery: { channel: 'web_chat', deliveryId: 'coach-authority-' + messageId, receivedAt: when, authenticated: true, attempts: 1 },
      from: { channel: 'web_chat', address: 'qa-review-fixture' }, contentType: 'text', text,
    }));
    return messageId;
  };
  for (const [index, caseId] of QA_AUTHORIZATION_CASES.entries()) {
    const issued = CASE_DATES[index] + 'T10:00:00.000Z';
    await createCaseWithOrigin(client, { ...caseRow(companyId, caseId, issued, 800 + index), status: 'open' });
    const inboundId = await receive(caseId, issued, 'Which booking option remains available?');
    const recordReply = (text, minute) => store.transaction(companyId, ({ messages }) => messages.recordOutbound({
      contractVersion: '1.0', companyId, caseId, messageId: randomUUID(), inReplyToMessageId: inboundId,
      to: { channel: 'web_chat', address: 'qa-review-fixture' }, content: { kind: 'text', text },
      status: 'sent', createdAt: CASE_DATES[index] + `T10:${minute}:00.000Z`,
      resolutionClaim: { kind: 'next_step', summary: 'Confirm your preferred option.' },
    }, { authorKind: 'operator', authorActorId: operatorActor,
      expectedNextStep: { actor: 'customer', deadlinePhrase: 'by noon', observedAt: issued } }));
    await recordReply([0, 2, 3].includes(index) ? 'Please reply after noon.' : 'Please reply by noon.', '01');
    if (index === 0) await recordReply('Please reply by noon.', '02');
  }
  await client.analyticsWorkItem.updateMany({
    where: { companyId, state: 'pending' }, data: { nextEligibleAt: at },
  });
  await settle(composition);
  const baselines = new Map();
  for (const [index, caseId] of [correctedCase, regradeCase].entries()) {
    const initialSubject = await subject(caseId);
    const initial = current(await readRows(initialSubject.subjectId))[0];
    const requestKey = runKey(index, 'initial-b');
    const toB = await reviewBody(caseId, requestKey, 'regrade_requested', targetOf(alternate));
    const accepted = await form(caseId, toB);
    await settle(composition);
    const rows = await readRows(initialSubject.subjectId);
    const b = current(rows)[0];
    const regrade = await readReview(requestKey);
    add(`initial-${index}`, {
      accepted: true, count: 2, rubric: alternate.version, linked: true, fixedGeneration: true, oldStable: true,
    }, {
      accepted, count: rows.length, rubric: b?.rubricVersion,
      linked: b?.supersedesAssessmentId === initial?.assessmentId && b.authorizationReviewId === regrade.reviewId,
      fixedGeneration: rows.every((row) => row.generation === initialSubject.sourceGeneration),
      oldStable: fingerprint(rows[0]) === fingerprint(initial),
    }, 'A is ordinarily evaluated at the current generation. Normal Remix, Nest and maintenance then append one B result in the same case.');
    baselines.set(caseId, { initial, b, subject: initialSubject, rows });
  }
  const beforeGroup = await grouped();

  const correctedBase = baselines.get(correctedCase);
  const disputeRequest = await reviewBody(correctedCase, runKey(0, 'dispute'), 'disputed');
  const dispute = await post(correctedCase, disputeRequest, operatorToken);
  const beforeDecision = await readWork(correctedBase.subject.subjectId);
  const decisionView = await request(webUrl, `/operator/coach/cases/${correctedCase}`, { cookie: sessionCookie(reviewerToken) });
  const correctionRequest = await reviewBody(correctedCase, runKey(0, 'corrected'), 'corrected');
  const correction = correctionFor(correctedBase.b, (proof) => proof.sourceVersion.includes('T10:01'));
  const noOp = correctionFor(correctedBase.b, (proof) => proof.sourceVersion.includes('T10:02'));
  const otherCase = correctionFor(baselines.get(regradeCase).b);
  const expireSelected = async (checkExpired) => {
    const links = await client.analyticsEvidenceLink.findMany({ where: {
      companyId, subjectId: correctedBase.subject.subjectId, source: 'case_message',
      sourceId: correction.messageId, sourceVersion: correction.sourceVersion,
    } });
    if (links.length === 0) throw new Error('Missing the selected retained citation.');
    try {
      await client.analyticsEvidenceLink.updateMany({
        where: { evidenceId: { in: links.map(({ evidenceId }) => evidenceId) } }, data: { expiresAt: at },
      });
      return await checkExpired();
    } finally {
      for (const { evidenceId, expiresAt } of links) {
        await client.analyticsEvidenceLink.update({ where: { evidenceId }, data: { expiresAt } });
      }
    }
  };
  const refusedExpired = await expireSelected(() => post(correctedCase, { ...correctionRequest, correction }));
  const refusals = await Promise.all([
    post(correctedCase, correctionRequest),
    post(correctedCase, { ...correctionRequest, correction: noOp }),
    post(correctedCase, { ...correctionRequest, correction: otherCase }),
    post(correctedCase, { ...correctionRequest, correction: { ...correction, sourceVersion: '2026-03-01T10:00:00.000Z' } }),
    post(correctedCase, { ...correctionRequest, correction: { ...correction, score: 1 } }),
    post(correctedCase, { ...correctionRequest, disposition: 'affirmed', correction }),
  ]);
  const rejectedWork = await readWork(correctedBase.subject.subjectId);
  const noDecision = await client.analyticsAssessmentReview.count({
    where: { companyId, assessmentId: correctedBase.b.assessmentId, disposition: 'corrected' },
  });
  add('reject-unproven-correction', { codes: [409,409,409,409,400,400], expired: 403, workStable: true, noDecision: 0, form: true }, {
    codes: refusals.map(({ status }) => status), expired: refusedExpired.status, workStable: JSON.stringify(beforeDecision) === JSON.stringify(rejectedWork), noDecision,
    form: decisionView.text.includes('Correct the reply deadline finding') && decisionView.text.includes(correction.messageId),
  }, 'Missing, unsupported, cross-case and stale facts are refused without changing the review or queue.');
  const winningRequest = { ...correctionRequest, correction };
  const self = await post(correctedCase, winningRequest, operatorToken);
  const remix = await form(correctedCase, winningRequest);
  const [exactBefore, second] = await Promise.all([
    post(correctedCase, winningRequest),
    post(correctedCase, { ...winningRequest, requestKey: runKey(0, 'competing-correction') }),
  ]);
  const winningReceipt = view(exactBefore);
  const changed = await post(correctedCase, { ...winningRequest, correction: noOp });
  const staleCompeting = await post(correctedCase, await reviewBody(correctedCase, runKey(0, 'competing-regrade'),
    'regrade_requested', targetOf(correctedBase.initial)));
  const pending = publication(await detail(correctedCase), winningReceipt?.recordId);
  const pendingHtml = await request(webUrl, `/operator/coach/cases/${correctedCase}`, { cookie: sessionCookie(reviewerToken) });
  const stillQueued = await readWork(correctedBase.subject.subjectId);
  const disabled = await pause();
  const afterPause = await readWork(correctedBase.subject.subjectId);
  const correctionReview = await readReview(winningRequest.requestKey);
  add('decision-and-pause', {
    dispute: 200, self: 403, remix: true, contenders: [200,409], replay: true, changed: 409, conflict: 409,
    pending: 'queued', pendingHtml: true, disabled: true, sameQueued: true, scope: true,
  }, {
    dispute: dispute.status, self: self.status, remix, contenders: [exactBefore.status,second.status].sort(),
    replay: view(exactBefore)?.recordId === winningReceipt?.recordId && view(exactBefore)?.replayed === true,
    changed: changed.status, conflict: staleCompeting.status, pending: pending?.state, pendingHtml: pendingHtml.text.includes('Replacement queued'),
    disabled, sameQueued: stillQueued.authorizationReviewId === winningReceipt?.recordId &&
      JSON.stringify(stillQueued) === JSON.stringify(afterPause),
    scope: correctionReview.assessmentId === correctedBase.b.assessmentId &&
      correctionReview.reviewerActorId === reviewerActor && correctionReview.supersedesReviewId === view(dispute)?.recordId &&
      correctionReview.publicationDeletionEpoch === correctedBase.subject.deletionEpoch,
  }, 'The actual dispute and independent adjudication produce one authorization. Queued bindings stay visible and survive paused maintenance.');

  let instant = Date.parse(at);
  const runtime = createAnalyticsEvaluationRunner({ prisma: client, companyId, clock: () => new Date(instant) });
  const worker = (workerId, runtimePort = runtime) => createAnalyticsWorker({
    companyId, clock: { now: () => new Date(instant).toISOString() }, runtime: runtimePort,
    workerId, leaseMs: 1000, ledger: null, log: () => {},
  });
  let failedPublication;
  const failingRuntime = {
    snapshot: runtime.snapshot,
    transaction: (work) => runtime.transaction((evaluation) => work({
      ...evaluation,
      async publishAssessment(input) {
        failedPublication = input;
        await evaluation.publishAssessment(input);
        throw new Error('Synthetic failure after tentative QA publication and before commit.');
      },
    })),
  };
  const linkCount = ({ subjectId }) => client.analyticsEvidenceLink.count({ where: { companyId, subjectId } });
  const beforeLinks = await linkCount(correctedBase.subject);
  const failed = await worker('qa-transaction-failure', failingRuntime).runPass('qa');
  const retriedWork = await readWork(correctedBase.subject.subjectId);
  const rollback = await readRows(correctedBase.subject.subjectId);
  const afterLinks = await linkCount(correctedBase.subject);
  if (retriedWork.nextEligibleAt === null || failedPublication === undefined) throw new Error('The failed transaction did not leave a retry.');
  let work = retriedWork;
  const retryOutcomes = [failed.outcome];
  while (work.nextEligibleAt !== null && retryOutcomes.length < 4) {
    instant = work.nextEligibleAt.getTime();
    retryOutcomes.push((await worker('qa-transaction-retry', failingRuntime).runPass('qa')).outcome);
    work = await readWork(correctedBase.subject.subjectId);
  }
  const exhaustedView = publication(await detail(correctedCase), correctionReview.reviewId);
  await runtime.transaction((evaluation) => evaluation.redrive({
    workItemId: work.workItemId, actorId: reviewerActor, reason: 'Synthetic redrive of the accepted correction after the publication fault.',
    at: new Date(instant).toISOString(),
  }));
  const afterRedrive = await readWork(correctedBase.subject.subjectId);
  const expiring = await runtime.transaction((evaluation) => evaluation.claim({ component: 'qa', claimedBy: 'qa-expiring', leaseMs: 1000 }));
  if (expiring === null || expiring.authorizationReviewId !== correctionReview.reviewId) {
    throw new Error('The same authorization was not scheduled on its retry.');
  }
  const expiredProofRejected = await expireSelected(() => runtime.transaction((evaluation) =>
    evaluation.publishAssessment({ ...failedPublication, claim: expiring }))
    .then(() => false, (error) => error.code === 'stale'));
  const beforeLeaseExpiry = await readRows(correctedBase.subject.subjectId);
  instant = Date.parse(expiring.leaseExpiresAt);
  const lost = await runtime.transaction((evaluation) => evaluation.publishAssessment({ ...failedPublication, claim: expiring }))
    .then(() => false, (error) => error.code === 'stale');
  const attempts = await Promise.all([worker('qa-winner-a').runPass('qa'), worker('qa-winner-b').runPass('qa')]);
  await settle(composition);
  const correctedRows = await readRows(correctedBase.subject.subjectId);
  const corrected = current(correctedRows)[0];
  const correctedWork = await readWork(correctedBase.subject.subjectId);
  const reviewedAfter = await post(correctedCase, winningRequest);
  const correctedDetail = await detail(correctedCase);
  const expiredRetryRetainedAuthorization = retriedWork.authorizationReviewId === correctionReview.reviewId &&
    expiring.authorizationReviewId === correctionReview.reviewId;
  const doneView = publication(correctedDetail, correctionReview.reviewId);
  add('correction-transaction-and-lease', {
    failed: 'retrying', retryOutcomes: ['retrying','retrying','retrying','exhausted'],
    exhausted: 'exhausted', redrivePin: true, reviewPending: true, atomic: true, expiredProofRejected: true, lost: true, attempts: ['idle','published'],
    rows: 3, sameGeneration: true, originalStable: true, current: 1, correctPin: true, linked: true,
    settled: ['done',null,null], exact: true, detail: true,
  }, {
    failed: failed.outcome, retryOutcomes, exhausted: exhaustedView?.state,
    redrivePin: afterRedrive.authorizationReviewId === correctionReview.reviewId && afterRedrive.attemptCount === 0 &&
      afterRedrive.generation === correctedBase.subject.sourceGeneration,
    reviewPending: expiredRetryRetainedAuthorization,
    atomic: rollback.length === 2 && current(rollback)[0]?.assessmentId === correctedBase.b.assessmentId && beforeLinks === afterLinks,
    expiredProofRejected: expiredProofRejected && beforeLeaseExpiry.length === 2,
    lost, attempts: attempts.map(({ outcome }) => outcome).sort(), rows: correctedRows.length,
    sameGeneration: correctedRows.every((row) => row.generation === correctedBase.subject.sourceGeneration),
    originalStable: correctedBase.rows.every((row,index) => fingerprint(correctedRows[index]) === fingerprint(row)),
    current: current(correctedRows).length, correctPin: corrected?.rubricDigest === correctedBase.b.rubricDigest,
    linked: corrected?.kind === 'correction' && corrected.supersedesAssessmentId === correctedBase.b.assessmentId &&
      corrected.authorizationReviewId === correctionReview.reviewId && corrected.regradeRequestId === null,
    settled: [correctedWork.state,correctedWork.authorizationReviewId,correctedWork.lastError],
    exact: view(reviewedAfter)?.recordId === winningReceipt?.recordId && view(reviewedAfter)?.replayed === true,
    detail: doneView?.state === 'published' && doneView.assessmentId === corrected?.assessmentId &&
      view(correctedDetail)?.assessment?.assessmentId === corrected?.assessmentId,
  }, 'An injected failure after the production insert rolls back findings, evidence, supersession and settlement. The authorization survives retry and expiry and two workers publish one correction.');

  const afterCorrectionGroup = await grouped();
  const clarity = (row) => row.findings.find((finding) => finding.criterionId === 'next_step_clarity');
  const untouched = (row) => row.findings.filter((finding) => finding.criterionId !== 'next_step_clarity');
  add('adjudicated-content', {
    finding: [[2,'next_step_complete'],[1,'next_step_partial']], total: [1000,500],
    untouched: true, evidence: true, linkedOnce: 1, mean: [100,75], samples: [2,2],
  }, {
    finding: [correctedBase.b,corrected].map((row) => [clarity(row).score,clarity(row).reason]),
    total: [correctedBase.b.totalTenths,corrected.totalTenths],
    untouched: JSON.stringify(untouched(correctedBase.b)) === JSON.stringify(untouched(corrected)),
    evidence: clarity(corrected).evidence.some((proof) => proof.sourceId === correction.messageId &&
      proof.sourceVersion === correction.sourceVersion),
    linkedOnce: correctedRows.filter((row) => row.authorizationReviewId === correctionReview.reviewId).length,
    mean: [beforeGroup.mean,afterCorrectionGroup.mean], samples: [beforeGroup.samples,afterCorrectionGroup.samples],
  }, 'Adjudication changes the evidence-backed finding and total under the same rubric and recalculates its grouped mean.');

  const returnBase = baselines.get(regradeCase);
  const toA = await reviewBody(regradeCase, runKey(1, 'return-to-a'), 'regrade_requested', targetOf(returnBase.initial));
  const returned = await form(regradeCase, toA);
  const returnPre = await post(regradeCase, toA);
  const returnChanged = await post(regradeCase, { ...toA, reason: 'A changed prior-rubric request.' });
  await settle(composition);
  await settle(composition);
  const returnRows = await readRows(returnBase.subject.subjectId);
  const againA = current(returnRows)[0];
  const returnReview = await readReview(toA.requestKey);
  const returnWork = await readWork(returnBase.subject.subjectId);
  const returnPost = await post(regradeCase, toA);
  const afterGroup = await grouped();
  await runtime.transaction((evaluation) => evaluation.redrive({
    workItemId: returnWork.workItemId, actorId: reviewerActor, reason: 'Synthetic ordinary compatibility redrive.',
    at: new Date(instant).toISOString(),
  }));
  const ordinary = await worker('qa-ordinary-dedup').runPass('qa');
  const afterOrdinary = await readRows(returnBase.subject.subjectId);
  add('return-and-ordinary-dedup', {
    remix: true, before: true, changed: 409, after: true, rows: 3, generation: true, originalStable: true,
    current: 1, reusedExactPin: true, linked: true, settled: ['done',null,null], ordinary: 'published', sameRows: true,
    groupBefore: { status: 200,total: 2,scored: 2,pending: 0,meanRubric: '9.1.0',samples: 2,mean: 100 },
    groupAfter: { status: 200,total: 2,scored: 2,pending: 0,meanRubric: '9.1.0',samples: 1,mean: 50 },
  }, {
    remix: returned, before: view(returnPre)?.recordId === returnReview.reviewId && view(returnPre)?.replayed === true,
    changed: returnChanged.status, after: view(returnPost)?.recordId === returnReview.reviewId && view(returnPost)?.replayed === true,
    rows: returnRows.length, generation: returnRows.every((row) => row.generation === returnBase.subject.sourceGeneration),
    originalStable: returnBase.rows.every((row,index) => fingerprint(returnRows[index]) === fingerprint(row)),
    current: current(returnRows).length,
    reusedExactPin: againA?.rubricDigest === returnBase.initial.rubricDigest && againA.rubricVersion === returnBase.initial.rubricVersion,
    linked: againA?.kind === 'regrade' && againA.supersedesAssessmentId === returnBase.b.assessmentId &&
      againA.authorizationReviewId === returnReview.reviewId && againA.regradeRequestId === returnReview.reviewId,
    settled: [returnWork.state,returnWork.authorizationReviewId,returnWork.lastError],
    ordinary: ordinary.outcome, sameRows: JSON.stringify(afterOrdinary.map(summarize)) === JSON.stringify(returnRows.map(summarize)),
    groupBefore: beforeGroup, groupAfter: afterGroup,
  }, 'An independent case returns B to previously evaluated A without changing generation. The grouped API loses exactly one B sample and ordinary same-generation redrive adds no row.');

  const staleness = [];
  for (const [index, caseId] of [movedCase, deletedCase].entries()) {
    const initial = await subject(caseId);
    const oldRows = await readRows(initial.subjectId);
    const disputeBody = await reviewBody(caseId, runKey(2 + index, 'dispute'), 'disputed');
    const disputeResult = await post(caseId, disputeBody, operatorToken);
    if (disputeResult.status !== 200) throw new Error('The source-fence control could not open its dispute.');
    const review = await reviewBody(caseId, runKey(2 + index, 'will-stale'), 'corrected');
    const body = { ...review, correction: correctionFor(current(oldRows)[0]) };
    const alternateBody = { ...body, requestKey: runKey(2 + index, 'competing-stale') };
    const [first, second] = await Promise.all([post(caseId, body), post(caseId, alternateBody)]);
    const accepted = first.status === 200 ? first : second;
    const acceptedBody = first.status === 200 ? body : alternateBody;
    const decisionRace = [first.status, second.status].sort();
    const claim = await runtime.transaction((evaluation) => evaluation.claim({ component: 'qa', claimedBy: 'qa-before-source-fence', leaseMs: 1000 }));
    if (claim?.authorizationReviewId !== view(accepted)?.recordId || claim?.subjectId !== initial.subjectId) {
      throw new Error('The expected authorization did not hold its own subject lease.');
    }
    const snapshot = await runtime.snapshot((evaluation) => evaluation.readSnapshot({ claim }));
    const result = snapshot.qaRubricPin?.authorization?.result;
    if (result === undefined) throw new Error('The source-fence review was not bound to a correction.');
    const publicationInput = {
      ...result, claim, language: result.evaluator.language, asOf: snapshot.asOf, evaluatedAt: new Date(instant).toISOString(),
      citations: result.findings.flatMap((finding) => finding.evidence),
      audit: { authority: 'analytics_worker', reasonCode: 'correction_recorded' },
    };
    if (index === 0) {
      await receive(caseId, at, 'My booking choice has changed.');
      await client.analyticsWorkItem.updateMany({
        where: { companyId, subjectId: initial.subjectId, state: 'pending' }, data: { nextEligibleAt: at },
      });
    } else {
      await store.transaction(companyId, ({ analytics }) => analytics.retention.recordDeletionEpoch({
        scope: 'case', scopeId: caseId, reason: 'fixture_qa_authorization_deletion', effectiveAt: at, recordedAt: at,
      }));
    }
    const rejected = await runtime.transaction((evaluation) => evaluation.publishAssessment(publicationInput))
      .then(() => false, (error) => error.code === 'stale');
    const stale = publication(await detail(caseId), view(accepted)?.recordId)?.state;
    const after = await subject(caseId);
    await settle(composition);
    const finalRows = await readRows(initial.subjectId);
    const state = await readWork(initial.subjectId);
    const exact = await post(caseId, acceptedBody);
    const retainedReview = await readReview(acceptedBody.requestKey);
    staleness.push({ accepted: accepted.status, decisionRace, rejected, stale,
      proofScrubbed: retainedReview.correctionPayload === null, cleared: state.authorizationReviewId === null,
      noGovernedReplacement: finalRows.every((row) => row.authorizationReviewId === null),
      sourceMoved: after.sourceGeneration > initial.sourceGeneration, deletionMoved: after.deletionEpoch > initial.deletionEpoch,
      finalCount: finalRows.length, ordinarySurvives: current(finalRows)[0]?.generation === after.sourceGeneration,
      prior: oldRows.length, exact: view(exact)?.recordId === view(accepted)?.recordId && view(exact)?.replayed === true });
  }
  add('source-and-deletion-fences', [
    { accepted: 200,decisionRace: [200,409],rejected: true,stale: 'stale',proofScrubbed: false,
      cleared: true,noGovernedReplacement: true,sourceMoved: true,deletionMoved: false, finalCount: 2,ordinarySurvives: true,prior: 1,exact: true },
    { accepted: 200,decisionRace: [200,409],rejected: true,stale: 'stale',proofScrubbed: true,
      cleared: true,noGovernedReplacement: true,sourceMoved: true,deletionMoved: true, finalCount: 1,ordinarySurvives: false,prior: 1,exact: true },
  ], staleness, 'Trusted inbound and explicit deletion fence their old leases. Inbound permits an ordinary new-generation result and deletion never republishes. Both exact review requests still return their durable receipt.');

  const parentSubject = await subject(parentCase);
  const parentBody = await reviewBody(parentCase, runKey(4, 'stale-parent'), 'regrade_requested', targetOf(alternate));
  const parentAccepted = await post(parentCase, parentBody);
  const parentRow = await readReview(parentBody.requestKey);
  // Simulate a conflicting imported review revision without changing the source generation.
  await client.analyticsAssessment.update({
    where: { assessmentId: parentRow.assessmentId }, data: { reviewRevision: { increment: 1 } },
  });
  const nextPass = await worker('qa-stale-parent').runPass('qa');
  const detached = await readWork(parentSubject.subjectId);
  const parentView = publication(await detail(parentCase), parentRow.reviewId);
  const ordinaryParent = await worker('qa-after-stale-parent').runPass('qa');
  const parentRows = await readRows(parentSubject.subjectId);
  add('changed-parent-recovers-ordinary', {
    accepted: 200, first: 'lost', cleared: ['pending',null,'qa_authorization_stale'], rendered: 'stale',
    ordinary: 'published', sameAssessment: true, sameGeneration: true,
  }, {
    accepted: parentAccepted.status, first: nextPass.outcome,
    cleared: [detached.state,detached.authorizationReviewId,detached.lastError], rendered: parentView?.state,
    ordinary: ordinaryParent.outcome, sameAssessment: parentRows.length === 1 && parentRows[0].assessmentId === parentRow.assessmentId,
    sameGeneration: (await subject(parentCase)).sourceGeneration === parentSubject.sourceGeneration,
  }, 'A stale parent review revision clears only the held authorization before ordinary work deduplicates. No generation or earlier valid assessment is changed.');

  oracles.correction = { rows: correctedRows.map(summarize), review: correctionReview, work: correctedWork,
    precorrection: correctedBase.rows.map(summarize), rollback: rollback.map(summarize), beforeLinks, afterLinks };
  oracles.returnToA = { rows: returnRows.map(summarize), review: returnReview, work: returnWork,
    preReturn: returnBase.rows.map(summarize), groupBefore: beforeGroup, groupAfterCorrection: afterCorrectionGroup, groupAfter: afterGroup };
  oracles.fences = staleness;
  writeFileSync(join(outDir, 'qa-authorization-oracles.json'), JSON.stringify(oracles, null, 2), { mode: 0o600 });
  return checks;
}
