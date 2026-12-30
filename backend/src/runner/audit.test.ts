import assert from 'node:assert/strict';
import test from 'node:test';
import { createRunnerAuditRecord } from './audit.js';

test('runner audit records are structured and caller fields cannot override metadata', () => {
  const timestamp = new Date('2026-12-30T00:00:00.000Z');
  const record = createRunnerAuditRecord('runtime.operation.failed', {
    operation: 'START',
    failureCode: 'OPERATION_FAILED',
    service: 'untrusted',
  }, timestamp);

  assert.deepEqual(record, {
    timestamp: timestamp.toISOString(),
    service: 'vulnforge-challenge-runner',
    channel: 'security-audit',
    event: 'runtime.operation.failed',
    operation: 'START',
    failureCode: 'OPERATION_FAILED',
  });
});
