import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import session from 'express-session';
import pgSession from 'connect-pg-simple';
import { Pool } from 'pg';
import dotenv from 'dotenv';
import {
  cookieSecret,
  databaseUrl,
  frontendUrl,
  isProduction,
  isTest,
  port,
  sessionSecret,
  startupWarnings,
  trustProxyHops,
  validateProductionConfig,
  validateRequiredSecrets,
} from './utils/config';
import { logError, logEvent, logWarn } from './utils/log';
import { createMcpRouter } from './mcp/router';
import { healthRouter } from './routes/health';
import { requestContext } from './middleware/requestContext';
import { securityHeaders } from './middleware/securityHeaders';
import { clientAddressCheck } from './middleware/clientAddressCheck';
import { apiLimit, signInLimit } from './middleware/rateLimits';
import { parsesOwnBody } from './routes/mailbox';

dotenv.config();
validateProductionConfig();
// Fail at startup, not inside the first request that needs a key. Tests set their own keys.
if (!isTest()) validateRequiredSecrets();
for (const message of startupWarnings()) logWarn('config_warning', { message });

const app = express();
// JSON answers write <, > and & as \u003c, \u003e and \u0026: text from a mail can never read as
// HTML, even outside the app (Google security review, CASA, 30 Nov 2026). JSON.parse reads it back.
app.set('json escape', true);
// Explicit deployment setting; never trust arbitrary forwarded headers by default.
const proxyHops = trustProxyHops();
if (proxyHops) app.set('trust proxy', proxyHops);

// Request ID and one line per request, before everything else so every route is covered.
app.use(requestContext);
app.use(securityHeaders);
app.use(clientAddressCheck);

// MCP endpoint (ADR-0002). Mounted right after the request ID, before CORS, the global JSON
// parser, cookies and session: its own 128 KB body limit must apply, and it accepts only Bearer
// integration tokens.
app.use('/mcp', createMcpRouter());
app.use(healthRouter);

app.use(cors({ credentials: true, origin: frontendUrl() }));
// A reply may carry files as base64: its route reads its own larger body in the mailbox router,
// only after sign-in and the request limits. Every other route keeps the default limit.
const jsonBody = express.json();
app.use((req, res, next) => (parsesOwnBody(req) ? next() : jsonBody(req, res, next)));
// cookie-parser with a secret enables signed cookies used for OAuth state (CSRF protection).
app.use(cookieParser(cookieSecret()));

// --- Session Setup ---
const PgStore = pgSession(session);
const dbPool = new Pool({
  connectionString: databaseUrl(),
});

app.use(
  session({
    store: new PgStore({
      pool: dbPool,
      tableName: 'session',
    }),
    secret: sessionSecret(),
    resave: false,
    saveUninitialized: false,
    name: 'cc_session',
    cookie: {
      httpOnly: true,
      secure: isProduction(),
      sameSite: 'lax',
      maxAge: 30 * 24 * 60 * 60 * 1000, // 30 days
    },
  }),
);

// Request limits (middleware/rateLimits.ts): sign-in per network address, the rest per user.
app.use('/api/auth', signInLimit);
app.use('/api', apiLimit);

import { authRouter } from './routes/auth';
import { applicationRouter } from './routes/application';
import { gmailRouter } from './routes/gmail';
import { emailRouter } from './routes/email';
import { blockedSenderRouter } from './routes/blockedSenders';
import { conversationRouter } from './routes/conversation';
import { mailboxRouter } from './routes/mailbox';
import { workspaceRouter } from './routes/workspace';
import { dashboardRouter } from './routes/dashboard';
import { agendaRouter } from './routes/agenda';
import { actionRouter } from './routes/action';
import { aiRouter } from './routes/ai';
import { integrationTokenRouter } from './routes/integrationTokens';
import { submissionRouter } from './routes/submissions';
import { sandboxRouter } from './routes/sandbox';
import { appModeRouter } from './routes/appMode';
import { alertsRouter } from './routes/alerts';
import { adminRouter } from './routes/admin';
import { messagesRouter } from './routes/messages';
import { invitesRouter } from './routes/invites';
import { coreListRouter } from './routes/coreList';
import { setupCodesRouter } from './routes/setupCodes';
import { errorHandler, unknownPath } from './middleware/error';

app.use('/api/app-mode', appModeRouter);
app.use('/api/auth', authRouter);
app.use('/api/applications', applicationRouter);
app.use('/api/gmail', gmailRouter);
app.use('/api/emails', emailRouter);
app.use('/api/conversations', conversationRouter);
app.use('/api/blocked-senders', blockedSenderRouter);
app.use('/api/mailbox', mailboxRouter);
app.use('/api/actions', actionRouter);
app.use('/api/agenda', agendaRouter);
app.use('/api/workspace', workspaceRouter);
app.use('/api/dashboard', dashboardRouter);
app.use('/api/ai', aiRouter);
app.use('/api/integration-tokens', integrationTokenRouter);
app.use('/api/submissions', submissionRouter);
app.use('/api/alerts', alertsRouter);
app.use('/api/admin', adminRouter);
app.use('/api/messages', messagesRouter);
app.use('/api/invites', invitesRouter);
app.use('/api/core-list', coreListRouter);
app.use('/api/setup-codes', setupCodesRouter);
// Dev mode and test accounts only: answers 404 for everyone else (middleware/appMode.ts).
app.use('/api/sandbox', sandboxRouter);

app.use(unknownPath);
app.use(errorHandler);

import { startWorkers } from './jobs/startWorkers';
import { loadFreeAISwitch } from './services/ai/freeAISwitch';
import { ensureTestAccounts } from './services/testAccounts';
import { stopQueue } from './services/queue';
import { prisma } from './db/prisma';

if (!isTest()) {
  let shuttingDown = false;
  // The owner's free AI switch first, so no worker reads a mail with the free AI switched off.
  void loadFreeAISwitch()
    .catch((err) => logError('free_ai_switch_not_loaded', {}, err))
    .then(() => startWorkers(undefined, { isShuttingDown: () => shuttingDown }));
  ensureTestAccounts().catch((err) => logError('test_accounts_failed', {}, err));

  const server = app.listen(port(), () => {
    logEvent('server_started', { port: port() });
  });

  const shutdown = async () => {
    shuttingDown = true;
    logEvent('server_stopping');
    server.close(async () => {
      await stopQueue();
      await prisma.$disconnect();
      logEvent('server_stopped');
      process.exit(0);
    });
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

export { app };
