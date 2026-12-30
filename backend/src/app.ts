import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import session from 'express-session';
import helmet from 'helmet';
import pg from 'pg';
import connectPgSimple from 'connect-pg-simple';
import healthRouter from './routes/health.js';
import authRouter from './routes/auth.js';
import challengesRouter from './routes/challenges.js';
import authLabRouter from './routes/auth-lab.js';
import accessControlLabRouter from './routes/access-control-lab.js';
import adminRouter from './routes/admin.js';
import platformRouter from './routes/platform.js';
import challengeRuntimeRouter from './routes/challenge-runtime.js';
import { env } from './config/env.js';
import { isAccessControlLabEnabled, isAuthLabEnabled } from './lib/auth-lab.js';
import { randomUUID } from 'node:crypto';

const app = express();
if (env.NODE_ENV === 'production') {
  app.set('trust proxy', 1);
}
app.use((_req, res, next) => {
  const requestId = randomUUID();
  res.locals.requestId = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
});
const sessionCookie = {
  httpOnly: true,
  sameSite: 'lax' as const,
  secure: env.NODE_ENV === 'production',
  maxAge: 1000 * 60 * 60 * 8,
};

app.use(
  cors({
    origin: env.CORS_ORIGIN,
    credentials: true,
  }),
);

// Build the session store. Use PostgreSQL in development/production so sessions
// survive backend restarts. Use the built-in in-memory store during automated
// testing to avoid requiring a live database just to run unit tests.
function buildSessionStore(): session.Store | undefined {
  if (env.NODE_ENV === 'test') {
    // Let express-session use its default MemoryStore for tests.
    return undefined;
  }

  const PgSession = connectPgSimple(session);
  const pool = new pg.Pool({ connectionString: env.DATABASE_URL });
  return new PgSession({
    pool,
    tableName: 'session',
    // Automatically create the session table if it does not exist.
    createTableIfMissing: true,
    // Clear expired sessions every hour.
    pruneSessionInterval: 60 * 60,
  });
}

const sessionStore = buildSessionStore();

app.use(
  session({
    name: 'vulnforge.sid',
    secret: env.SESSION_SECRET,
    resave: false,
    saveUninitialized: false,
    store: sessionStore,
    cookie: sessionCookie,
  }),
);

app.use(
  helmet({
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        connectSrc: ["'self'", env.CORS_ORIGIN],
        imgSrc: ["'self'", 'data:'],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
      },
    },
  }),
);

app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use('/api', healthRouter);
app.use('/api/auth', authRouter);
app.use('/api/admin', adminRouter);
app.use('/api', platformRouter);
app.use('/api/runtime', challengeRuntimeRouter);
if (isAuthLabEnabled(env.NODE_ENV, env.VULNFORGE_ENABLE_LOCAL_AUTH_LAB)) {
  app.use('/api/auth-lab', authLabRouter);
}
if (isAccessControlLabEnabled(env.NODE_ENV, env.VULNFORGE_ENABLE_LOCAL_ACCESS_LAB)) {
  app.use('/api/access-lab', accessControlLabRouter);
}
app.use('/api', challengesRouter);

app.use((_req, res) => {
  res.status(404).json({
    error: 'Not found',
    message: 'The requested resource does not exist.',
  });
});

app.use((error: Error, _req: Request, res: Response, _next: NextFunction) => {
  if (env.NODE_ENV === 'production') {
    res.status(500).json({
      error: 'Internal server error',
      message: 'An unexpected error occurred.',
    });
    return;
  }

  res.status(500).json({
    error: 'Unexpected error',
    message: error.message,
    stack: error.stack,
  });
});

export default app;
