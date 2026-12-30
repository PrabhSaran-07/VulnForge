import assert from 'node:assert/strict';
import test from 'node:test';
import {
  canAccessChallengeInstance,
  createChallengeInstance,
  isRuntimeStartAllowed,
  isRuntimeLifetimeAllowed,
  transitionChallengeInstance,
  type ChallengeInstance,
} from './challenge-lifecycle.js';

const instance: ChallengeInstance = {
  id: 'instance-1',
  ownerUserId: 'learner-1',
  runtimeId: 'isolated-challenge-runtime',
  state: 'RUNNING',
  createdAt: new Date('2030-01-01T00:00:00Z'),
  expiresAt: new Date('2030-01-01T00:15:00Z'),
  generation: 0,
};

test('challenge runtime remains unavailable until an isolated executor is verified', () => {
  assert.equal(isRuntimeStartAllowed(instance.runtimeId), false);
  assert.equal(isRuntimeStartAllowed('user-supplied-image'), false);
  assert.throws(() => createChallengeInstance('instance-2', 'learner-1', instance.runtimeId, 60), /not enabled/);
  assert.equal(isRuntimeLifetimeAllowed(instance.runtimeId, 60), true);
  assert.equal(isRuntimeLifetimeAllowed(instance.runtimeId, 901), false);
  assert.equal(isRuntimeLifetimeAllowed('user-supplied-image', 60), false);
});

test('challenge instance access remains blocked while its runtime policy is disabled', () => {
  assert.equal(canAccessChallengeInstance(instance, 'learner-1'), false);
  assert.equal(canAccessChallengeInstance(instance, 'learner-2'), false);
});

test('access is revoked before a runner-confirmed stop', () => {
  assert.throws(
    () => transitionChallengeInstance(instance, 'stop', 'learner-2', new Date(), { accessRevoked: true }),
    /ownership check/,
  );
  assert.throws(
    () => transitionChallengeInstance(instance, 'stop', 'learner-1'),
    /access must be revoked/,
  );
  const stopping = transitionChallengeInstance(
    instance,
    'stop',
    'learner-1',
    new Date(),
    { accessRevoked: true },
  );
  assert.equal(stopping.state, 'STOPPING');
  assert.equal(
    transitionChallengeInstance(
      stopping,
      'confirm-stopped',
      'learner-1',
      new Date(),
      { runnerConfirmed: true },
    ).state,
    'STOPPED',
  );
});

test('runner confirmation and readiness are required before RUNNING', () => {
  const starting = { ...instance, state: 'STARTING' as const };
  assert.throws(
    () => transitionChallengeInstance(starting, 'confirm-running', 'learner-1'),
    /readiness verification/,
  );
  assert.throws(
    () => transitionChallengeInstance(
      starting,
      'confirm-running',
      'learner-1',
      new Date(),
      { runnerConfirmed: true, readinessVerified: true },
    ),
    /not enabled/,
  );
});

test('expiry is system-controlled and revokes access before cleanup', () => {
  assert.throws(
    () => transitionChallengeInstance(instance, 'expire', null, new Date('2029-12-31T23:59:59Z'), { accessRevoked: true }),
    /has not expired/,
  );
  assert.throws(
    () => transitionChallengeInstance(instance, 'expire', null, new Date('2030-01-01T00:16:00Z')),
    /access must be revoked/,
  );
  const expired = transitionChallengeInstance(
    instance,
    'expire',
    null,
    new Date('2030-01-01T00:16:00Z'),
    { accessRevoked: true },
  );
  assert.equal(expired.state, 'EXPIRED');
});

test('destroy requires confirmed resource removal', () => {
  const stopped = { ...instance, state: 'STOPPED' as const };
  assert.throws(
    () => transitionChallengeInstance(stopped, 'destroy', null),
    /resource removal/,
  );
  assert.equal(
    transitionChallengeInstance(
      stopped,
      'destroy',
      null,
      new Date(),
      { runnerConfirmed: true, resourceRemoved: true },
    ).state,
    'DESTROYED',
  );
});
