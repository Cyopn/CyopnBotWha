const { randomBytes } = require("crypto");
const fs = require("fs/promises");
const path = require("path");
const makeWASocket = require("baileys").default;
const QRCode = require("qrcode");
const {
    DisconnectReason,
    fetchLatestBaileysVersion,
    makeCacheableSignalKeyStore,
    useMultiFileAuthState,
} = require("baileys");
const NodeCache = require("@cacheable/node-cache").default;
const P = require("pino");
const {
    createSubbotSession,
    deleteSubbotSession,
    getSubbotConfig,
    getSubbotSession,
    getSubbotSessions,
    setSubbotCommand,
    setSubbotConfig,
    updateSubbotSession,
} = require("./sqlite_db");

const authRoot = path.resolve("./auth_subbots");
const logger = P({ level: process.env.LOG_LEVEL || "warn" });
const unsupportedCommands = new Set(["subbot", "edwelcome", "edrank", "access"]);
const PAIRING_TTL_MS = 5 * 60 * 1000;
let versionPromise;
let configuredManager;

const normalizePhone = (value) => {
    const phone = String(value || "").replace(/\D/g, "");
    if (phone.length < 7 || phone.length > 15) throw new Error("El número debe incluir el código de país.");
    return phone;
};

const createSubbotManager = ({ onEvents = async () => {} } = {}) => {
    const runtime = new Map();
    const pairingLimits = new Map();
    let isShuttingDown = false;
    let creationQueue = Promise.resolve();

    const getVersion = () => {
        if (!versionPromise) versionPromise = fetchLatestBaileysVersion().then((result) => result.version);
        return versionPromise;
    };

    const safeAuthDirectory = (session) => {
        const directory = path.resolve(session.authDir);
        if (!directory.startsWith(`${authRoot}${path.sep}`)) {
            throw new Error("La ruta de credenciales de la sesión es inválida.");
        }
        return directory;
    };

    const clearReconnectTimer = (entry) => {
        if (entry?.reconnectTimer) clearTimeout(entry.reconnectTimer);
        if (entry) entry.reconnectTimer = undefined;
        if (entry?.pairingTimer) clearTimeout(entry.pairingTimer);
        if (entry) entry.pairingTimer = undefined;
    };

    const setPairingExpiry = (sessionId, entry) => {
        entry.pairingExpiresAt = Date.now() + PAIRING_TTL_MS;
        entry.pairingTimer = setTimeout(() => {
            if (runtime.get(sessionId) !== entry || entry.registered) return;
            entry.manualStop = true;
            entry.pairingCode = undefined;
            entry.qrValue = undefined;
            entry.resolveQr?.("");
            entry.resolveQr = undefined;
            entry.sock?.end(new Error("El código de vinculación expiró."));
            entry.sock = undefined;
            void updateSubbotSession(sessionId, { status: "pending" });
        }, PAIRING_TTL_MS);
        entry.pairingTimer.unref?.();
    };

    const scheduleReconnect = (sessionId, entry) => {
        if (isShuttingDown || entry.manualStop || entry.reconnectTimer) return;
        const delay = Math.min(1000 * 2 ** entry.reconnectAttempt, 30000);
        entry.reconnectAttempt += 1;
        entry.reconnectTimer = setTimeout(() => {
            entry.reconnectTimer = undefined;
            void startSession(sessionId).catch((error) => {
                console.error(`No se pudo reconectar el subbot ${sessionId}:`, error);
            });
        }, delay);
    };

    const withCreationLock = async (operation) => {
        const previous = creationQueue;
        let release;
        creationQueue = new Promise((resolve) => {
            release = resolve;
        });
        await previous;
        try {
            return await operation();
        } finally {
            release();
        }
    };

    const startSession = async (sessionId, pairing) => {
        const pairingPhone = pairing?.method === "code" ? pairing.phone : undefined;
        const requestingPairing = Boolean(pairing);
        const previousEntry = runtime.get(sessionId);
        if (previousEntry?.startPromise) return previousEntry.startPromise;
        if (previousEntry?.sock) {
            if (requestingPairing && previousEntry.pairingMethod === pairing.method
                && previousEntry.pairingExpiresAt > Date.now()) return previousEntry;
            if (requestingPairing && !previousEntry.registered) {
                previousEntry.manualStop = true;
                clearReconnectTimer(previousEntry);
                previousEntry.sock.end(new Error("El código de vinculación expiró."));
                runtime.delete(sessionId);
            } else {
                return previousEntry;
            }
        }
        const session = await getSubbotSession(sessionId);
        if (!session) throw new Error("No se encontró la sesión de subbot.");
        if (!session.enabled && !requestingPairing) throw new Error("La sesión de subbot está desactivada.");
        const entry = previousEntry || { reconnectAttempt: 0 };
        entry.manualStop = false;
        entry.pairingCode = undefined;
        entry.qrValue = undefined;
        entry.pairingMethod = pairing?.method;
        entry.pairingExpiresAt = undefined;
        entry.resolveQr = undefined;
        clearReconnectTimer(entry);
        runtime.set(sessionId, entry);
        entry.startPromise = (async () => {
            await updateSubbotSession(sessionId, { status: pairingPhone ? "pending" : "starting", lastError: null });
            const authDir = safeAuthDirectory(session);
            await fs.mkdir(authDir, { recursive: true, mode: 0o700 });
            const { state, saveCreds } = await useMultiFileAuthState(authDir);
            if (!state.creds.registered && !requestingPairing) {
                await updateSubbotSession(sessionId, { status: "pending" });
                return entry;
            }
            let resolveQr;
            if (pairing?.method === "qr") {
                entry.qrPromise = new Promise((resolve) => {
                    resolveQr = resolve;
                });
                entry.resolveQr = resolveQr;
            }
            const sock = makeWASocket({
                version: await getVersion(),
                logger,
                auth: {
                    creds: state.creds,
                    keys: makeCacheableSignalKeyStore(state.keys, logger),
                },
                msgRetryCounterCache: new NodeCache(),
            });
            entry.sock = sock;
            entry.registered = state.creds.registered;
            await updateSubbotSession(sessionId, { status: state.creds.registered ? "connecting" : "pending" });
            sock.ev.process(async (events) => {
                const current = runtime.get(sessionId);
                if (current !== entry || current.sock !== sock) return;
                if (events["creds.update"]) await saveCreds();
                if (events["connection.update"]) {
                    const { connection, lastDisconnect, qr } = events["connection.update"];
                    if (qr && pairing?.method === "qr" && !entry.registered) {
                        entry.qrValue = qr;
                        entry.resolveQr?.(qr);
                        entry.resolveQr = undefined;
                        setPairingExpiry(sessionId, entry);
                    }
                    if (connection === "open") {
                        entry.registered = true;
                        entry.pairingCode = undefined;
                        entry.qrValue = undefined;
                        if (entry.pairingTimer) clearTimeout(entry.pairingTimer);
                        entry.pairingTimer = undefined;
                        entry.pairingExpiresAt = undefined;
                        entry.reconnectAttempt = 0;
                        await updateSubbotSession(sessionId, {
                            status: "open",
                            connectedAt: new Date().toISOString(),
                            lastError: null,
                        });
                    } else if (connection === "close") {
                        entry.sock = undefined;
                        entry.resolveQr?.("");
                        entry.resolveQr = undefined;
                        if (entry.pairingTimer) clearTimeout(entry.pairingTimer);
                        entry.pairingTimer = undefined;
                        const code = lastDisconnect?.error?.output?.statusCode;
                        const loggedOut = code === DisconnectReason.loggedOut;
                        entry.registered = state.creds.registered;
                        const changes = {
                            status: loggedOut ? "logged-out" : entry.registered ? "closed" : "pending",
                            lastError: code ? `Desconexión de WhatsApp: ${code}` : null,
                        };
                        if (loggedOut) changes.enabled = false;
                        await updateSubbotSession(sessionId, changes);
                        if (loggedOut) {
                            entry.manualStop = true;
                            await fs.rm(authDir, { recursive: true, force: true });
                        } else if (entry.registered && !entry.manualStop) {
                            scheduleReconnect(sessionId, entry);
                        }
                    }
                }
                const session = await getSubbotSession(sessionId);
                if (session?.authorized) await onEvents(sock, events, session);
            });

            if (!state.creds.registered && pairing?.method === "code") {
                await new Promise((resolve) => setTimeout(resolve, 1000));
                entry.pairingCode = await sock.requestPairingCode(pairingPhone);
                setPairingExpiry(sessionId, entry);
            } else if (!state.creds.registered && pairing?.method === "qr") {
                let qrTimeout;
                const qrValue = await Promise.race([
                    entry.qrPromise,
                    new Promise((_, reject) => {
                        qrTimeout = setTimeout(() => reject(new Error("No se recibió el QR de vinculación de WhatsApp.")), 30_000);
                        qrTimeout.unref?.();
                    }),
                ]).finally(() => clearTimeout(qrTimeout));
                if (!qrValue) throw new Error("La conexión se cerró antes de generar el QR.");
            }
            return entry;
        })();
        try {
            const started = await entry.startPromise;
            entry.startPromise = undefined;
            return started;
        } catch (error) {
            entry.startPromise = undefined;
            entry.sock?.end(error instanceof Error ? error : new Error(String(error)));
            entry.sock = undefined;
            await updateSubbotSession(sessionId, { status: "error", lastError: String(error) });
            if (!requestingPairing && session.enabled) scheduleReconnect(sessionId, entry);
            throw error;
        }
    };

    const requestPairing = async (inputPhone, ownerJid, requestedMethod = "code") => {
        const ownerPhone = normalizePhone(inputPhone);
        const method = String(requestedMethod || "code");
        if (!["code", "qr"].includes(method)) throw new Error("Método de vinculación inválido.");
        const config = await getSubbotConfig();
        let session = (await getSubbotSessions(ownerPhone))[0];
        if (!session) {
            session = await withCreationLock(async () => {
                const existing = (await getSubbotSessions(ownerPhone))[0];
                if (existing) return existing;
                if (!config.enabled) throw new Error("La creación de subbots está desactivada por el propietario.");
                const sessions = await getSubbotSessions();
                if (sessions.length >= config.maxSessions) throw new Error("Se alcanzó el límite de subbots configurado por el propietario.");
                await fs.mkdir(authRoot, { recursive: true, mode: 0o700 });
                const id = randomBytes(16).toString("hex");
                return createSubbotSession({
                    id,
                    ownerPhone,
                    ownerJid: String(ownerJid || `${ownerPhone}@s.whatsapp.net`),
                    authDir: path.join(authRoot, id),
                    prefix: process.env.prefix || "!",
                });
            });
        }
        const activeEntry = runtime.get(session.id);
        if (activeEntry?.sock && activeEntry.registered) return { session, pairingCode: "", qrCode: "" };
        const reusingPairing = Boolean(
            activeEntry?.sock &&
            !activeEntry.registered &&
            activeEntry.pairingMethod === method &&
            (activeEntry.startPromise || activeEntry.pairingExpiresAt > Date.now()),
        );
        if (!reusingPairing && Date.now() - (pairingLimits.get(ownerPhone) || 0) < 60_000) {
            throw new Error("Espera un minuto antes de solicitar otro método de vinculación.");
        }
        if (!session.enabled) {
            session = await updateSubbotSession(session.id, { enabled: true, status: "starting", lastError: null });
        }
        if (!reusingPairing) pairingLimits.set(ownerPhone, Date.now());
        let entry;
        try {
            entry = await startSession(session.id, { method, phone: ownerPhone });
        } catch (error) {
            if (!reusingPairing) pairingLimits.delete(ownerPhone);
            throw error;
        }
        if (method === "code" && !entry?.pairingCode && !entry?.registered) {
            throw new Error("No se pudo generar el código. Confirma que el número corresponda al teléfono que se vinculará.");
        }
        if (method === "qr" && !entry?.qrValue && !entry?.registered) {
            throw new Error("No se pudo generar el QR de vinculación.");
        }
        return {
            session: await getSubbotSession(session.id),
            pairingCode: method === "code" ? entry.pairingCode || "" : "",
            qrCode: method === "qr" && entry.qrValue
                ? await QRCode.toDataURL(entry.qrValue, { errorCorrectionLevel: "M", margin: 2, width: 320 })
                : "",
        };
    };

    const getOwnerSessions = async (ownerPhone) => getSubbotSessions(normalizePhone(ownerPhone));

    const setSessionEnabled = async (id, enabled) => {
        if (typeof enabled !== "boolean") throw new Error("Estado de sesión inválido.");
        const session = await getSubbotSession(id);
        if (!session) throw new Error("No se encontró la sesión de subbot.");
        const entry = runtime.get(session.id);
        if (!enabled) {
            if (entry) {
                entry.manualStop = true;
                clearReconnectTimer(entry);
                runtime.delete(session.id);
                entry.sock?.end(new Error("Sesión detenida desde administración."));
            }
            return updateSubbotSession(session.id, { enabled: false, status: "stopped" });
        }
        await updateSubbotSession(session.id, { enabled: true, status: "starting", lastError: null });
        const started = await startSession(session.id);
        return getSubbotSession(session.id).then((updated) => ({ ...updated, pairingCode: started?.pairingCode || "" }));
    };

    const setCommandEnabled = async (id, commandName, enabled) => {
        const session = await getSubbotSession(id);
        if (!session) throw new Error("No se encontró la sesión de subbot.");
        return setSubbotCommand(id, commandName, enabled);
    };

    const setSessionAuthorization = async (id, authorized) => {
        if (typeof authorized !== "boolean") throw new Error("Estado de autorización inválido.");
        const session = await getSubbotSession(id);
        if (!session) throw new Error("No se encontró la sesión de subbot.");
        const entry = runtime.get(session.id);
        const shouldMarkStopped = !authorized && (
            entry?.registered || ["starting", "connecting", "open", "closed"].includes(session.status)
        );
        const updated = await updateSubbotSession(session.id, {
            authorized,
            ...(shouldMarkStopped ? { status: "stopped" } : {}),
        });
        if (!authorized && entry) {
            entry.manualStop = true;
            clearReconnectTimer(entry);
            runtime.delete(session.id);
            entry.sock?.end(new Error("La autorización de uso fue revocada."));
        } else if (authorized && updated.enabled) {
            await startSession(session.id);
        }
        return getSubbotSession(session.id);
    };

    const restartSession = async (id) => {
        const session = await getSubbotSession(id);
        if (!session) throw new Error("No se encontró la sesión de subbot.");
        const entry = runtime.get(session.id);
        if (entry) {
            entry.manualStop = true;
            clearReconnectTimer(entry);
            runtime.delete(session.id);
            entry.sock?.end(new Error("Reinicio solicitado desde administración."));
        }
        await updateSubbotSession(session.id, { enabled: true, status: "starting", lastError: null });
        await startSession(session.id);
        return getSubbotSession(session.id);
    };

    const removeSession = async (id) => {
        const session = await getSubbotSession(id);
        if (!session) return false;
        const entry = runtime.get(session.id);
        if (entry) {
            entry.manualStop = true;
            clearReconnectTimer(entry);
            runtime.delete(session.id);
            entry.sock?.end(new Error("Sesión desvinculada desde administración."));
        }
        const directory = safeAuthDirectory(session);
        await fs.rm(directory, { recursive: true, force: true });
        await deleteSubbotSession(session.id);
        return true;
    };

    const setConfig = async (config) => {
        return setSubbotConfig(config);
    };

    const initialize = async () => {
        const sessions = await getSubbotSessions();
        for (const session of sessions) {
            if (!session.enabled) continue;
            if (!session.authorized) {
                if (["starting", "connecting", "open", "closed"].includes(session.status)) {
                    await updateSubbotSession(session.id, { status: "stopped" });
                }
                continue;
            }
            if (runtime.size) await new Promise((resolve) => setTimeout(resolve, 2000));
            void startSession(session.id).catch((error) => {
                console.error(`No se pudo iniciar el subbot ${session.id}:`, error);
            });
        }
    };

    const shutdown = async () => {
        isShuttingDown = true;
        for (const entry of runtime.values()) {
            clearReconnectTimer(entry);
            entry.manualStop = true;
            entry.sock?.end(new Error("El proceso se está cerrando."));
        }
        runtime.clear();
    };

    const isCommandEnabled = async (id, commandName) => {
        const session = await getSubbotSession(id);
        return session?.commands?.[commandName] !== false;
    };

    const isCommandSupported = (commandName) => !unsupportedCommands.has(String(commandName || ""));

    return {
        getConfig: getSubbotConfig,
        getOwnerSessions,
        getSessions: getSubbotSessions,
        initialize,
        isCommandEnabled,
        isCommandSupported,
        removeSession,
        requestPairing,
        restartSession,
        setCommandEnabled,
        setConfig,
        setSessionAuthorization,
        setSessionEnabled,
        shutdown,
    };
};

const setSubbotManager = (manager) => {
    configuredManager = manager;
};

const getSubbotManager = () => {
    if (!configuredManager) throw new Error("El administrador de subbots todavía no está inicializado.");
    return configuredManager;
};

module.exports = { createSubbotManager, getSubbotManager, normalizePhone, setSubbotManager };
