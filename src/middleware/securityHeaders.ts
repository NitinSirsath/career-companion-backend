import type { RequestHandler } from 'express';
import helmet from 'helmet';

/** Every answer is about one user or about the service at this moment: no browser or proxy keeps it. */
const NO_STORE = 'no-cache, no-store, must-revalidate';

/**
 * Standard safety headers on every answer, health checks and MCP included. Helmet removes
 * `X-Powered-By` and adds nosniff, HSTS and the other defaults. The API answers only JSON and
 * redirects, so its own policy allows nothing to load, no form to send and no page to show it in a
 * frame; the three directives that do not fall back to `default-src` are written out (Google
 * security review, CASA, 30 Nov 2026).
 */
export const securityHeaders: RequestHandler[] = [
  helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'none'"],
        baseUri: ["'none'"],
        formAction: ["'none'"],
        frameAncestors: ["'none'"],
      },
    },
    xFrameOptions: { action: 'deny' },
  }),
  (_req, res, next) => {
    res.set('Cache-Control', NO_STORE);
    next();
  },
];
