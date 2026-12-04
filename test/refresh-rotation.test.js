const test = require('node:test');
const assert = require('node:assert/strict');
const { rotateRefreshToken, RefreshBusyError } = require('../src/services/refreshRotation');

/** Minimal in-memory Redis with the subset used by the rotation (TTL driven by a fake clock). */
function fakeRedis() {
    const store = new Map();
    let now = 0;
    const alive = (key) => { const e = store.get(key); if (e && e.expiresAt !== null && e.expiresAt <= now) store.delete(key); return store.has(key); };
    return {
        advance: (secs) => { now += secs * 1000; },
        async get(key) { return alive(key) ? store.get(key).value : null; },
        async exists(key) { return alive(key) ? 1 : 0; },
        async set(key, value, { NX, EX } = {}) {
            if (NX && alive(key)) return null;
            store.set(key, { value, expiresAt: EX ? now + EX * 1000 : null });
            return 'OK';
        },
        async setEx(key, ttl, value) { store.set(key, { value, expiresAt: now + ttl * 1000 }); return 'OK'; },
        async del(key) { return store.delete(key) ? 1 : 0; }
    };
}

function issuer(redis) {
    let n = 0;
    const issue = async () => {
        n += 1;
        const pair = { token: `access-${n}`, refreshToken: `refresh-${n}` };
        await redis.setEx(`refreshTokens:${pair.refreshToken}`, 3600, '{}');
        return pair;
    };
    return { issue, count: () => n };
}

test('rotates a live refresh token and revokes the old one as a live token', async () => {
    const redis = fakeRedis();
    await redis.setEx('refreshTokens:old', 3600, '{}');
    const { issue } = issuer(redis);
    const pair = await rotateRefreshToken('old', { redis, issue });
    assert.deepEqual(pair, { token: 'access-1', refreshToken: 'refresh-1' });
    assert.equal(await redis.exists('refreshTokens:old'), 0);
});

test('reusing the old token within the grace window returns the same pair without rotating again', async () => {
    const redis = fakeRedis();
    await redis.setEx('refreshTokens:old', 3600, '{}');
    const { issue, count } = issuer(redis);
    const first = await rotateRefreshToken('old', { redis, issue, graceSecs: 120 });
    redis.advance(60);
    const again = await rotateRefreshToken('old', { redis, issue, graceSecs: 120 });
    assert.deepEqual(again, first);
    assert.equal(count(), 1);
});

test('after the grace window the old token is rejected', async () => {
    const redis = fakeRedis();
    await redis.setEx('refreshTokens:old', 3600, '{}');
    const { issue } = issuer(redis);
    await rotateRefreshToken('old', { redis, issue, graceSecs: 120 });
    redis.advance(121);
    assert.equal(await rotateRefreshToken('old', { redis, issue, graceSecs: 120 }), null);
});

test('the grace window does not resurrect a session revoked by logout', async () => {
    const redis = fakeRedis();
    await redis.setEx('refreshTokens:old', 3600, '{}');
    const { issue } = issuer(redis);
    const pair = await rotateRefreshToken('old', { redis, issue });
    await redis.del(`refreshTokens:${pair.refreshToken}`); // logout
    assert.equal(await rotateRefreshToken('old', { redis, issue }), null);
});

test('unknown refresh token is rejected', async () => {
    const redis = fakeRedis();
    assert.equal(await rotateRefreshToken('nope', { redis, issue: issuer(redis).issue }), null);
});

test('two concurrent refreshes with the same token share one rotation', async () => {
    const redis = fakeRedis();
    await redis.setEx('refreshTokens:old', 3600, '{}');
    const { issue: baseIssue, count } = issuer(redis);
    const issue = async () => { await new Promise(r => setTimeout(r, 30)); return baseIssue(); };
    const [a, b] = await Promise.all([
        rotateRefreshToken('old', { redis, issue, pollMs: 5 }),
        rotateRefreshToken('old', { redis, issue, pollMs: 5 })
    ]);
    assert.deepEqual(a, b);
    assert.equal(count(), 1);
});

test('a rotation stuck past the wait limit is a transient error, not a 401', async () => {
    const redis = fakeRedis();
    await redis.setEx('refreshTokens:old', 3600, '{}');
    await redis.set('refreshLock:old', '1', { NX: true, EX: 10 });
    await assert.rejects(rotateRefreshToken('old', { redis, issue: issuer(redis).issue, waitMs: 30, pollMs: 5 }), RefreshBusyError);
});
