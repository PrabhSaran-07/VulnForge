export type ChallengeInstanceState =
  | 'CREATED'
  | 'STARTING'
  | 'RUNNING'
  | 'STOPPING'
  | 'STOPPED'
  | 'EXPIRED'
  | 'FAILED'
  | 'DESTROYED';
export type ChallengeLifecycleAction =
  | 'start'
  | 'confirm-running'
  | 'stop'
  | 'confirm-stopped'
  | 'expire'
  | 'fail'
  | 'destroy';

export type ChallengeInstance = {
  id: string;
  ownerUserId: string;
  runtimeId: string;
  state: ChallengeInstanceState;
  createdAt: Date;
  startedAt?: Date | null;
  stoppedAt?: Date | null;
  failureCode?: string | null;
  expiresAt: Date;
  generation: number;
};

export type RuntimeTransitionEvidence = {
  runnerConfirmed?: boolean;
  readinessVerified?: boolean;
  accessRevoked?: boolean;
  resourceRemoved?: boolean;
  failureCode?: string;
};

export type RuntimeDefinition = {
  id: string;
  enabled: false;
  memoryLimitMb: number;
  cpuLimitMilli: number;
  maxLifetimeSeconds: number;
  networkAccess: false;
  privileged: false;
};

export const runtimeDefinitions: readonly RuntimeDefinition[] = [
  {
    id: 'isolated-challenge-runtime',
    enabled: false,
    memoryLimitMb: 128,
    cpuLimitMilli: 500,
    maxLifetimeSeconds: 900,
    networkAccess: false,
    privileged: false,
  },
];

const allowedTransitions: Record<ChallengeInstanceState, readonly ChallengeInstanceState[]> = {
  CREATED: ['STARTING', 'STOPPING', 'EXPIRED', 'FAILED', 'DESTROYED'],
  STARTING: ['RUNNING', 'STOPPING', 'EXPIRED', 'FAILED'],
  RUNNING: ['STOPPING', 'EXPIRED', 'FAILED'],
  STOPPING: ['STOPPED', 'STARTING', 'EXPIRED', 'FAILED', 'DESTROYED'],
  STOPPED: ['STARTING', 'STOPPING', 'EXPIRED', 'FAILED', 'DESTROYED'],
  EXPIRED: ['DESTROYED'],
  FAILED: ['STOPPING', 'EXPIRED', 'DESTROYED'],
  DESTROYED: [],
};

export function getRuntimeDefinition(runtimeId: string): RuntimeDefinition | undefined {
  return runtimeDefinitions.find((runtime) => runtime.id === runtimeId);
}

export function isRuntimeStartAllowed(runtimeId: string): boolean {
  return getRuntimeDefinition(runtimeId)?.enabled ?? false;
}

export function isRuntimeLifetimeAllowed(runtimeId: string, lifetimeSeconds: number): boolean {
  const runtime = getRuntimeDefinition(runtimeId);
  return runtime !== undefined
    && Number.isInteger(lifetimeSeconds)
    && lifetimeSeconds > 0
    && lifetimeSeconds <= runtime.maxLifetimeSeconds;
}

export function createChallengeInstance(
  id: string,
  ownerUserId: string,
  runtimeId: string,
  lifetimeSeconds: number,
  now = new Date(),
): ChallengeInstance {
  if (!isRuntimeStartAllowed(runtimeId)) {
    throw new Error('Challenge runtime is not enabled.');
  }
  if (!isRuntimeLifetimeAllowed(runtimeId, lifetimeSeconds)) {
    throw new Error('Challenge runtime lifetime is not allowed.');
  }
  return {
    id,
    ownerUserId,
    runtimeId,
    state: 'CREATED',
    createdAt: now,
    expiresAt: new Date(now.getTime() + lifetimeSeconds * 1000),
    generation: 0,
  };
}

export function canAccessChallengeInstance(
  instance: ChallengeInstance,
  userId: string,
  now = new Date(),
): boolean {
  return instance.ownerUserId === userId
    && isRuntimeStartAllowed(instance.runtimeId)
    && instance.state === 'RUNNING'
    && instance.expiresAt > now;
}

export function transitionRuntimeInstance(
  instance: ChallengeInstance,
  nextState: ChallengeInstanceState,
  actorUserId: string | null,
  evidence: RuntimeTransitionEvidence = {},
  now = new Date(),
): ChallengeInstance {
  if (nextState === 'EXPIRED' || nextState === 'FAILED' || nextState === 'DESTROYED') {
    if (actorUserId !== null && actorUserId !== instance.ownerUserId) {
      throw new Error('Challenge instance ownership check failed.');
    }
  } else if (actorUserId !== instance.ownerUserId) {
    throw new Error('Challenge instance ownership check failed.');
  }

  if (!allowedTransitions[instance.state].includes(nextState)) {
    throw new Error(`Cannot transition a challenge instance from ${instance.state} to ${nextState}.`);
  }
  if (instance.expiresAt <= now && nextState !== 'EXPIRED' && nextState !== 'DESTROYED') {
    throw new Error('Challenge instance has expired.');
  }
  if (nextState === 'STARTING') {
    if (!isRuntimeStartAllowed(instance.runtimeId)) {
      throw new Error('Challenge runtime is not enabled.');
    }
    if (!evidence.runnerConfirmed) {
      throw new Error('Runner confirmation is required to start a challenge instance.');
    }
  }
  if (nextState === 'RUNNING' && (!evidence.runnerConfirmed || !evidence.readinessVerified)) {
    throw new Error('Runner readiness verification is required to mark a challenge instance running.');
  }
  if (nextState === 'RUNNING' && !isRuntimeStartAllowed(instance.runtimeId)) {
    throw new Error('Challenge runtime is not enabled.');
  }
  if (nextState === 'STOPPING' && !evidence.accessRevoked) {
    throw new Error('Instance access must be revoked before stopping.');
  }
  if (nextState === 'STOPPED' && !evidence.runnerConfirmed) {
    throw new Error('Runner confirmation is required to stop a challenge instance.');
  }
  if (nextState === 'EXPIRED') {
    if (instance.expiresAt > now) {
      throw new Error('Challenge instance has not expired.');
    }
    if (!evidence.accessRevoked) {
      throw new Error('Instance access must be revoked before expiry cleanup.');
    }
  }
  if (nextState === 'FAILED' && !/^[A-Z0-9_]{1,100}$/.test(evidence.failureCode ?? '')) {
    throw new Error('A safe runtime failure code is required.');
  }
  if (nextState === 'DESTROYED' && (!evidence.runnerConfirmed || !evidence.resourceRemoved)) {
    throw new Error('Confirmed runner resource removal is required to destroy a challenge instance.');
  }

  return {
    ...instance,
    state: nextState,
    ...(nextState === 'STARTING' && instance.startedAt == null ? { startedAt: now } : {}),
    ...(nextState === 'STOPPED' || nextState === 'DESTROYED' ? { stoppedAt: now } : {}),
    ...(nextState === 'FAILED' ? { failureCode: evidence.failureCode } : {}),
  };
}

export function completeRuntimeReset(
  instance: ChallengeInstance,
  actorUserId: string,
  evidence: RuntimeTransitionEvidence,
  now = new Date(),
): ChallengeInstance {
  if (actorUserId !== instance.ownerUserId) {
    throw new Error('Challenge instance ownership check failed.');
  }
  if (instance.state !== 'STOPPING') {
    throw new Error(`Cannot reset a challenge instance in ${instance.state} state.`);
  }
  if (instance.expiresAt <= now) {
    throw new Error('Challenge instance has expired.');
  }
  if (!isRuntimeStartAllowed(instance.runtimeId)) {
    throw new Error('Challenge runtime is not enabled.');
  }
  if (!evidence.runnerConfirmed || !evidence.resourceRemoved) {
    throw new Error('Runner confirmation and resource removal are required to reset a challenge instance.');
  }

  return {
    ...instance,
    state: 'STARTING',
    generation: instance.generation + 1,
    stoppedAt: null,
    failureCode: undefined,
  };
}

export function transitionChallengeInstance(
  instance: ChallengeInstance,
  action: ChallengeLifecycleAction,
  actorUserId: string | null,
  now = new Date(),
  evidence: RuntimeTransitionEvidence = {},
): ChallengeInstance {
  const transitions: Record<ChallengeLifecycleAction, ChallengeInstanceState> = {
    start: 'STARTING',
    'confirm-running': 'RUNNING',
    stop: 'STOPPING',
    'confirm-stopped': 'STOPPED',
    expire: 'EXPIRED',
    fail: 'FAILED',
    destroy: 'DESTROYED',
  };
  return transitionRuntimeInstance(instance, transitions[action], actorUserId, evidence, now);
}
