import { z } from 'zod';

const uuidSchema = z.string().uuid();
const imageDigestSchema = z.string().regex(
  /^[a-z0-9]+(?:[._-][a-z0-9]+)*(?::[0-9]{1,5})?(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*@sha256:[a-f0-9]{64}$/,
);
const writableTmpfsSchema = z.object({
  path: z.string()
    .regex(/^\/(?:tmp|var\/tmp)\/[A-Za-z0-9._/-]{1,128}$/)
    .refine((path) => !path.split('/').some((part) => part === '.' || part === '..')),
  sizeMb: z.number().int().min(1).max(256),
}).strict();

export const approvedChallengeDefinitionSchema = z.object({
  challengeId: uuidSchema,
  imageDigest: imageDigestSchema,
  containerUser: z.string().regex(/^[1-9][0-9]*:[1-9][0-9]*$/),
  servicePort: z.number().int().min(1).max(65535),
  startupTimeoutMs: z.number().int().min(1000).max(120_000),
  healthCheck: z.object({
    protocol: z.literal('HTTP'),
    path: z.string().regex(/^\/[A-Za-z0-9/_-]{0,255}$/),
    expectedStatus: z.number().int().min(200).max(399),
    intervalMs: z.number().int().min(100).max(10_000),
    maximumAttempts: z.number().int().min(1).max(120),
  }),
  maximumLifetimeSeconds: z.number().int().min(1).max(3600),
  memoryLimitMb: z.number().int().min(64).max(4096),
  cpuLimitMilli: z.number().int().min(100).max(4000),
  processLimit: z.number().int().min(16).max(512),
  storageLimitMb: z.number().int().min(16).max(4096),
  writableTmpfs: z.array(writableTmpfsSchema).max(8),
  networkPolicy: z.literal('NONE'),
  enabled: z.boolean(),
}).strict().superRefine((definition, context) => {
  const paths = new Set<string>();
  let totalWritableMb = 0;
  for (const [index, mount] of definition.writableTmpfs.entries()) {
    if (paths.has(mount.path)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['writableTmpfs', index, 'path'],
        message: 'Writable tmpfs paths must be unique.',
      });
    }
    paths.add(mount.path);
    totalWritableMb += mount.sizeMb;
  }
  if (totalWritableMb > definition.storageLimitMb) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['writableTmpfs'],
      message: 'Writable tmpfs sizes cannot exceed the storage limit.',
    });
  }
});

export type ApprovedChallengeDefinition = z.infer<typeof approvedChallengeDefinitionSchema>;

export function loadApprovedChallengeDefinitions(
  definitions: readonly unknown[],
): ReadonlyMap<string, ApprovedChallengeDefinition> {
  const parsed = definitions.map((definition) => approvedChallengeDefinitionSchema.parse(definition));
  const result = new Map<string, ApprovedChallengeDefinition>();
  for (const definition of parsed) {
    if (result.has(definition.challengeId)) {
      throw new Error('Approved challenge definitions must have unique challenge IDs.');
    }
    result.set(definition.challengeId, definition);
  }
  return result;
}

// No challenge image or execution policy has been approved for this phase.
export const approvedChallengeDefinitions = loadApprovedChallengeDefinitions([]);
