/**
 * App Store subscriptions — pure rules (unit-tested, no DB, no network).
 *
 * A subscription is stored with provider 'app_store' and the "web" shape used by
 * Stripe/dLocal Go (status + currentPeriodEnd), so premium.service honours it.
 */
const crypto = require('crypto');

const PROVIDER = 'app_store';
const AUTO_RENEWABLE = 'Auto-Renewable Subscription';

/**
 * productId → plan mapping from APPLE_IAP_PRODUCT_PLANS:
 *   JSON  {"com.kultura.premium.weekly":"weekly", ...}
 *   or    "com.kultura.premium.weekly:weekly,com.kultura.premium.monthly:monthly"
 */
const parseProductPlans = (raw) => {
    const text = String(raw || '').trim();
    if (!text) return {};
    if (text.startsWith('{')) {
        try {
            const parsed = JSON.parse(text);
            return parsed && typeof parsed === 'object' ? parsed : {};
        } catch {
            return {};
        }
    }
    return Object.fromEntries(text.split(',')
        .map(pair => pair.split(':').map(part => part.trim()))
        .filter(([productId, plan]) => productId && plan));
};

const planForProduct = (productId, env = process.env) => parseProductPlans(env.APPLE_IAP_PRODUCT_PLANS)[productId] || null;

const recordKey = (originalTransactionId) => `${PROVIDER}:${originalTransactionId}`;

/** Status from a decoded StoreKit transaction. */
const statusOf = (tx, now = Date.now()) => {
    if (tx.revocationDate) return 'revoked';
    if (!tx.expiresDate || Number(tx.expiresDate) <= now) return 'expired';
    return 'active';
};

/** $set for the subscription record of a decoded transaction. */
const buildSubscriptionUpdate = (tx, { userId, plan, now = Date.now() }) => {
    const status = statusOf(tx, now);
    const key = recordKey(tx.originalTransactionId);
    return {
        userId,
        provider: PROVIDER,
        subscriptionId: tx.productId,
        packageName: tx.bundleId,
        purchaseToken: key,
        offerToken: plan,
        orderId: String(tx.transactionId),
        externalSubscriptionId: key,
        originalTransactionId: String(tx.originalTransactionId),
        ...(tx.appAccountToken ? { appAccountToken: tx.appAccountToken } : {}),
        environment: tx.environment,
        status,
        currentPeriodStart: tx.purchaseDate ? new Date(Number(tx.purchaseDate)) : undefined,
        currentPeriodEnd: status === 'revoked'
            ? new Date(Number(tx.revocationDate))
            : (tx.expiresDate ? new Date(Number(tx.expiresDate)) : new Date(now)),
        updated_at: new Date(now)
    };
};

/**
 * Applies an App Store Server Notification v2 to the stored record fields.
 * Returns the $set to apply (null = nothing to change).
 */
const applyNotification = ({ notificationType, subtype }, tx, renewal, now = Date.now()) => {
    switch (notificationType) {
        case 'SUBSCRIBED':
        case 'DID_RENEW':
        case 'OFFER_REDEEMED':
        case 'DID_CHANGE_RENEWAL_PREF':
        case 'RENEWAL_EXTENDED':
        case 'REFUND_REVERSED':
            if (!tx) return null;
            return {
                status: statusOf(tx, now),
                currentPeriodEnd: tx.expiresDate ? new Date(Number(tx.expiresDate)) : undefined,
                orderId: tx.transactionId ? String(tx.transactionId) : undefined,
                subscriptionId: tx.productId,
                ...(renewal ? { cancelAtPeriodEnd: Number(renewal.autoRenewStatus) === 0 } : {})
            };
        case 'DID_CHANGE_RENEWAL_STATUS':
            return renewal ? { cancelAtPeriodEnd: Number(renewal.autoRenewStatus) === 0 } : null;
        case 'DID_FAIL_TO_RENEW':
            // Grace period: keep access until it ends; otherwise billing retry without access.
            if (subtype === 'GRACE_PERIOD' && renewal?.gracePeriodExpiresDate) {
                return { status: 'active', currentPeriodEnd: new Date(Number(renewal.gracePeriodExpiresDate)) };
            }
            return { status: 'billing_retry' };
        case 'EXPIRED':
        case 'GRACE_PERIOD_EXPIRED':
            return { status: 'expired', cancelAtPeriodEnd: true };
        case 'REFUND':
        case 'REVOKE':
            return {
                status: notificationType === 'REFUND' ? 'refunded' : 'revoked',
                currentPeriodEnd: tx?.revocationDate ? new Date(Number(tx.revocationDate)) : new Date(now)
            };
        default:
            return null;
    }
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const URL_NAMESPACE = Buffer.from('6ba7b8119dad11d180b400c04fd430c8', 'hex');

/**
 * appAccountToken the iOS app sends for a user (mirror of InAppPurchaseService.appAccountToken):
 * the user id itself when it is a UUID, otherwise RFC 4122 v5 (URL namespace) of "kultura:<userId>".
 */
const appAccountTokenFor = (userId) => {
    const id = String(userId || '');
    if (UUID_RE.test(id)) return id.toLowerCase();
    const hash = crypto.createHash('sha1').update(Buffer.concat([URL_NAMESPACE, Buffer.from(`kultura:${id}`, 'utf8')])).digest();
    hash[6] = (hash[6] & 0x0f) | 0x50;
    hash[8] = (hash[8] & 0x3f) | 0x80;
    const hex = hash.subarray(0, 16).toString('hex');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
};

/**
 * A subscription linked to another account moves to the caller when the transaction was bought
 * from the caller's account (matching appAccountToken) or the app explicitly asks for it
 * (user-initiated purchase / restore). Background renewals never move it.
 */
const canTransfer = (tx, userId, { transfer = false } = {}) =>
    transfer === true || (Boolean(tx?.appAccountToken) && String(tx.appAccountToken).toLowerCase() === appAccountTokenFor(userId));

/** Drops undefined values (so $set never unsets fields). */
const compact = (object) => Object.fromEntries(Object.entries(object || {}).filter(([, value]) => value !== undefined));

module.exports = {
    PROVIDER,
    AUTO_RENEWABLE,
    parseProductPlans,
    planForProduct,
    recordKey,
    statusOf,
    buildSubscriptionUpdate,
    applyNotification,
    appAccountTokenFor,
    canTransfer,
    compact
};
