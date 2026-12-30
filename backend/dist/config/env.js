import dotenv from 'dotenv';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { hasValidFlagVerifierKeyring } from '../lib/challenge-submissions.js';
dotenv.config({ path: fileURLToPath(new URL('../../../.env', import.meta.url)) });
const envSchema = z.object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().default(4000),
    VULNFORGE_ENABLE_LOCAL_AUTH_LAB: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
    VULNFORGE_ENABLE_LOCAL_ACCESS_LAB: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
    VULNFORGE_CHALLENGE_RUNNER_URL: z.string().url().refine((value) => {
        try {
            const url = new URL(value);
            return (url.protocol === 'https:' || (url.protocol === 'http:'
                && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
                && !url.username
                && !url.password
                && url.pathname === '/'
                && !url.search
                && !url.hash;
        }
        catch {
            return false;
        }
    }, 'VULNFORGE_CHALLENGE_RUNNER_URL must be an HTTPS origin or a loopback HTTP origin without credentials or a path.')
        .optional(),
    VULNFORGE_CHALLENGE_RUNNER_TIMEOUT_MS: z.coerce.number().int().min(100).max(30_000).default(5_000),
    VULNFORGE_CHALLENGE_RUNNER_KEY_ID: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
    VULNFORGE_CHALLENGE_RUNNER_SECRET: z.string().regex(/^[A-Za-z0-9+/]+={0,2}$/).optional(),
    DATABASE_URL: z.string().url(),
    CORS_ORIGIN: z.string().url().refine((value) => {
        try {
            return value !== '*' && new URL(value).origin === value;
        }
        catch {
            return false;
        }
    }, 'CORS_ORIGIN must be one explicit frontend origin without a path.')
        .default('http://localhost:5173'),
    SESSION_SECRET: z.string().min(32),
});
const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
    console.error('Invalid environment configuration:', parsed.error.flatten());
    throw new Error('Environment validation failed.');
}
const env = parsed.data;
if (env.NODE_ENV === 'production'
    && env.VULNFORGE_CHALLENGE_RUNNER_URL
    && new URL(env.VULNFORGE_CHALLENGE_RUNNER_URL).protocol !== 'https:') {
    throw new Error('Production challenge runner URL must use HTTPS.');
}
if (Boolean(env.VULNFORGE_CHALLENGE_RUNNER_URL
    || env.VULNFORGE_CHALLENGE_RUNNER_KEY_ID
    || env.VULNFORGE_CHALLENGE_RUNNER_SECRET)
    && !(env.VULNFORGE_CHALLENGE_RUNNER_URL
        && env.VULNFORGE_CHALLENGE_RUNNER_KEY_ID
        && env.VULNFORGE_CHALLENGE_RUNNER_SECRET)) {
    throw new Error('Challenge runner URL and both runner service authentication variables must be configured together.');
}
if (env.VULNFORGE_CHALLENGE_RUNNER_SECRET) {
    const key = Buffer.from(env.VULNFORGE_CHALLENGE_RUNNER_SECRET, 'base64');
    if (key.byteLength < 32 || key.toString('base64').replace(/=+$/, '')
        !== env.VULNFORGE_CHALLENGE_RUNNER_SECRET.replace(/=+$/, '')) {
        throw new Error('Challenge runner service secret must be canonical base64 for at least 32 bytes.');
    }
}
if (env.NODE_ENV === 'production') {
    const missingProductionVariables = [
        'DATABASE_URL',
        'CORS_ORIGIN',
    ].filter((name) => !process.env[name]);
    if (missingProductionVariables.length > 0) {
        console.error(`Missing required production environment variables: ${missingProductionVariables.join(', ')}`);
        throw new Error('Production environment configuration is incomplete.');
    }
    if (!hasValidFlagVerifierKeyring()) {
        console.error('VULNFORGE_FLAG_HMAC_KEYS must be a JSON map of versions to base64-encoded keys of at least 32 bytes.');
        throw new Error('Production flag verification configuration is invalid.');
    }
}
if (/^(change_me|replace_with|your_.*|example)/i.test(env.SESSION_SECRET)) {
    throw new Error('SESSION_SECRET must be set to a unique, strong secret; example and development placeholders are not permitted.');
}
export { env };
export default env;
