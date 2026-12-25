const { createHmac, randomBytes, randomInt, timingSafeEqual } = require("crypto");
const {
    getAdministratorGroups,
    sendGroupAdminPortalCode,
    normalizeId,
} = require("./access");

const createGroupAdminAuth = (dependencies) => {
    const codeChallenges = new Map();
    const sessions = new Map();
    const phoneRateLimits = new Map();
    const ipRateLimits = new Map();
    const administratorCache = new Map();
    const otpSecret = randomBytes(32);
    let lastRateLimitCleanupAt = 0;
    const CODE_TTL_MS = 5 * 60 * 1000;
    const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
    const ADMIN_CACHE_TTL_MS = 30 * 1000;

    const normalizePhone = (value) => {
        const phone = normalizeId(value).replace(/\D/g, "");
        if (phone.length < 7 || phone.length > 15) {
            const error = new Error("Introduce un número con código de país y entre 7 y 15 dígitos.");
            error.status = 400;
            throw error;
        }
        return phone;
    };

    const hash = (value) => createHmac("sha256", otpSecret).update(value).digest("hex");

    const isAllowedByRateLimit = (map, key, limit, intervalMs) => {
        const now = Date.now();
        const timestamps = (map.get(key) || []).filter((timestamp) => now - timestamp < intervalMs);
        if (timestamps.length >= limit) {
            map.set(key, timestamps);
            return false;
        }
        timestamps.push(now);
        map.set(key, timestamps);
        return true;
    };

    const cleanupExpired = () => {
        const now = Date.now();
        for (const [phone, challenge] of codeChallenges) {
            if (challenge.expiresAt <= now) codeChallenges.delete(phone);
        }
        for (const [tokenHash, session] of sessions) {
            if (session.expiresAt <= now) sessions.delete(tokenHash);
        }
        for (const [phone, entry] of administratorCache) {
            if (entry.expiresAt <= now) administratorCache.delete(phone);
        }
        if (now - lastRateLimitCleanupAt < 60 * 1000) return;
        lastRateLimitCleanupAt = now;
        for (const rateLimits of [phoneRateLimits, ipRateLimits]) {
            for (const [key, timestamps] of rateLimits) {
                const activeTimestamps = timestamps.filter((timestamp) => now - timestamp < 15 * 60 * 1000);
                if (activeTimestamps.length) rateLimits.set(key, activeTimestamps);
                else rateLimits.delete(key);
            }
            while (rateLimits.size > 10000) {
                rateLimits.delete(rateLimits.keys().next().value);
            }
        }
    };

    const getCachedAdministratorGroups = async (phone, forceRefresh = false) => {
        const cached = administratorCache.get(phone);
        if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.groups;
        const groups = await dependencies.getAdministratorGroups(phone);
        administratorCache.set(phone, { groups, expiresAt: Date.now() + ADMIN_CACHE_TTL_MS });
        return groups;
    };

    const requestCode = async (inputPhone, ipAddress = "unknown") => {
        cleanupExpired();
        const phone = normalizePhone(inputPhone);
        if (
            !isAllowedByRateLimit(phoneRateLimits, phone, 3, 15 * 60 * 1000) ||
            !isAllowedByRateLimit(ipRateLimits, String(ipAddress || "unknown"), 10, 15 * 60 * 1000)
        ) {
            const error = new Error("Demasiados intentos. Espera antes de solicitar otro código.");
            error.status = 429;
            throw error;
        }

        const previous = codeChallenges.get(phone);
        if (previous && Date.now() - previous.requestedAt < 60 * 1000) {
            const error = new Error("Espera un minuto antes de solicitar otro código.");
            error.status = 429;
            throw error;
        }

        const groups = await getCachedAdministratorGroups(phone, true);
        if (groups.length) {
            const code = String(randomInt(100000, 1000000));
            codeChallenges.set(phone, {
                codeHash: hash(`${phone}:${code}`),
                requestedAt: Date.now(),
                expiresAt: Date.now() + CODE_TTL_MS,
                attempts: 0,
            });
            try {
                await dependencies.sendGroupAdminPortalCode(phone, code);
            } catch (error) {
                codeChallenges.delete(phone);
                throw error;
            }
        }
        return { message: "Si el número es administrador de un grupo del bot, recibirá un código por WhatsApp." };
    };

    const verifyCode = async (inputPhone, inputCode) => {
        cleanupExpired();
        const phone = normalizePhone(inputPhone);
        const challenge = codeChallenges.get(phone);
        if (!challenge || !/^\d{6}$/.test(String(inputCode || ""))) {
            const error = new Error("El código no es válido o expiró.");
            error.status = 401;
            throw error;
        }

        const candidate = Buffer.from(hash(`${phone}:${inputCode}`), "hex");
        const expected = Buffer.from(challenge.codeHash, "hex");
        if (!timingSafeEqual(candidate, expected)) {
            challenge.attempts += 1;
            if (challenge.attempts >= 5) codeChallenges.delete(phone);
            const error = new Error("El código no es válido o expiró.");
            error.status = 401;
            throw error;
        }

        codeChallenges.delete(phone);
        administratorCache.delete(phone);
        const groups = await getCachedAdministratorGroups(phone, true);
        if (!groups.length) {
            const error = new Error("El número ya no tiene permisos de administrador en grupos del bot.");
            error.status = 403;
            throw error;
        }

        const token = randomBytes(32).toString("hex");
        sessions.set(hash(token), {
            phone,
            expiresAt: Date.now() + SESSION_TTL_MS,
        });
        return { token, phone, groups };
    };

    const authenticate = async (token) => {
        cleanupExpired();
        if (!/^[a-f0-9]{64}$/.test(String(token || ""))) return null;
        const tokenHash = hash(token);
        const session = sessions.get(tokenHash);
        if (!session) return null;
        if (session.expiresAt <= Date.now()) {
            sessions.delete(tokenHash);
            return null;
        }
        const groups = await getCachedAdministratorGroups(session.phone);
        if (!groups.length) {
            sessions.delete(tokenHash);
            return null;
        }
        return { phone: session.phone, groups };
    };

    const revokeSession = (token) => {
        if (/^[a-f0-9]{64}$/.test(String(token || ""))) sessions.delete(hash(token));
    };

    const invalidateAdministratorCache = (phone) => {
        if (phone) administratorCache.delete(normalizePhone(phone));
        else administratorCache.clear();
    };

    return {
        authenticate,
        invalidateAdministratorCache,
        normalizePhone,
        requestCode,
        revokeSession,
        verifyCode,
    };
};

const groupAdminAuth = createGroupAdminAuth({
    getAdministratorGroups,
    sendGroupAdminPortalCode,
});

module.exports = {
    ...groupAdminAuth,
    createGroupAdminAuth,
};
