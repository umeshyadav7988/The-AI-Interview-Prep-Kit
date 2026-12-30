import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { PayloadTooLargeError, readJson } from '../src/server/http';

describe('readJson request size limit', () => {
  const endpoint = 'http://localhost/api/kits';

  it('rejects UTF-8 bodies over 200 KB even when their UTF-16 length is smaller', async () => {
    const body = JSON.stringify('🚀'.repeat(50_000));
    expect(body.length).toBeLessThan(200_000);
    expect(Buffer.byteLength(body, 'utf8')).toBeGreaterThan(200_000);

    const request = new Request(endpoint, { method: 'POST', body });
    await expect(readJson(request, z.string())).rejects.toBeInstanceOf(PayloadTooLargeError);
  });

  it('accepts a valid JSON body exactly at the 200 KB byte limit', async () => {
    const value = 'a'.repeat(199_998);
    const body = JSON.stringify(value);
    expect(Buffer.byteLength(body, 'utf8')).toBe(200_000);

    const request = new Request(endpoint, { method: 'POST', body });
    await expect(readJson(request, z.string())).resolves.toBe(value);
  });

  it('rejects oversized ASCII bodies as before', async () => {
    const body = JSON.stringify('a'.repeat(199_999));
    const request = new Request(endpoint, { method: 'POST', body });
    await expect(readJson(request, z.string())).rejects.toBeInstanceOf(PayloadTooLargeError);
  });
});
