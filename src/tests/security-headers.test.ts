import { describe, expect, it } from 'vitest';
import express from 'express';
import request from 'supertest';
import { app } from '../index';
import { frontendUrl } from '../utils/config';

describe('safety headers', () => {
  it('sends them on health, API, MCP and unknown paths, and never names Express', async () => {
    const answers = await Promise.all([
      request(app).get('/health'),
      request(app).get('/api/app-mode'),
      request(app).get('/mcp'),
      request(app).get('/api/no-such-path'),
    ]);
    for (const res of answers) {
      expect(res.headers['x-powered-by']).toBeUndefined();
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
      expect(res.headers['x-frame-options']).toBe('DENY');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
    }
    for (const res of answers) {
      expect(res.headers['content-security-policy']).toBe(
        "default-src 'none';base-uri 'none';form-action 'none';frame-ancestors 'none'",
      );
      expect(res.headers['cache-control']).toBe('no-cache, no-store, must-revalidate');
    }
  });

  it('answers a path no route knows with the API’s own 404, not an HTML page', async () => {
    const res = await request(app).get('/api/no-such-path');
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.body).toEqual({ error: { code: 'NOT_FOUND', message: 'Not found' } });
  });

  it('writes <, > and & in JSON answers as escapes, so no answer reads as HTML', async () => {
    expect(app.get('json escape')).toBe(true);
    // What the setting does to text from a mail, on a route of the same kind.
    const routes = express().set('json escape', app.get('json escape'));
    routes.get('/', (_req, res) => void res.json({ subject: '<img src=x onerror=alert(1)> & co' }));
    const res = await request(routes).get('/');
    expect(res.text).toBe('{"subject":"\\u003cimg src=x onerror=alert(1)\\u003e \\u0026 co"}');
    expect(res.body.subject).toBe('<img src=x onerror=alert(1)> & co');
  });
  });

  it('keeps cookie calls from the app working', async () => {
    const res = await request(app).get('/api/app-mode').set('Origin', frontendUrl());
    expect(res.status).toBe(200);
    expect(res.headers['access-control-allow-origin']).toBe(frontendUrl());
    expect(res.headers['access-control-allow-credentials']).toBe('true');
    expect(res.headers['cross-origin-resource-policy']).toBe('same-origin');
  });
});
