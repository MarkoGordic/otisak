import express from 'express';
import http from 'http';
import path from 'path';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import helmet from 'helmet';

import authRoutes from './routes/auth';
import authElpisRoutes from './routes/authElpis';
import authLdapRoutes from './routes/authLdap';
import integrationRoutes from './routes/integration';
import integrationStudentRoutes from './routes/integration-student';
import adminRoutes from './routes/admin';
import subjectRoutes from './routes/subjects';
import examCollectionRoutes from './routes/exam-collection';
import examRoutes from './routes/exam';
import practiceRoutes from './routes/practice';
import questionsRoutes from './routes/questions';
import historyRoutes from './routes/history';
import gradingRoutes from './routes/grading';
import usersRoutes from './routes/users';
import clientLogRoutes from './routes/clientLog';
import imageRoutes from './routes/images';
import { IMPORT_JSON_PATH } from './routes/exam-collection';
import { BANK_IMPORT_JSON_PATH } from './routes/questions';
import { setupWebSocket } from './ws/events';
import { startLiveStatsAggregator, stopLiveStatsAggregator } from './ws/liveStatsAggregator';
import { startExamExpiryWatcher, stopExamExpiryWatcher } from './jobs/examExpiryWatcher';
import { startLdapSyncJob, stopLdapSyncJob } from './lib/ldapSync';
import { ensureBootstrapAdmin, ensureDemoExam } from './bootstrap';
import { runMigrations } from './db/migrations';
import { closePool } from './db/client';
import { pruneOldErrorLogs } from './db/error-log';
import { assertSessionSecretIsSafe } from './session';
import { isElpisConfigured } from './elpisId';
import { requestContext } from './middleware/requestContext';
import { accessLog } from './middleware/accessLog';
import { errorHandler } from './middleware/errorHandler';
import { logger } from './lib/logger';
import { reportError } from './lib/reportError';

// Retention window for the persisted error log (days). Pruned at boot and daily.
const ERROR_LOG_RETENTION_DAYS = 30;

// Refuse to boot with an empty / known-default / too-short SESSION_SECRET.
// Forged session cookies would otherwise let anyone impersonate an admin.
try {
  assertSessionSecretIsSafe();
} catch (e) {
  logger.fatal((e as Error).message);
  process.exit(1);
}

// Process-level safety nets. Unhandled rejections / uncaught exceptions
// are almost always programmer bugs, not recoverable runtime conditions.
// We log and fail fast: a supervisor (Docker, systemd) restarts the
// process. Surviving in a half-broken state is worse - it can mean
// in-flight DB transactions never finalise.
process.on('unhandledRejection', (reason) => {
  reportError(reason, { source: 'process', context: { kind: 'unhandledRejection' } });
  process.exit(1);
});
process.on('uncaughtException', (err) => {
  reportError(err, { source: 'process', context: { kind: 'uncaughtException' } });
  process.exit(1);
});

// Optional env vars: must be non-empty if explicitly set. Required vars
// (DATABASE_URL, SESSION_SECRET) are validated where they're consumed.
function assertEnv(): void {
  const optionalKeys = ['PORT', 'CLIENT_DIST_PATH', 'CLIENT_URL'] as const;
  for (const key of optionalKeys) {
    const v = process.env[key];
    if (v !== undefined && v.trim() === '') {
      throw new Error(`${key} is set but empty`);
    }
  }
}

const app = express();

// Trust the first hop in front of us (typical: nginx / Traefik / Caddy) so
// req.ip reflects the real client address instead of the proxy's. Required
// for the rate limiter to bucket per-client rather than per-proxy. When
// running without a reverse proxy this is a no-op since the chain is empty.
// Default 1; set TRUST_PROXY_HOPS to override (e.g. "2" for nested proxies).
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS) || 1);

// First middleware: stamp a requestId, bind a child logger, and open the
// AsyncLocalStorage context so every downstream log line is correlated.
app.use(requestContext);

// Structured HTTP access log (replaces morgan): one line per request with the
// requestId, method, url, status, and duration. Pipe stdout into journald /
// loki in production. The health check is skipped so polling stays quiet.
app.use(accessLog);

// Security headers (X-Content-Type-Options, X-Frame-Options, HSTS where TLS,
// etc.). CSP is disabled because the Vite-built SPA loads inline styles +
// scripts and a strict policy would require either nonces (not generated) or
// 'unsafe-inline' (defeats the purpose). The cross-origin policies are also
// relaxed so the LAN clients can fetch assets without being upgraded into
// cross-origin-isolated contexts.
app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: false,
  }),
);

// Middleware
app.use(cookieParser());
// CORS: deployments run on local networks where the server IP varies. Echoing
// the request origin (with credentials enabled) is the only way to keep both
// the bundled SPA at the same host AND remote LAN access from any device
// working without CLIENT_URL having to be reconfigured every time.
app.use(
  cors({
    origin: (origin, cb) => cb(null, origin || true),
    credentials: true,
  }),
);
// 1 MB is plenty for every legitimate request: the biggest payload is the CSV
// import (one row per student, ~80 bytes; even 1000 students fits in <100 KB).
// A smaller cap reduces blast radius from a malicious or runaway client.
// The verify hook keeps the raw bytes on req.rawBody for the ELPIS ID webhook
// receiver, whose HMAC signature is computed over the exact wire payload.
// Exam and question bank import are the JSON bodies that legitimately exceed 1 MB: an exported
// exam carries its images inline as data: URLs (see export-json). It is skipped
// here and parsed by the route itself with a larger limit, after auth, so an
// anonymous client can't make the server buffer a big body.
const jsonParser = express.json({
  limit: '1mb',
  verify: (req, _res, buf) => {
    (req as express.Request).rawBody = buf;
  },
});
const LARGE_JSON_PATHS = new Set([IMPORT_JSON_PATH, BANK_IMPORT_JSON_PATH]);
app.use((req, res, next) => (LARGE_JSON_PATHS.has(req.path) ? next() : jsonParser(req, res, next)));

// API Routes (all under /api)
app.use('/api/auth', authRoutes);
// Optional "Continue with ELPIS ID" OAuth routes. Inert (404) unless the
// ELPIS_ID_* env is configured. Mounted after /api/auth: authRoutes only
// handles its own exact paths and calls next() otherwise, so /api/auth/elpis/*
// falls through to this router.
app.use('/api/auth/elpis', authElpisRoutes);
// Optional FreeIPA/LDAP login. Inert (status:false, login 404) unless LDAP_ENABLED + LDAP_URL +
// LDAP_BASE_DN are set. When enabled it becomes the SPA's default login (see LoginPage).
app.use('/api/auth/ldap', authLdapRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/otisak/subjects', subjectRoutes);
app.use('/api/otisak/exams', examCollectionRoutes);
app.use('/api/otisak/exams/:examId', examRoutes);
app.use('/api/otisak/users', usersRoutes);
app.use('/api/otisak/practice', practiceRoutes);
app.use('/api/otisak/questions', questionsRoutes);
app.use('/api/otisak/history', historyRoutes);
app.use('/api/otisak/grading', gradingRoutes);
app.use('/api/otisak/images', imageRoutes);
// Client-side error ingestion (unauthenticated, rate limited).
app.use('/api/_log', clientLogRoutes);

// Optional cross-app federation endpoints (Person 360 read + ELPIS-main write).
// Live OUTSIDE /api, so this MUST be mounted before express.static / the SPA
// fallback or the catch-all would serve index.html for these paths. Only mounted
// when the ELPIS ID feature is configured; every route is service-token guarded.
if (isElpisConfigured()) {
  app.use('/integration/student', integrationStudentRoutes);
  app.use('/integration', integrationRoutes);
}

// Health check
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Serve static client files in production
const clientDist = process.env.CLIENT_DIST_PATH || path.join(__dirname, '../../client/dist');
app.use(express.static(clientDist));

// Unknown /api/* routes must be a JSON 404, not the SPA. Without this the
// SPA fallback below would happily return index.html (HTML 200) for typo'd
// API paths, which masks bugs and confuses programmatic clients.
app.all('/api/*', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// SPA fallback - serve index.html for all non-API routes
app.get('*', (_req, res) => {
  res.sendFile(path.join(clientDist, 'index.html'));
});

// Centralized error handler. Registered last; Express routes any error from a
// handler that calls next(err) (or an asyncHandler-wrapped rejection) here.
app.use(errorHandler);

async function start(): Promise<void> {
  assertEnv();

  // Schema migrations: idempotent ALTER + backfill on every boot. MUST run
  // before we open the port so we never serve traffic against an
  // un-migrated DB (which would surface as cryptic SQL errors at runtime).
  await runMigrations();
  await ensureBootstrapAdmin();
  await ensureDemoExam();

  // Keep the error log bounded: prune once now, then daily. The interval is
  // unref'd so it never holds the process open on its own.
  pruneOldErrorLogs(ERROR_LOG_RETENTION_DAYS).catch((e) =>
    reportError(e, { source: 'job', context: { job: 'pruneOldErrorLogs' } }),
  );
  setInterval(
    () =>
      pruneOldErrorLogs(ERROR_LOG_RETENTION_DAYS).catch((e) =>
        reportError(e, { source: 'job', context: { job: 'pruneOldErrorLogs' } }),
      ),
    24 * 60 * 60 * 1000,
  ).unref();

  const server = http.createServer(app);
  const wss = setupWebSocket(server);

  // Background aggregator: every 5s, recompute live exam stats for monitored exams.
  // Admin RoomPage polls /live-stats and gets the cached result.
  startLiveStatsAggregator();

  // Background watcher: every 30s, find active exams whose timer has expired and
  // force-finish them server-side. Without this, students who closed their tab or
  // dropped offline would leave attempts open forever after the deadline.
  startExamExpiryWatcher();

  // Directory sync: when LDAP is enabled, mirror every FreeIPA account into OTISAK on an interval
  // (LDAP_SYNC_INTERVAL_MINUTES, default 60, 0 = manual only). See lib/ldapSync.ts.
  startLdapSyncJob();

  const PORT = process.env.PORT || 3001;
  server.listen(PORT, () => {
    logger.info({ port: PORT, clientDist }, `OTISAK server running on port ${PORT}`);
  });

  // Graceful shutdown. SIGTERM is what Docker / orchestrators send on
  // redeploy. We stop accepting new HTTP requests, close every WS
  // connection (heartbeat interval is cleared by wss.on('close')), drain
  // the DB pool so in-flight queries can finish, then exit. The unref'd
  // fallback timeout guarantees we don't hang forever if some socket
  // refuses to close.
  let shuttingDown = false;
  async function shutdown(signal: string): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, `${signal} received; shutting down gracefully`);
    // Stop background intervals first so they don't try to schedule queries
    // mid-pool-drain.
    stopExamExpiryWatcher();
    stopLdapSyncJob();
    stopLiveStatsAggregator();
    server.close((err) => {
      if (err) logger.error({ err }, 'HTTP server close error');
    });
    wss.close((err) => {
      if (err) logger.error({ err }, 'WS server close error');
    });
    try {
      await closePool();
    } catch (err) {
      logger.error({ err }, 'DB pool close error');
    }
    // 2 s grace; if any handle survives, force exit so the supervisor
    // can restart us cleanly rather than running half-dead.
    setTimeout(() => process.exit(0), 2000).unref();
  }
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

start().catch((err) => {
  reportError(err, { source: 'process', context: { kind: 'startup' } });
  process.exit(1);
});

export default app;
