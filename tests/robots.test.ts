import { afterEach, describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { isAllowedBy, isCrawlAllowed, parseRobots, robotsCacheClear } from '../src/core/net/robots';

const originalFetch = globalThis.fetch;
const originalPrivateNetwork = process.env.ALLOW_PRIVATE_NETWORK;
const originalRespectRobots = process.env.RESPECT_ROBOTS;
const origin = 'https://8.8.8.8';

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalPrivateNetwork === undefined) delete process.env.ALLOW_PRIVATE_NETWORK;
  else process.env.ALLOW_PRIVATE_NETWORK = originalPrivateNetwork;
  if (originalRespectRobots === undefined) delete process.env.RESPECT_ROBOTS;
  else process.env.RESPECT_ROBOTS = originalRespectRobots;
  robotsCacheClear();
});

function mockRobotsFetch(handler: (url: URL) => Response) {
  process.env.ALLOW_PRIVATE_NETWORK = 'false';
  process.env.RESPECT_ROBOTS = 'true';
  const requests: { url: string; redirect?: RequestRedirect }[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    requests.push({ url: url.toString(), redirect: init?.redirect });
    return handler(url);
  };
  return requests;
}

function redirect(location: string) {
  return new Response(null, { status: 302, headers: { location } });
}

describe('robots.txt redirects', () => {
  it('follows a validated relative redirect and uses the destination rules', async () => {
    const requests = mockRobotsFetch((url) => url.pathname === '/robots.txt'
      ? redirect('/policy.txt')
      : new Response('User-agent: *\nDisallow: /private\n'));
    const result = await isCrawlAllowed(new URL(origin + '/private'));
    assert.equal(result.allowed, false);
    assert.deepEqual(requests, [
      { url: origin + '/robots.txt', redirect: 'manual' },
      { url: origin + '/policy.txt', redirect: 'manual' },
    ]);
  });

  it('does not request a redirect destination on a private network', async () => {
    const requests = mockRobotsFetch(() => redirect('http://127.0.0.1/robots.txt'));
    const result = await isCrawlAllowed(new URL(origin + '/careers'));
    // Unavailable robots.txt retains the existing allow-on-error policy.
    assert.equal(result.allowed, true);
    assert.deepEqual(requests, [{ url: origin + '/robots.txt', redirect: 'manual' }]);
  });

  it('does not request an initial private robots.txt origin', async () => {
    const requests = mockRobotsFetch(() => new Response('User-agent: *\nDisallow: /'));
    await isCrawlAllowed(new URL('http://127.0.0.1/careers'));
    assert.deepEqual(requests, []);
  });

  it('stops a redirect loop after four followed redirects', async () => {
    const requests = mockRobotsFetch(() => redirect('/robots.txt'));
    await isCrawlAllowed(new URL(origin + '/careers'));
    assert.equal(requests.length, 5);
    assert.ok(requests.every((request) => request.redirect === 'manual'));
  });

  it('still denies crawling when a redirected robots.txt returns 403', async () => {
    const requests = mockRobotsFetch((url) => url.pathname === '/robots.txt'
      ? redirect('/policy.txt')
      : new Response(null, { status: 403 }));
    const result = await isCrawlAllowed(new URL(origin + '/careers'));
    assert.equal(result.allowed, false);
    assert.equal(requests.length, 2);
  });
});

describe('robots.txt rule matching', () => {
  it('prefers Allow over an equally specific Disallow in either order', () => {
    for (const rules of [
      'Disallow: /careers\nAllow: /careers',
      'Allow: /careers\nDisallow: /careers',
    ]) {
      const robots = parseRobots('User-agent: *\n' + rules);
      assert.equal(isAllowedBy(robots, '/careers/backend'), true);
    }
  });

  it('keeps a longer Disallow more specific than a shorter Allow', () => {
    const robots = parseRobots('User-agent: *\nAllow: /careers\nDisallow: /careers/private');
    assert.equal(isAllowedBy(robots, '/careers/private'), false);
  });

  it('checks query parameters and excludes fragments when matching rules', async () => {
    const requests = mockRobotsFetch(() =>
      new Response('User-agent: *\nDisallow: /careers?preview=1$\n'));
    assert.equal((await isCrawlAllowed(new URL(origin + '/careers?preview=1#details'))).allowed, false);
    assert.equal((await isCrawlAllowed(new URL(origin + '/careers?preview=0'))).allowed, true);
    assert.equal((await isCrawlAllowed(new URL(origin + '/careers'))).allowed, true);
    assert.equal(requests.length, 1); // same origin uses the cached rules
  });
});
