export const runtimeDefinitions = [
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
const allowedTransitions = {
    CREATED: ['STARTING', 'STOPPING', 'EXPIRED', 'FAILED', 'DESTROYED'],
    STARTING: ['RUNNING', 'STOPPING', 'EXPIRED', 'FAILED'],
    RUNNING: ['STOPPING', 'EXPIRED', 'FAILED'],
    STOPPING: ['STOPPED', 'STARTING', 'EXPIRED', 'FAILED', 'DESTROYED'],
    STOPPED: ['STARTING', 'STOPPING', 'EXPIRED', 'FAILED', 'DESTROYED'],
    EXPIRED: ['DESTROYED'],
    FAILED: ['STOPPING', 'EXPIRED', 'DESTROYED'],
    DESTROYED: [],
};
export function getRuntimeDefinition(runtimeId) {
    return runtimeDefinitions.find((runtime) => runtime.id === runtimeId);
}
export function isRuntimeStartAllowed(runtimeId) {
    return getRuntimeDefinition(runtimeId)?.enabled ?? false;
}
export function isRuntimeLifetimeAllowed(runtimeId, lifetimeSeconds) {
    const runtime = getRuntimeDefinition(runtimeId);
    return runtime !== undefined
        && Number.isInteger(lifetimeSeconds)
        && lifetimeSeconds > 0
        && lifetimeSeconds <= runtime.maxLifetimeSeconds;
}
export function createChallengeInstance(id, ownerUserId, runtimeId, lifetimeSeconds, now = new Date()) {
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
export function canAccessChallengeInstance(instance, userId, now = new Date()) {
    return instance.ownerUserId === userId
        && isRuntimeStartAllowed(instance.runtimeId)
        && instance.state === 'RUNNING'
        && instance.expiresAt > now;
}
export function transitionRuntimeInstance(instance, nextState, actorUserId, evidence = {}, now = new Date()) {
    if (nextState === 'EXPIRED' || nextState === 'FAILED' || nextState === 'DESTROYED') {
        if (actorUserId !== null && actorUserId !== instance.ownerUserId) {
            throw new Error('Challenge instance ownership check failed.');
        }
    }
    else if (actorUserId !== instance.ownerUserId) {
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
export function completeRuntimeReset(instance, actorUserId, evidence, now = new Date()) {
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
export function transitionChallengeInstance(instance, action, actorUserId, now = new Date(), evidence = {}) {
    const transitions = {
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
