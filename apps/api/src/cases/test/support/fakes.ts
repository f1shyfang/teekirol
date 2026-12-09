import {
  caseSchema,
  type ActionProposal,
  type Approval,
  type AuditEvent,
  type ChannelAddress,
  type Confirmation,
  type Handoff,
  type PolicyDecision,
  type ResourceType,
  type ServiceCase,
} from '@teekirol/shared-types';

import type {
  AuditRepository,
  CaseRepository,
  Clock,
  IdGenerator,
  ResourceLookup,
  ResourceOwnership,
  VerificationProvider,
  VerificationRecord,
  VerificationRepository,
} from '../../ports.js';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function key(companyId: string, id: string): string {
  return `${companyId}:${id}`;
}

export class FakeClock implements Clock {
  constructor(private current: string) {}
  now(): string {
    return this.current;
  }
  advanceTo(at: string): void {
    this.current = at;
  }
}

export class SequentialIds implements IdGenerator {
  private readonly counters = new Map<string, number>();
  next(kind: 'verification' | 'audit' | 'correlation'): string {
    const next = (this.counters.get(kind) ?? 0) + 1;
    this.counters.set(kind, next);
    const prefix = { verification: 'c1c1c1c1', audit: 'd1d1d1d1', correlation: 'e1e1e1e1' }[kind];
    return `${prefix}-0000-4000-8000-${String(next).padStart(12, '0')}`;
  }
}

export class InMemoryCaseRepository implements CaseRepository {
  private readonly cases = new Map<string, ServiceCase>();

  constructor(seed: readonly ServiceCase[] = []) {
    for (const serviceCase of seed) this.cases.set(key(serviceCase.companyId, serviceCase.caseId), clone(serviceCase));
  }

  get(companyId: string, caseId: string): ServiceCase | undefined {
    return this.cases.get(key(companyId, caseId));
  }

  async findById(companyId: string, caseId: string): Promise<ServiceCase | null> {
    return this.get(companyId, caseId) ?? null;
  }

  async insert(serviceCase: ServiceCase): Promise<ServiceCase> {
    this.cases.set(key(serviceCase.companyId, serviceCase.caseId), clone(serviceCase));
    return serviceCase;
  }

  async updateStatus(
    companyId: string,
    caseId: string,
    status: ServiceCase['status'],
    updatedAt: string,
  ): Promise<ServiceCase> {
    const current = this.get(companyId, caseId);
    if (!current) throw new Error('case not found');
    const updated = caseSchema.parse({ ...current, status, updatedAt });
    this.cases.set(key(companyId, caseId), updated);
    return updated;
  }

  async linkChannel(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly channelAddress: ChannelAddress;
    readonly verificationId: string;
    readonly linkedAt: string;
  }): Promise<ServiceCase> {
    const current = this.get(input.companyId, input.caseId);
    if (!current) throw new Error('case not found');
    const exists = current.linkedChannels.some(
      (link) =>
        link.verificationId === input.verificationId &&
        link.channelAddress.channel === input.channelAddress.channel &&
        link.channelAddress.address === input.channelAddress.address,
    );
    const updated = caseSchema.parse({
      ...current,
      updatedAt: input.linkedAt,
      linkedChannels: exists
        ? current.linkedChannels
        : [
            ...current.linkedChannels,
            {
              channelAddress: input.channelAddress,
              linkedAt: input.linkedAt,
              verificationId: input.verificationId,
            },
          ],
    });
    this.cases.set(key(input.companyId, input.caseId), updated);
    return updated;
  }

  async recordConfirmedStep(input: {
    readonly companyId: string;
    readonly caseId: string;
    readonly stepId: string;
    readonly step: ServiceCase['lastConfirmedStep']['step'];
    readonly recordedAt: string;
    readonly operationId?: string;
  }): Promise<ServiceCase> {
    const current = this.get(input.companyId, input.caseId);
    if (!current) throw new Error('case not found');
    const updated = caseSchema.parse({
      ...current,
      updatedAt: input.recordedAt,
      lastConfirmedStep: {
        stepId: input.stepId,
        step: input.step,
        recordedAt: input.recordedAt,
        ...(input.operationId === undefined ? {} : { operationId: input.operationId }),
      },
    });
    this.cases.set(key(input.companyId, input.caseId), updated);
    return updated;
  }

  async recordProposal(_proposal: ActionProposal): Promise<ActionProposal> {
    throw new Error('identity tests do not record proposals');
  }
  async recordConfirmation(_confirmation: Confirmation): Promise<Confirmation> {
    throw new Error('identity tests do not record confirmations');
  }
  async recordDecision(_decision: PolicyDecision): Promise<PolicyDecision> {
    throw new Error('identity tests do not record decisions');
  }
  async recordApproval(_approval: Approval): Promise<Approval> {
    throw new Error('identity tests do not record approvals');
  }
  async recordHandoff(_handoff: Handoff): Promise<Handoff> {
    throw new Error('identity tests do not record handoffs');
  }
}

export class InMemoryVerificationRepository implements VerificationRepository {
  private readonly records = new Map<string, VerificationRecord>();

  constructor(private readonly cases: InMemoryCaseRepository) {}

  async insert(record: VerificationRecord): Promise<VerificationRecord> {
    this.records.set(key(record.verification.companyId, record.verification.verificationId), clone(record));
    return clone(record);
  }

  async find(companyId: string, verificationId: string): Promise<VerificationRecord | null> {
    const record = this.records.get(key(companyId, verificationId));
    return record === undefined ? null : clone(record);
  }

  async recordAttempt(input: Parameters<VerificationRepository['recordAttempt']>[0]) {
    const current = this.records.get(key(input.companyId, input.verificationId));
    if (!current) return { kind: 'not_found' as const };
    if (current.verification.status !== 'pending' || current.verification.attempts.used !== input.expectedAttemptsUsed) {
      return { kind: 'attempt_conflict' as const, record: clone(current) };
    }
    const nextUsed = current.verification.attempts.used + 1;
    if (nextUsed > current.verification.attempts.limit) {
      return { kind: 'attempt_conflict' as const, record: clone(current) };
    }
    const updated: VerificationRecord = {
      ...current,
      verification: {
        ...current.verification,
        status: input.nextStatus,
        attempts: { ...current.verification.attempts, used: nextUsed },
        ...(input.completedAt === undefined ? {} : { completedAt: input.completedAt }),
        ...(input.failureReason === undefined ? {} : { failureReason: input.failureReason }),
      },
    };
    this.records.set(key(input.companyId, input.verificationId), updated);
    const caseId = updated.verification.caseId;
    if (input.nextStatus === 'succeeded' && input.completedAt !== undefined && caseId !== undefined &&
        this.cases.get(input.companyId, caseId)?.lastConfirmedStep.step === 'request_opened') {
      await this.cases.recordConfirmedStep({
        companyId: input.companyId,
        caseId,
        stepId: `identity-verified:${input.verificationId}`,
        step: 'identity_verified',
        recordedAt: input.completedAt,
      });
    }
    return { kind: 'recorded' as const, record: clone(updated) };
  }

  async transition(input: Parameters<VerificationRepository['transition']>[0]) {
    const current = this.records.get(key(input.companyId, input.verificationId));
    if (!current) return { kind: 'not_found' as const };
    if (current.verification.status !== input.expectedStatus) {
      return { kind: 'status_conflict' as const, record: clone(current) };
    }
    const updated: VerificationRecord = {
      ...current,
      verification: {
        ...current.verification,
        status: input.status,
        ...(input.failureReason === undefined ? {} : { failureReason: input.failureReason }),
      },
    };
    this.records.set(key(input.companyId, input.verificationId), updated);
    return { kind: 'transitioned' as const, record: clone(updated) };
  }

  async listDueForExpiry(companyId: string, at: string): Promise<readonly VerificationRecord[]> {
    return [...this.records.values()].filter(
      (record) =>
        record.verification.companyId === companyId &&
        record.verification.status === 'pending' &&
        Date.parse(record.verification.expiresAt) <= Date.parse(at),
    );
  }
}

export class InMemoryResourceDirectory {
  private readonly resources = new Map<string, ResourceOwnership>();
  private readonly contacts = new Map<string, string[]>();

  setResource(ownership: ResourceOwnership): void {
    this.resources.set(
      `${ownership.companyId}:${ownership.resourceType}:${ownership.resourceId}`,
      clone(ownership),
    );
  }

  setContact(companyId: string, address: ChannelAddress, subjects: readonly string[]): void {
    this.contacts.set(`${companyId}:${address.channel}:${address.address}`, [...subjects]);
  }

  async describe(input: {
    readonly companyId: string;
    readonly resourceType: ResourceType;
    readonly resourceId: string;
  }): Promise<ResourceLookup> {
    const ownership = this.resources.get(`${input.companyId}:${input.resourceType}:${input.resourceId}`);
    return ownership === undefined ? { kind: 'not_found' } : { kind: 'found', ownership: clone(ownership) };
  }

  async subjectsForContact(input: {
    readonly companyId: string;
    readonly channelAddress: ChannelAddress;
  }): Promise<readonly string[]> {
    return this.contacts.get(
      `${input.companyId}:${input.channelAddress.channel}:${input.channelAddress.address}`,
    ) ?? [];
  }
}

export class RecordingAudit implements AuditRepository {
  readonly events: AuditEvent[] = [];

  async append(event: AuditEvent): Promise<void> {
    this.events.push(clone(event));
  }

  async listForCase(companyId: string, caseId: string): Promise<AuditEvent[]> {
    return this.events.filter((event) => event.companyId === companyId && event.caseId === caseId);
  }
}

type ScriptedCheck = 'mismatched' | 'unavailable' | 'timeout';

/**
 * A provider double for the runtime tests. It answers only the response it was told to
 * expect, records which response it received so the test can prove the answer is never
 * persisted, and can be scripted to return an unavailable or unknown outcome.
 */
export class FakeProvider implements VerificationProvider {
  readonly connectorId = 'verification-fake';
  readonly adapter = 'fixture' as const;
  readonly calls: Array<{
    readonly kind: 'start' | 'check';
    readonly verificationId: string;
    readonly deliveryAddress?: ChannelAddress;
    readonly response?: string;
  }> = [];

  private readonly expected = new Map<string, string>();
  private readonly scripted = new Map<string, ScriptedCheck[]>();

  expect(verificationId: string, response: string): void {
    this.expected.set(verificationId, response);
  }

  scriptNext(verificationId: string, outcome: ScriptedCheck): void {
    const queue = this.scripted.get(verificationId) ?? [];
    queue.push(outcome);
    this.scripted.set(verificationId, queue);
  }

  checksFor(verificationId: string): number {
    return this.calls.filter((call) => call.kind === 'check' && call.verificationId === verificationId).length;
  }

  async startChallenge(
    command: Parameters<VerificationProvider['startChallenge']>[0],
  ): ReturnType<VerificationProvider['startChallenge']> {
    this.calls.push({ kind: 'start', verificationId: command.verificationId, deliveryAddress: command.deliveryAddress });
    return {
      status: 'started',
      challengeHandle: `fake-handle:${command.verificationId}`,
      deliveryHint: 'a registered contact',
      observedAt: command.expiresAt,
    };
  }

  async checkChallenge(
    command: Parameters<VerificationProvider['checkChallenge']>[0],
  ): ReturnType<VerificationProvider['checkChallenge']> {
    this.calls.push({
      kind: 'check',
      verificationId: command.verificationId,
      response: command.response,
    });
    const scripted = this.scripted.get(command.verificationId)?.shift();
    if (scripted === 'unavailable') {
      return {
        status: 'unavailable',
        observedAt: command.attemptedAt,
        error: { code: 'provider_unavailable', detail: 'scripted unavailability', retryable: true },
      };
    }
    if (scripted === 'timeout') return { status: 'unknown', reason: 'timeout', observedAt: command.attemptedAt };
    if (scripted === 'mismatched') return { status: 'mismatched', observedAt: command.attemptedAt };

    const expected = this.expected.get(command.verificationId);
    if (expected === undefined) {
      return {
        status: 'unavailable',
        observedAt: command.attemptedAt,
        error: { code: 'challenge_unknown', detail: 'no expected response configured', retryable: false },
      };
    }
    return command.response === expected
      ? { status: 'matched', observedAt: command.attemptedAt }
      : { status: 'mismatched', observedAt: command.attemptedAt };
  }
}
