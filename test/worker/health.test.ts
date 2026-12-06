import { exports } from 'cloudflare:workers';
import { describe, expect, it } from 'vitest';

describe('GET /api/health', () => {
  it('reports ok and the last applied D1 migration', async () => {
    const response = await exports.default.fetch('http://localhost/api/health');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: 'ok', migration: '0003_change_budget.sql' });
  });

  it('answers unknown API paths with 404 JSON', async () => {
    const response = await exports.default.fetch('http://localhost/api/nope');
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
  });
});
