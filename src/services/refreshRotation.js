const consCache = require('../../shared/util/constants.cache');

const LOCK_TTL_SECS = 10;
const DEFAULT_GRACE_SECS = 120;

/** Another request is rotating this refresh token and did not finish in time (transient: 503, not 401). */
class RefreshBusyError extends Error {
    constructor() {
        super('REFRESH_IN_PROGRESS');
        this.name = 'RefreshBusyError';
    }
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Rotates a refresh token idempotently.
 *
 * The old token stays redeemable for `graceSecs`, returning the SAME new pair, so a client whose
 * response was lost (app suspended by iOS, network drop) or that sent two refreshes at once does
 * not get logged out. A pair is only handed out while its refresh token is still live, so logout
 * and password reset keep revoking the session.
 *
 * @returns the `{ token, refreshToken }` pair, or `null` when the token is unknown/revoked (401).
 */
async function rotateRefreshToken(refreshToken, { redis, issue, graceSecs = DEFAULT_GRACE_SECS, waitMs = 5000, pollMs = 100 }) {
    const liveKey = consCache.REDIS_KEY_REFRESH_TOKEN + refreshToken;
    const rotatedKey = consCache.REDIS_KEY_ROTATED_REFRESH_TOKEN + refreshToken;
    const lockKey = consCache.REDIS_KEY_REFRESH_LOCK + refreshToken;

    const reused = await alreadyRotated(redis, rotatedKey);
    if (reused !== undefined) return reused;
    if (await redis.exists(liveKey) !== 1) return null;

    const locked = await redis.set(lockKey, '1', { NX: true, EX: LOCK_TTL_SECS });
    if (locked !== 'OK') {
        // A concurrent request is rotating this same token: share its result.
        const deadline = Date.now() + waitMs;
        while (Date.now() < deadline) {
            await sleep(pollMs);
            const result = await alreadyRotated(redis, rotatedKey);
            if (result !== undefined) return result;
            if (await redis.exists(lockKey) !== 1) {
                return await redis.exists(liveKey) === 1 ? rotateRefreshToken(refreshToken, { redis, issue, graceSecs, waitMs, pollMs }) : null;
            }
        }
        throw new RefreshBusyError();
    }

    try {
        const pair = await issue();
        await redis.setEx(rotatedKey, Number(graceSecs) || DEFAULT_GRACE_SECS, JSON.stringify(pair));
        await redis.del(liveKey);
        return pair;
    } finally {
        await redis.del(lockKey);
    }
}

/** `undefined`: not rotated yet. `null`: rotated, but the new session was revoked since. */
async function alreadyRotated(redis, rotatedKey) {
    const stored = await redis.get(rotatedKey);
    if (!stored) return undefined;
    const pair = JSON.parse(stored);
    const stillLive = await redis.exists(consCache.REDIS_KEY_REFRESH_TOKEN + pair.refreshToken) === 1;
    return stillLive ? pair : null;
}

module.exports = { rotateRefreshToken, RefreshBusyError };
