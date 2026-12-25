const { createHash, randomBytes, randomInt, timingSafeEqual } = require("crypto");
const { sendSubbotAdminPortalCode } = require("./access");
const {
    createSubbotAdminSession,
    deleteSubbotAdminSession,
    getSubbotAdminSession,
} = require("./sqlite_db");
const { normalizePhone } = require("./subbot_manager");

const createSubbotAdminAuth = ({ sendCode }) => {
    const challenges = new Map();
    const phoneLimits = new Map();
    const ipLimits = new Map();
    const CODE_TTL_MS = 5 * 60 * 1000;

    const hash = (value) => createHash("sha256").update(value).digest("hex");
    const checkLimit = (map, key, max, interval) => {
        const now = Date.now();
        const recent = (map.get(key) || []).filter((time) => now - time < interval);
        if (recent.length >= max) {
            map.set(key, recent);
            return false;
        }
        while (map.size >= 10000 && !map.has(key)) map.delete(map.keys().next().value);
        recent.push(now);
        map.set(key, recent);
        return true;
    };
    const cleanup = () => {
        const now = Date.now();
        for (const [phone, challenge] of challenges) if (challenge.expiresAt <= now) challenges.delete(phone);
        for (const map of [phoneLimits, ipLimits]) {
            for (const [key, timestamps] of map) {
                const active = timestamps.filter((timestamp) => now - timestamp < 15 * 60 * 1000);
                if (active.length) map.set(key, active);
                else map.delete(key);
            }
        }
        while (challenges.size > 10000) challenges.delete(challenges.keys().next().value);
    };

    const requestCode = async (inputPhone, ip) => {
        cleanup();
        const phone = normalizePhone(inputPhone);
        if (!checkLimit(phoneLimits, phone, 3, 15 * 60 * 1000)
            || !checkLimit(ipLimits, String(ip || "unknown"), 10, 15 * 60 * 1000)) {
            const error = new Error("Demasiados intentos. Espera antes de solicitar otro código.");
            error.status = 429;
            throw error;
        }
        const current = challenges.get(phone);
        if (current && Date.now() - current.requestedAt < 60_000) {
            const error = new Error("Espera un minuto antes de solicitar otro código.");
            error.status = 429;
            throw error;
        }
        const code = String(randomInt(100000, 1000000));
        challenges.set(phone, {
            digest: hash(`${phone}:${code}`),
            requestedAt: Date.now(),
            expiresAt: Date.now() + CODE_TTL_MS,
            attempts: 0,
        });
        try {
            await sendCode(phone, code);
        } catch (error) {
            challenges.delete(phone);
            throw error;
        }
        return { message: "Se envió el código por WhatsApp si el número es válido." };
    };

    const verifyCode = async (inputPhone, inputCode) => {
        cleanup();
        const phone = normalizePhone(inputPhone);
        const challenge = challenges.get(phone);
        if (!challenge || !/^\d{6}$/.test(String(inputCode || ""))) {
            const error = new Error("El código no es válido o expiró.");
            error.status = 401;
            throw error;
        }
        const actual = Buffer.from(hash(`${phone}:${inputCode}`), "hex");
        const expected = Buffer.from(challenge.digest, "hex");
        if (!timingSafeEqual(actual, expected)) {
            challenge.attempts += 1;
            if (challenge.attempts >= 5) challenges.delete(phone);
            const error = new Error("El código no es válido o expiró.");
            error.status = 401;
            throw error;
        }
        const token = randomBytes(32).toString("hex");
        await createSubbotAdminSession(hash(token), phone);
        challenges.delete(phone);
        return { token, phone };
    };

    const authenticate = async (token) => {
        cleanup();
        if (!/^[a-f0-9]{64}$/.test(String(token || ""))) return null;
        const session = await getSubbotAdminSession(hash(token));
        return session ? { phone: session.phone } : null;
    };

    const revokeSession = async (token) => {
        if (/^[a-f0-9]{64}$/.test(String(token || ""))) {
            return deleteSubbotAdminSession(hash(token));
        }
        return false;
    };

    return { authenticate, requestCode, revokeSession, verifyCode };
};

const subbotAdminAuth = createSubbotAdminAuth({ sendCode: sendSubbotAdminPortalCode });

module.exports = { ...subbotAdminAuth, createSubbotAdminAuth };
