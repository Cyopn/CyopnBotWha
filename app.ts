import express from "express";
import bodyParser from "body-parser";
import { randomBytes, timingSafeEqual } from "crypto";
import * as fs from "fs";
import * as fsPromises from "fs/promises";
import path from "path";

const { getAllGroupSettings, getGroupSettings, setGroupSetting } = require("./lib/db.js");
const { updateSubbotSession } = require("./lib/sqlite_db.js");
const { getMetrics, getRecentErrors, getSuggestions } = require("./lib/admin_data.js");
const { getRecentAdminActions, recordAdminAction } = require("./lib/admin_audit.js");
const { getOperationalStatus } = require("./lib/admin_status.js");
const {
  approvePendingUser,
  createAccessBackup,
  getAccessRegistry,
  normalizeId,
  notifyApprovedUser,
  restoreAccessBackup,
  setAuthorizationMode,
  setCommandEnabled,
  setGroupEnabled,
  setGroupUserBlocked,
  sendGroupAdminSettingsNotification,
  updateList,
} = require("./lib/access.js");
const groupAdminAuth = require("./lib/group_admin_auth.js");
const subbotAdminAuth = require("./lib/subbot_admin_auth.js");
const { clearGroupFeatureSettings } = require("./lib/group_features.js");
const { withYoutubeCookieFallback } = require("./lib/youtube.js");

const getCookie = (request: express.Request, name: string) => {
  const cookies = String(request.headers.cookie || "").split(";");
  const entry = cookies.map((cookie) => cookie.trim()).find((cookie) => cookie.startsWith(`${name}=`));
  return entry ? entry.slice(name.length + 1) : "";
};

const parseMetricFilters = (query: express.Request["query"]) => {
  const today = new Date().toISOString().slice(0, 10);
  const defaultFrom = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const from = typeof query.from === "string" && query.from ? query.from : defaultFrom;
  const to = typeof query.to === "string" && query.to ? query.to : today;
  const validDate = (value: string) => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const date = new Date(`${value}T00:00:00.000Z`);
    return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
  };
  if (!validDate(from) || !validDate(to) || from > to) {
    return { error: "Rango de fechas inválido." as const };
  }
  const rawGroupId = typeof query.groupId === "string" ? query.groupId.trim() : "";
  const groupId = rawGroupId.toLowerCase() === "direct" ? "direct" : normalizeId(rawGroupId);
  const command = typeof query.command === "string" ? query.command.trim().slice(0, 100) : "";
  return { filters: { from, to, groupId, command } };
};

function createApp(
  commandsMap: Map<string, { name: string, alias: string[], description: string }>,
  subbotManager: any,
) {
  const app = express();
  app.disable("x-powered-by");
  app.set("trust proxy", true);
  app.use((request: express.Request, response: express.Response, next: express.NextFunction) => {
    response.set("X-Content-Type-Options", "nosniff");
    response.set("X-Frame-Options", "DENY");
    response.set("Referrer-Policy", "same-origin");
    response.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    response.set("Content-Security-Policy", "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'");
    next();
  });
  const standardJsonParser = bodyParser.json();
  const restoreJsonParser = bodyParser.json({ limit: "15mb" });
  app.use((request: express.Request, response: express.Response, next: express.NextFunction) => {
    const parser = request.path === "/admin/restore" || request.path === "/api/admin/restore"
      ? restoreJsonParser
      : standardJsonParser;
    parser(request, response, next);
  });
  app.use(
    bodyParser.urlencoded({
      extended: true,
    }),
  );

  const adminAuth = (request: express.Request, response: express.Response, next: express.NextFunction) => {
    const expectedUser = process.env.admin_panel_user;
    const expectedPassword = process.env.admin_panel_password;
    if (!expectedUser || !expectedPassword) {
      return response.status(503).send("Panel no configurado.");
    }
    const header = request.headers.authorization || "";
    if (!header.startsWith("Basic ")) {
      response.set("WWW-Authenticate", 'Basic realm="CyopnBot Admin"');
      return response.status(401).send("Autenticacion requerida.");
    }
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    const user = separator >= 0 ? decoded.slice(0, separator) : "";
    const password = separator >= 0 ? decoded.slice(separator + 1) : "";
    if (user !== expectedUser || password !== expectedPassword) {
      response.set("WWW-Authenticate", 'Basic realm="CyopnBot Admin"');
      return response.status(401).send("Credenciales invalidas.");
    }
    response.locals.adminUser = user;
    next();
  };

  const csrfProtection = (request: express.Request, response: express.Response, next: express.NextFunction) => {
    const cookieToken = getCookie(request, "cyopn_admin_csrf");
    const bodyToken = typeof request.body?._csrf === "string"
      ? request.body._csrf
      : typeof request.body?.csrfToken === "string"
        ? request.body.csrfToken
        : "";
    if (!/^[a-f0-9]{64}$/.test(cookieToken) || !/^[a-f0-9]{64}$/.test(bodyToken)) {
      return response.status(403).send("Token CSRF inválido.");
    }
    const sameToken = timingSafeEqual(Buffer.from(cookieToken), Buffer.from(bodyToken));
    if (!sameToken) return response.status(403).send("Token CSRF inválido.");
    const origin = request.get("origin");
    if (origin) {
      try {
        if (new URL(origin).host !== request.get("host")) {
          return response.status(403).send("Origen de solicitud inválido.");
        }
      } catch (_error) {
        return response.status(403).send("Origen de solicitud inválido.");
      }
    }
    next();
  };
  const setGroupAdminCsrfCookie = (request: express.Request, response: express.Response) => {
    const csrfToken = randomBytes(32).toString("hex");
    const secureCookie = request.secure ? "; Secure" : "";
    response.append(
      "Set-Cookie",
      `cyopn_group_admin_csrf=${csrfToken}; Path=/api/group-admin; SameSite=Strict; HttpOnly${secureCookie}`,
    );
    response.set("Cache-Control", "no-store");
    return csrfToken;
  };
  const groupAdminCsrfProtection = (
    request: express.Request,
    response: express.Response,
    next: express.NextFunction,
  ) => {
    const cookieToken = getCookie(request, "cyopn_group_admin_csrf");
    const bodyToken = typeof request.body?.csrfToken === "string" ? request.body.csrfToken : "";
    if (!/^[a-f0-9]{64}$/.test(cookieToken) || !/^[a-f0-9]{64}$/.test(bodyToken)) {
      return response.status(403).json({ error: "Token CSRF inválido." });
    }
    if (!timingSafeEqual(Buffer.from(cookieToken), Buffer.from(bodyToken))) {
      return response.status(403).json({ error: "Token CSRF inválido." });
    }
    const origin = request.get("origin");
    if (origin) {
      try {
        if (new URL(origin).host !== request.get("host")) {
          return response.status(403).json({ error: "Origen de solicitud inválido." });
        }
      } catch (_error) {
        return response.status(403).json({ error: "Origen de solicitud inválido." });
      }
    }
    next();
  };
  const groupAdminSession = async (
    request: express.Request,
    response: express.Response,
    next: express.NextFunction,
  ) => {
    try {
      const session = await groupAdminAuth.authenticate(getCookie(request, "cyopn_group_admin_session"));
      if (!session) return response.status(401).json({ error: "La sesión expiró o ya no tienes permisos de administrador." });
      response.locals.groupAdmin = session;
      next();
    } catch (error) {
      console.error("No se pudo verificar la sesión de administrador de grupo:", error);
      response.status(503).json({ error: "No se pudieron verificar los permisos con WhatsApp. Inténtalo más tarde." });
    }
  };
  const setSubbotAdminCsrfCookie = (request: express.Request, response: express.Response) => {
    const csrfToken = randomBytes(32).toString("hex");
    const secureCookie = request.secure ? "; Secure" : "";
    response.append(
      "Set-Cookie",
      `cyopn_subbot_admin_csrf=${csrfToken}; Path=/api/subbot-admin; SameSite=Strict; HttpOnly${secureCookie}`,
    );
    response.set("Cache-Control", "no-store");
    return csrfToken;
  };
  const setSubbotAdminSessionCookie = (
    request: express.Request,
    response: express.Response,
    token: string,
  ) => {
    const secureCookie = request.secure ? "; Secure" : "";
    response.append(
      "Set-Cookie",
      `cyopn_subbot_admin_session=${token}; Path=/api/subbot-admin; Max-Age=2147483647; SameSite=Strict; HttpOnly${secureCookie}`,
    );
  };
  const subbotAdminCsrfProtection = (
    request: express.Request,
    response: express.Response,
    next: express.NextFunction,
  ) => {
    const cookieToken = getCookie(request, "cyopn_subbot_admin_csrf");
    const bodyToken = typeof request.body?.csrfToken === "string" ? request.body.csrfToken : "";
    if (!/^[a-f0-9]{64}$/.test(cookieToken) || !/^[a-f0-9]{64}$/.test(bodyToken)
      || !timingSafeEqual(Buffer.from(cookieToken), Buffer.from(bodyToken))) {
      return response.status(403).json({ error: "Token CSRF inválido." });
    }
    const origin = request.get("origin");
    if (origin) {
      try {
        if (new URL(origin).host !== request.get("host")) {
          return response.status(403).json({ error: "Origen de solicitud inválido." });
        }
      } catch (_error) {
        return response.status(403).json({ error: "Origen de solicitud inválido." });
      }
    }
    next();
  };
  const subbotAdminSession = async (
    request: express.Request,
    response: express.Response,
    next: express.NextFunction,
  ) => {
    try {
      const session = await subbotAdminAuth.authenticate(getCookie(request, "cyopn_subbot_admin_session"));
      if (!session) return response.status(401).json({ error: "La sesión no es válida. Vuelve a verificar tu número." });
      response.locals.subbotAdmin = session;
      setSubbotAdminSessionCookie(request, response, getCookie(request, "cyopn_subbot_admin_session"));
      next();
    } catch (error) {
      console.error("No se pudo verificar la sesión del portal de subbots:", error);
      response.status(503).json({ error: "No se pudo verificar la sesión. Inténtalo más tarde." });
    }
  };
  const sanitizeSubbotSession = (session: Record<string, any>) => ({
    id: session.id,
    ownerPhone: session.ownerPhone,
    enabled: session.enabled,
    authorized: session.authorized,
    status: session.status,
    prefix: session.prefix,
    createdAt: session.createdAt,
    connectedAt: session.connectedAt,
    lastError: session.lastError,
    commands: session.commands,
  });
  const getOwnedSubbot = async (phone: string, sessionId: string) => {
    const sessions = await subbotManager.getOwnerSessions(phone);
    return sessions.find((session: Record<string, any>) => session.id === sessionId);
  };
  const setGroupAdminSessionCookie = (request: express.Request, response: express.Response, token: string) => {
    const secureCookie = request.secure ? "; Secure" : "";
    response.append(
      "Set-Cookie",
      `cyopn_group_admin_session=${token}; Path=/api/group-admin; Max-Age=28800; SameSite=Strict; HttpOnly${secureCookie}`,
    );
  };
  const readGroupFeatureSettings = async (groupId: string) => {
    const stored = await getGroupSettings(groupId);
    return {
      welcomeEnabled: stored.welcomeEnabled === true,
      welcomeMessage: typeof stored.welcomeMessage === "string" ? stored.welcomeMessage : "¡Bienvenido/a {name} a {group}!",
      goodbyeEnabled: stored.goodbyeEnabled === true,
      goodbyeMessage: typeof stored.goodbyeMessage === "string" ? stored.goodbyeMessage : "{name} salió del grupo {group}.",
      antiSpamEnabled: stored.antiSpamEnabled === true,
      antiSpamLimit: Number.isInteger(Number(stored.antiSpamLimit)) ? Math.min(30, Math.max(3, Number(stored.antiSpamLimit))) : 5,
      antiSpamWindowSeconds: Number.isInteger(Number(stored.antiSpamWindowSeconds)) ? Math.min(120, Math.max(5, Number(stored.antiSpamWindowSeconds))) : 10,
      antiSpamAction: stored.antiSpamAction === "delete" ? "delete" : "warn",
    };
  };
  const validateGroupFeatureSettings = (input: unknown) => {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const settings = input as Record<string, unknown>;
    const booleanFields = ["welcomeEnabled", "goodbyeEnabled", "antiSpamEnabled"];
    if (booleanFields.some((field) => typeof settings[field] !== "boolean")) return null;
    const textFields = ["welcomeMessage", "goodbyeMessage"];
    if (textFields.some((field) => typeof settings[field] !== "string" || String(settings[field]).length > 500)) return null;
    const limit = Number(settings.antiSpamLimit);
    const windowSeconds = Number(settings.antiSpamWindowSeconds);
    if (!Number.isInteger(limit) || limit < 3 || limit > 30) return null;
    if (!Number.isInteger(windowSeconds) || windowSeconds < 5 || windowSeconds > 120) return null;
    if (!["warn", "delete"].includes(String(settings.antiSpamAction))) return null;
    return {
      welcomeEnabled: settings.welcomeEnabled,
      welcomeMessage: settings.welcomeMessage,
      goodbyeEnabled: settings.goodbyeEnabled,
      goodbyeMessage: settings.goodbyeMessage,
      antiSpamEnabled: settings.antiSpamEnabled,
      antiSpamLimit: limit,
      antiSpamWindowSeconds: windowSeconds,
      antiSpamAction: settings.antiSpamAction,
    };
  };
  const describeGroupFeatureChanges = (
    previous: Record<string, unknown>,
    next: Record<string, unknown>,
  ) => {
    const lines: string[] = [];
    const changed = (key: string) => previous[key] !== next[key];
    if (changed("welcomeEnabled")) lines.push(`Bienvenida: ${next.welcomeEnabled ? "activada" : "desactivada"}`);
    if (changed("welcomeMessage")) lines.push(`Mensaje de bienvenida: ${next.welcomeMessage}`);
    if (changed("goodbyeEnabled")) lines.push(`Despedida: ${next.goodbyeEnabled ? "activada" : "desactivada"}`);
    if (changed("goodbyeMessage")) lines.push(`Mensaje de despedida: ${next.goodbyeMessage}`);
    if (changed("antiSpamEnabled") || changed("antiSpamLimit") || changed("antiSpamWindowSeconds")) {
      lines.push(
        `Anti-spam: ${next.antiSpamEnabled ? "activado" : "desactivado"}, ` +
        `${next.antiSpamLimit} mensajes en ${next.antiSpamWindowSeconds} segundos`,
      );
    }
    if (changed("antiSpamAction")) {
      lines.push(`Acción anti-spam: ${next.antiSpamAction === "delete" ? "eliminar mensajes" : "avisar"}`);
    }
    return lines;
  };
  const loadAdminData = async (filters: { from: string; to: string; groupId: string; command: string }, csrfToken: string) => {
    const [registry, groupSettings, metrics, errors, suggestions, audit, subbotSessions, subbotConfig] = await Promise.all([
      getAccessRegistry(),
      getAllGroupSettings(),
      getMetrics(filters),
      getRecentErrors(),
      getSuggestions(),
      getRecentAdminActions(),
      subbotManager.getSessions(),
      subbotManager.getConfig(),
    ]);
    registry.groupSettings = groupSettings;
    registry.groups = Object.fromEntries(Object.entries(registry.groups).map(([id, group]) => [
      id,
      { ...(group as Record<string, any>), settings: groupSettings[id] || {} },
    ]));
    return {
      ...registry,
      csrfToken,
      metrics,
      metricsFilter: filters,
      errors,
      suggestions,
      audit,
      subbotSessions: subbotSessions.map(sanitizeSubbotSession),
      subbotConfig,
      operationalStatus: getOperationalStatus(),
      commands: Array.from(commandsMap.values()).sort((a, b) => a.name.localeCompare(b.name)),
    };
  };
  const setCsrfCookie = (request: express.Request, response: express.Response) => {
    let csrfToken = getCookie(request, "cyopn_admin_csrf");
    if (!/^[a-f0-9]{64}$/.test(csrfToken)) csrfToken = randomBytes(32).toString("hex");
    const secureCookie = request.secure ? "; Secure" : "";
    response.set("Set-Cookie", `cyopn_admin_csrf=${csrfToken}; Path=/; SameSite=Strict; HttpOnly${secureCookie}`);
    response.set("Cache-Control", "no-store");
    return csrfToken;
  };
  const adminActionError = (status: number, message: string) => {
    const error = new Error(message);
    Object.assign(error, { status });
    throw error;
  };
  const booleanValue = (value: unknown) => value === true || value === "true"
    ? true
    : value === false || value === "false"
      ? false
      : undefined;
  const performAdminAccessAction = async (body: Record<string, any>, actor: string) => {
    const { action, list, value } = body;
    let auditAction = "";
    let target = "";
    let notice = "";
    if (action === "authorization-mode") {
      if (!await setAuthorizationMode(body.mode)) adminActionError(400, "Modo de autorización inválido.");
      auditAction = "authorization-mode";
      target = body.mode;
    } else if (action === "approve-user") {
      if (!await approvePendingUser(body.userId)) adminActionError(409, "El usuario ya no está pendiente de autorización.");
      auditAction = "user-approved";
      target = body.userId;
      notice = await notifyApprovedUser(body.userId) ? "approved" : "approved-notification-failed";
    } else if (action === "group") {
      const enabled = booleanValue(body.enabled);
      if (enabled === undefined || !await setGroupEnabled(body.groupId, enabled)) {
        adminActionError(400, "Grupo o estado inválido.");
      }
      auditAction = enabled ? "group-allowed" : "group-blocked";
      target = body.groupId;
    } else if (action === "participant") {
      const blocked = booleanValue(body.blocked);
      if (
        blocked === undefined ||
        !normalizeId(body.groupId) ||
        !normalizeId(body.userId) ||
        !await setGroupUserBlocked(body.groupId, body.userId, blocked)
      ) {
        adminActionError(400, "Grupo, persona o estado inválido.");
      }
      auditAction = blocked ? "participant-blocked" : "participant-allowed";
      target = `${body.userId} @ ${body.groupId}`;
    } else if (action === "group-setting") {
      const settingValue = booleanValue(body.value);
      if (
        body.setting !== "rank" ||
        settingValue === undefined ||
        !normalizeId(body.groupId) ||
        !await setGroupSetting(body.groupId, body.setting, settingValue)
      ) {
        adminActionError(400, "Configuración de grupo inválida.");
      }
      auditAction = "group-setting";
      target = `${body.groupId}: ${body.setting}=${settingValue}`;
    } else if (action === "user") {
      const allowed = booleanValue(body.allowed);
      if (allowed === undefined || !normalizeId(body.userId)) adminActionError(400, "Persona o estado inválido.");
      await updateList("blacklistUsers", body.userId, allowed ? "remove" : "add");
      auditAction = allowed ? "user-allowed" : "user-blocked";
      target = body.userId;
    } else if ((action === "add" || action === "remove") && ["blacklistGroups", "blacklistUsers"].includes(list)) {
      if (!normalizeId(value)) adminActionError(400, "ID inválido.");
      await updateList(list, value, action);
      auditAction = action === "add" ? "blacklist-added" : "blacklist-removed";
      target = `${list}: ${value}`;
    } else {
      adminActionError(400, "Acción administrativa desconocida.");
    }
    await recordAdminAction({ actor, action: auditAction, target });
    return { notice };
  };
  const performCommandAction = async (body: Record<string, any>, actor: string) => {
    const enabled = booleanValue(body.enabled);
    if (
      typeof body.command !== "string" ||
      enabled === undefined ||
      !Array.from(commandsMap.values()).some((item) => item.name === body.command)
    ) {
      adminActionError(400, "Comando o estado inválido.");
    }
    await setCommandEnabled(body.command, enabled);
    await recordAdminAction({
      actor,
      action: enabled ? "command-enabled" : "command-disabled",
      target: body.command,
    });
  };
  app.get(["/", "/portal", "/portal/"], async (request: express.Request, response: express.Response) => {
    const indexPath = path.join(__dirname, "dist", "admin", "browser", "index.html");
    try {
      const html = await fsPromises.readFile(indexPath, "utf8");
      response.set("Cache-Control", "no-store");
      response.type("html").send(
        html
          .replace('<base href="/admin/">', '<base href="/">')
          .replace("<title>CyopnBot | Administración</title>", "<title>CyopnBot | Portal</title>")
          .replace("<app-root></app-root>", "<app-portal-home></app-portal-home>"),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return response.status(503).send("La aplicación Angular no está compilada. Ejecuta npm run build:admin.");
      }
      response.status(500).send(String(error));
    }
  });
  app.get("/health", (request: express.Request, response: express.Response) => {
    response.json({ info: "En linea" });
  });

  app.get(["/subbot-admin", "/subbot-admin/"], async (request: express.Request, response: express.Response) => {
    const indexPath = path.join(__dirname, "dist", "admin", "browser", "index.html");
    try {
      const html = await fsPromises.readFile(indexPath, "utf8");
      response.set("Cache-Control", "no-store");
      response.type("html").send(
        html
          .replace('<base href="/admin/">', '<base href="/subbot-admin/">')
          .replace("<app-root></app-root>", "<app-subbot-admin></app-subbot-admin>"),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return response.status(503).send("La aplicación Angular no está compilada. Ejecuta npm run build:admin.");
      }
      response.status(500).send(String(error));
    }
  });
  app.get("/api/subbot-admin/csrf", (request: express.Request, response: express.Response) => {
    response.json({ csrfToken: setSubbotAdminCsrfCookie(request, response) });
  });
  app.post("/api/subbot-admin/request-code", subbotAdminCsrfProtection, async (request: express.Request, response: express.Response) => {
    try {
      response.status(202).json(await subbotAdminAuth.requestCode(request.body?.phone, request.ip));
    } catch (error) {
      const status = (error as { status?: number }).status || 503;
      if (status >= 500) console.error("No se pudo solicitar código del portal de subbots:", error);
      response.status(status).json({
        error: status >= 500 ? "No se pudo enviar el código por WhatsApp. Inténtalo más tarde." : String(error),
      });
    }
  });
  app.post("/api/subbot-admin/verify-code", subbotAdminCsrfProtection, async (request: express.Request, response: express.Response) => {
    try {
      const result = await subbotAdminAuth.verifyCode(request.body?.phone, request.body?.code);
      setSubbotAdminSessionCookie(request, response, result.token);
      response.json({ phone: result.phone, csrfToken: setSubbotAdminCsrfCookie(request, response) });
    } catch (error) {
      const status = (error as { status?: number }).status || 503;
      if (status >= 500) console.error("No se pudo verificar el código del portal de subbots:", error);
      response.status(status).json({
        error: status >= 500 ? "No se pudo verificar el acceso con WhatsApp." : String(error),
      });
    }
  });
  app.get("/api/subbot-admin/bootstrap", async (request: express.Request, response: express.Response) => {
    try {
      const token = getCookie(request, "cyopn_subbot_admin_session");
      const session = await subbotAdminAuth.authenticate(token);
      if (!session) {
        return response.json({ authenticated: false, csrfToken: setSubbotAdminCsrfCookie(request, response) });
      }
      setSubbotAdminSessionCookie(request, response, token);
      const [sessions, config] = await Promise.all([
        subbotManager.getOwnerSessions(session.phone),
        subbotManager.getConfig(),
      ]);
      response.json({
        authenticated: true,
        phone: session.phone,
        sessions: sessions.map(sanitizeSubbotSession),
        canCreate: config.enabled,
        commands: Array.from(commandsMap.values())
          .filter((command) => subbotManager.isCommandSupported(command.name))
          .sort((a, b) => a.name.localeCompare(b.name)),
        csrfToken: setSubbotAdminCsrfCookie(request, response),
      });
    } catch (error) {
      console.error("No se pudo cargar el portal de subbots:", error);
      response.status(500).json({ error: String(error) });
    }
  });
  app.post("/api/subbot-admin/sessions", subbotAdminSession, subbotAdminCsrfProtection, async (request: express.Request, response: express.Response) => {
    const session = response.locals.subbotAdmin as { phone: string };
    const method = request.body?.method || "code";
    if (!["code", "qr"].includes(method)) {
      return response.status(400).json({ error: "El método de vinculación debe ser code o qr." });
    }
    try {
      const result = await subbotManager.requestPairing(session.phone, `${session.phone}@s.whatsapp.net`, method);
      response.json({
        session: sanitizeSubbotSession(result.session),
        pairingCode: result.pairingCode,
        qrCode: result.qrCode,
      });
    } catch (error) {
      response.status(400).json({ error: String(error) });
    }
  });
  app.post("/api/subbot-admin/sessions/:sessionId/:action", subbotAdminSession, subbotAdminCsrfProtection, async (request: express.Request, response: express.Response) => {
    const adminSession = response.locals.subbotAdmin as { phone: string };
    const sessionId = String(request.params.sessionId);
    const method = request.body?.method || "code";
    if (!["code", "qr"].includes(method)) {
      return response.status(400).json({ error: "El método de vinculación debe ser code o qr." });
    }
    try {
      const ownedSession = await getOwnedSubbot(adminSession.phone, sessionId);
      if (!ownedSession) {
        return response.status(404).json({ error: "No se encontró esa sesión en tu cuenta." });
      }
      let updated;
      let pairingCode = "";
      let qrCode = "";
      if (request.params.action === "enable") {
        const result = await subbotManager.requestPairing(adminSession.phone, `${adminSession.phone}@s.whatsapp.net`, method);
        updated = result.session;
        pairingCode = result.pairingCode;
        qrCode = result.qrCode;
      }
      else if (request.params.action === "stop") updated = await subbotManager.setSessionEnabled(sessionId, false);
      else if (request.params.action === "restart" && ["pending", "logged-out"].includes(ownedSession.status)) {
        const result = await subbotManager.requestPairing(adminSession.phone, `${adminSession.phone}@s.whatsapp.net`, method);
        updated = result.session;
        pairingCode = result.pairingCode;
        qrCode = result.qrCode;
      } else if (request.params.action === "restart") updated = await subbotManager.restartSession(sessionId);
      else if (request.params.action === "remove") {
        await subbotManager.removeSession(sessionId);
        return response.json({ success: true });
      } else return response.status(400).json({ error: "Acción de sesión inválida." });
      response.json({ session: sanitizeSubbotSession(updated), pairingCode, qrCode });
    } catch (error) {
      response.status(400).json({ error: String(error) });
    }
  });
  app.put("/api/subbot-admin/sessions/:sessionId/settings", subbotAdminSession, subbotAdminCsrfProtection, async (request: express.Request, response: express.Response) => {
    const adminSession = response.locals.subbotAdmin as { phone: string };
    const sessionId = String(request.params.sessionId);
    const prefix = request.body?.prefix;
    if (!await getOwnedSubbot(adminSession.phone, sessionId)) {
      return response.status(404).json({ error: "No se encontró esa sesión en tu cuenta." });
    }
    if (typeof prefix !== "string" || !prefix.trim() || prefix.trim().length > 8 || /\s/.test(prefix)) {
      return response.status(400).json({ error: "El prefijo debe tener entre 1 y 8 caracteres, sin espacios." });
    }
    try {
      const updated = await updateSubbotSession(sessionId, { prefix: prefix.trim() });
      response.json({ session: sanitizeSubbotSession(updated) });
    } catch (error) {
      response.status(500).json({ error: String(error) });
    }
  });
  app.post("/api/subbot-admin/sessions/:sessionId/commands/:commandName", subbotAdminSession, subbotAdminCsrfProtection, async (request: express.Request, response: express.Response) => {
    const adminSession = response.locals.subbotAdmin as { phone: string };
    const sessionId = String(request.params.sessionId);
    const enabled = request.body?.enabled;
    const commandName = String(request.params.commandName);
    if (typeof enabled !== "boolean" || !subbotManager.isCommandSupported(commandName)
      || !Array.from(commandsMap.values()).some((command) => command.name === commandName)) {
      return response.status(400).json({ error: "Comando o estado inválido." });
    }
    if (!await getOwnedSubbot(adminSession.phone, sessionId)) {
      return response.status(404).json({ error: "No se encontró esa sesión en tu cuenta." });
    }
    try {
      await subbotManager.setCommandEnabled(sessionId, commandName, enabled);
      response.json({ success: true });
    } catch (error) {
      response.status(500).json({ error: String(error) });
    }
  });
  app.post("/api/subbot-admin/logout", subbotAdminCsrfProtection, async (request: express.Request, response: express.Response) => {
    try {
      await subbotAdminAuth.revokeSession(getCookie(request, "cyopn_subbot_admin_session"));
      const secureCookie = request.secure ? "; Secure" : "";
      response.append("Set-Cookie", `cyopn_subbot_admin_session=; Path=/api/subbot-admin; Max-Age=0; SameSite=Strict; HttpOnly${secureCookie}`);
      response.json({ success: true });
    } catch (error) {
      console.error("No se pudo cerrar la sesión del portal de subbots:", error);
      response.status(500).json({ error: "No se pudo cerrar la sesión." });
    }
  });
  app.use("/subbot-admin", express.static(path.join(__dirname, "dist", "admin", "browser"), { maxAge: "1h", index: false }));

  app.get(["/group-admin", "/group-admin/"], async (request: express.Request, response: express.Response) => {
    const indexPath = path.join(__dirname, "dist", "admin", "browser", "index.html");
    try {
      const html = await fsPromises.readFile(indexPath, "utf8");
      response.set("Cache-Control", "no-store");
      response.type("html").send(
        html
          .replace('<base href="/admin/">', '<base href="/group-admin/">')
          .replace("<app-root></app-root>", "<app-group-admin></app-group-admin>"),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return response.status(503).send("La aplicación Angular no está compilada. Ejecuta npm run build:admin.");
      }
      response.status(500).send(String(error));
    }
  });

  app.get("/api/group-admin/csrf", (request: express.Request, response: express.Response) => {
    response.json({ csrfToken: setGroupAdminCsrfCookie(request, response) });
  });

  app.post("/api/group-admin/request-code", groupAdminCsrfProtection, async (request: express.Request, response: express.Response) => {
    try {
      const result = await groupAdminAuth.requestCode(request.body?.phone, request.ip);
      response.status(202).json(result);
    } catch (error) {
      const status = (error as { status?: number }).status || 503;
      if (status >= 500) console.error("No se pudo solicitar código del portal de grupos:", error);
      response.status(status).json({
        error: status >= 500 ? "No se pudo enviar el código por WhatsApp. Inténtalo más tarde." : String(error),
      });
    }
  });

  app.post("/api/group-admin/verify-code", groupAdminCsrfProtection, async (request: express.Request, response: express.Response) => {
    try {
      const result = await groupAdminAuth.verifyCode(request.body?.phone, request.body?.code);
      setGroupAdminSessionCookie(request, response, result.token);
      const csrfToken = setGroupAdminCsrfCookie(request, response);
      response.json({ phone: result.phone, groups: result.groups, csrfToken });
    } catch (error) {
      const status = (error as { status?: number }).status || 503;
      if (status >= 500) console.error("No se pudo verificar el código del portal de grupos:", error);
      response.status(status).json({
        error: status >= 500 ? "No se pudo verificar el acceso con WhatsApp. Inténtalo más tarde." : String(error),
      });
    }
  });

  app.get("/api/group-admin/bootstrap", async (request: express.Request, response: express.Response) => {
    try {
      const session = await groupAdminAuth.authenticate(getCookie(request, "cyopn_group_admin_session"));
      if (!session) {
        return response.json({
          authenticated: false,
          csrfToken: setGroupAdminCsrfCookie(request, response),
        });
      }
      const groups = await Promise.all(session.groups.map(async (group) => ({
        ...group,
        settings: await readGroupFeatureSettings(group.id),
      })));
      response.json({
        authenticated: true,
        phone: session.phone,
        groups,
        csrfToken: setGroupAdminCsrfCookie(request, response),
      });
    } catch (error) {
      console.error("No se pudo cargar el portal de administradores de grupos:", error);
      response.status(500).json({ error: String(error) });
    }
  });

  app.put("/api/group-admin/groups/:groupId/settings", groupAdminSession, groupAdminCsrfProtection, async (request: express.Request, response: express.Response) => {
    const session = response.locals.groupAdmin as { phone: string; groups: Array<{ id: string }> };
    const groupId = normalizeId(request.params.groupId);
    if (!session.groups.some((group) => group.id === groupId)) {
      return response.status(403).json({ error: "No eres administrador de ese grupo." });
    }
    const settings = validateGroupFeatureSettings(request.body?.settings);
    if (!settings) return response.status(400).json({ error: "La configuración de bienvenida o anti-spam no es válida." });
    try {
      const previousSettings = await readGroupFeatureSettings(groupId);
      for (const [key, value] of Object.entries(settings)) {
        if (!await setGroupSetting(groupId, key, value)) throw new Error(`No se pudo guardar ${key}.`);
      }
      clearGroupFeatureSettings(groupId);
      await recordAdminAction({
        actor: `group-admin:${session.phone}`,
        action: "group-features-updated",
        target: groupId,
      });
      const changes = describeGroupFeatureChanges(previousSettings, settings);
      if (!changes.length) return response.json({ success: true, settings, notification: "unchanged" });
      try {
        await sendGroupAdminSettingsNotification(
          `${groupId}@g.us`,
          `La configuración del grupo fue modificada desde el portal por el administrador +${session.phone}:\n` +
          changes.map((change) => `- ${change}`).join("\n"),
        );
        response.json({ success: true, settings, notification: "sent" });
      } catch (error) {
        console.error(`No se pudo notificar el cambio de configuración del grupo ${groupId}:`, error);
        response.json({ success: true, settings, notification: "failed" });
      }
    } catch (error) {
      response.status(500).json({ error: String(error) });
    }
  });

  app.post("/api/group-admin/logout", groupAdminCsrfProtection, (request: express.Request, response: express.Response) => {
    groupAdminAuth.revokeSession(getCookie(request, "cyopn_group_admin_session"));
    const secureCookie = request.secure ? "; Secure" : "";
    response.append(
      "Set-Cookie",
      `cyopn_group_admin_session=; Path=/api/group-admin; Max-Age=0; SameSite=Strict; HttpOnly${secureCookie}`,
    );
    response.json({ success: true });
  });

  app.use("/group-admin", express.static(path.join(__dirname, "dist", "admin", "browser"), { maxAge: "1h", index: false }));

  app.get("/access", adminAuth, async (request: express.Request, response: express.Response) => {
    try {
      response.json(await getAccessRegistry());
    } catch (error) {
      response.status(500).json({ error: String(error) });
    }
  });

  app.get("/api/admin/bootstrap", adminAuth, async (request: express.Request, response: express.Response) => {
    try {
      const parsed = parseMetricFilters(request.query);
      if ("error" in parsed) return response.status(400).json({ error: parsed.error });
      const csrfToken = setCsrfCookie(request, response);
      response.json(await loadAdminData(parsed.filters, csrfToken));
    } catch (error) {
      response.status(500).json({ error: String(error) });
    }
  });

  app.put("/api/admin/subbots/config", adminAuth, csrfProtection, async (request: express.Request, response: express.Response) => {
    const enabled = request.body?.enabled;
    const maxSessions = Number(request.body?.maxSessions);
    if (typeof enabled !== "boolean" || !Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 10) {
      return response.status(400).json({ error: "La configuración global de subbots es inválida." });
    }
    try {
      const config = await subbotManager.setConfig({ enabled, maxSessions });
      await recordAdminAction({
        actor: response.locals.adminUser,
        action: enabled ? "subbots-enabled" : "subbots-disabled",
        target: `máximo ${maxSessions}`,
      });
      response.json({ success: true, config });
    } catch (error) {
      response.status(500).json({ error: String(error) });
    }
  });

  app.post("/api/admin/subbots/:sessionId/:action", adminAuth, csrfProtection, async (request: express.Request, response: express.Response) => {
    const sessionId = String(request.params.sessionId);
    const action = String(request.params.action);
    try {
      const targetSession = (await subbotManager.getSessions())
        .find((session: Record<string, any>) => session.id === sessionId);
      if (!targetSession) {
        return response.status(404).json({ error: "No se encontró la sesión de subbot." });
      }
      let updated;
      let pairingCode = "";
      if (action === "authorize") {
        updated = await subbotManager.setSessionAuthorization(sessionId, true);
      } else if (action === "revoke") {
        updated = await subbotManager.setSessionAuthorization(sessionId, false);
      } else if (action === "enable") {
        const result = await subbotManager.requestPairing(
          targetSession.ownerPhone,
          targetSession.ownerJid,
        );
        updated = result.session;
        pairingCode = result.pairingCode;
      } else if (action === "restart" && ["pending", "logged-out"].includes(targetSession.status)) {
        const result = await subbotManager.requestPairing(targetSession.ownerPhone, targetSession.ownerJid);
        updated = result.session;
        pairingCode = result.pairingCode;
      }
      else if (action === "stop") updated = await subbotManager.setSessionEnabled(sessionId, false);
      else if (action === "restart") updated = await subbotManager.restartSession(sessionId);
      else if (action === "remove") {
        await subbotManager.removeSession(sessionId);
        updated = null;
      } else return response.status(400).json({ error: "Acción de subbot inválida." });
      await recordAdminAction({
        actor: response.locals.adminUser,
        action: action === "authorize"
          ? "subbot-authorized"
          : action === "revoke"
            ? "subbot-authorization-revoked"
            : `subbot-${action}`,
        target: sessionId,
      });
      response.json({ success: true, session: updated ? sanitizeSubbotSession(updated) : null, pairingCode });
    } catch (error) {
      response.status(500).json({ error: String(error) });
    }
  });

  app.post("/api/admin/subbots/:sessionId/commands/:commandName", adminAuth, csrfProtection, async (request: express.Request, response: express.Response) => {
    const sessionId = String(request.params.sessionId);
    const commandName = String(request.params.commandName);
    const enabled = request.body?.enabled;
    if (typeof enabled !== "boolean" || !subbotManager.isCommandSupported(commandName)
      || !Array.from(commandsMap.values()).some((command) => command.name === commandName)) {
      return response.status(400).json({ error: "Comando o estado inválido." });
    }
    try {
      if (!await subbotManager.getSessions().then((sessions: Array<Record<string, any>>) =>
        sessions.some((session) => session.id === sessionId))) {
        return response.status(404).json({ error: "No se encontró la sesión de subbot." });
      }
      await subbotManager.setCommandEnabled(sessionId, commandName, enabled);
      await recordAdminAction({
        actor: response.locals.adminUser,
        action: enabled ? "subbot-command-enabled" : "subbot-command-disabled",
        target: `${sessionId}: ${commandName}`,
      });
      response.json({ success: true });
    } catch (error) {
      response.status(500).json({ error: String(error) });
    }
  });

  app.get("/admin/backup", adminAuth, async (request: express.Request, response: express.Response) => {
    try {
      const backup = await createAccessBackup();
      response.set("Cache-Control", "no-store");
      response.set("Content-Disposition", `attachment; filename="cyopn-access-${new Date().toISOString().slice(0, 10)}.json"`);
      response.type("application/json").send(backup);
    } catch (error) {
      response.status(500).send(String(error));
    }
  });

  app.post("/admin/restore", adminAuth, csrfProtection, async (request: express.Request, response: express.Response) => {
    let restored: { groups: number; users: number };
    try {
      restored = await restoreAccessBackup(request.body?.backup);
    } catch (error) {
      return response.status(400).json({ error: String(error) });
    }
    try {
      await recordAdminAction({
        actor: response.locals.adminUser,
        action: "access-backup-restored",
        target: `${restored.groups} grupos, ${restored.users} usuarios`,
      });

      app.post("/api/admin/restore", adminAuth, csrfProtection, async (request: express.Request, response: express.Response) => {
        let restored: { groups: number; users: number };
        try {
          restored = await restoreAccessBackup(request.body?.backup);
        } catch (error) {
          return response.status(400).json({ error: String(error) });
        }
        try {
          await recordAdminAction({
            actor: response.locals.adminUser,
            action: "access-backup-restored",
            target: `${restored.groups} grupos, ${restored.users} usuarios`,
          });
          response.json({ success: true, restored });
        } catch (error) {
          response.status(500).json({
            error: `El respaldo fue restaurado, pero no se pudo registrar la acción administrativa: ${String(error)}`,
            restored,
          });
        }
      });
      response.json({ success: true, restored });
    } catch (error) {
      response.status(500).json({
        error: `El respaldo fue restaurado, pero no se pudo registrar la acción administrativa: ${String(error)}`,
        restored,
      });
    }
  });

  app.get("/admin/metrics.csv", adminAuth, async (request: express.Request, response: express.Response) => {
    try {
      const parsed = parseMetricFilters(request.query);
      if ("error" in parsed) return response.status(400).send(parsed.error);
      const metrics = await getMetrics(parsed.filters) as {
        messages: Record<string, { total?: number; groups?: number; direct?: number }>;
        commands: Record<string, Record<string, { total?: number }>>;
      };
      const rows: Array<Array<string | number>> = [["fecha", "tipo", "grupo", "comando", "total", "grupos", "directos"]];
      for (const [day, value] of Object.entries(metrics.messages)) {
        rows.push([day, "mensajes", parsed.filters.groupId || "todos", "", value.total || 0, value.groups || 0, value.direct || 0]);
      }
      for (const [day, dailyCommands] of Object.entries(metrics.commands)) {
        for (const [command, value] of Object.entries(dailyCommands)) {
          rows.push([day, "comando", parsed.filters.groupId || "todos", command, Number(value?.total) || 0, "", ""]);
        }
      }
      const csv = rows.map((row) => row.map((value) => {
        const cell = String(value ?? "");
        const safeCell = /^[=+\-@]/.test(cell) ? `'${cell}` : cell;
        return `"${safeCell.replace(/"/g, '""')}"`;
      }).join(",")).join("\r\n");
      response.set("Cache-Control", "no-store");
      response.set("Content-Disposition", `attachment; filename="cyopn-metricas-${parsed.filters.from}-${parsed.filters.to}.csv"`);
      response.type("text/csv; charset=utf-8").send(`\uFEFF${csv}`);
    } catch (error) {
      response.status(500).send(String(error));
    }
  });

  app.get("/admin", adminAuth, (request: express.Request, response: express.Response) => {
    const indexPath = path.join(__dirname, "dist", "admin", "browser", "index.html");
    if (!fs.existsSync(indexPath)) {
      return response.status(503).send("La aplicación Angular no está compilada. Ejecuta npm run build:admin.");
    }
    response.sendFile(indexPath);
  });

  app.post("/admin/access", adminAuth, csrfProtection, async (request: express.Request, response: express.Response) => {
    try {
      const result = await performAdminAccessAction(request.body || {}, response.locals.adminUser);
      response.locals.adminNotice = result.notice;
      response.redirect(result.notice ? `/admin?notice=${encodeURIComponent(result.notice)}` : "/admin");
    } catch (error) {
      const status = (error as { status?: number }).status || 500;
      response.status(status).send(String(error));
    }
  });

  app.post("/api/admin/access", adminAuth, csrfProtection, async (request: express.Request, response: express.Response) => {
    try {
      response.json(await performAdminAccessAction(request.body || {}, response.locals.adminUser));
    } catch (error) {
      const status = (error as { status?: number }).status || 500;
      response.status(status).json({ error: String(error) });
    }
  });

  app.post("/admin/commands", adminAuth, csrfProtection, async (request: express.Request, response: express.Response) => {
    try {
      await performCommandAction(request.body || {}, response.locals.adminUser);
      response.redirect("/admin");
    } catch (error) {
      const status = (error as { status?: number }).status || 500;
      response.status(status).send(String(error));
    }
  });

  app.post("/api/admin/commands", adminAuth, csrfProtection, async (request: express.Request, response: express.Response) => {
    try {
      await performCommandAction(request.body || {}, response.locals.adminUser);
      response.json({ success: true });
    } catch (error) {
      const status = (error as { status?: number }).status || 500;
      response.status(status).json({ error: String(error) });
    }
  });

  app.use("/admin", adminAuth, express.static(path.join(__dirname, "dist", "admin", "browser"), { maxAge: "1h" }));

  app.use('/temp', express.static(path.join(__dirname, 'temp')));

  app.get('/yt/formats/:filename', (req: express.Request, res: express.Response) => {
    const filename = req.params.filename;
    const filePath = path.join(__dirname, 'temp', filename);

    fs.access(filePath, fs.constants.F_OK, (err: NodeJS.ErrnoException | null) => {
      if (err) {
        return res.status(404).send('Formato de archivo no encontrado o el archivo ha expirado');
      }

      fs.readFile(filePath, 'utf8', (err: NodeJS.ErrnoException | null, data: string) => {
        if (err) {
          return res.status(500).send('Error al leer el formato de archivo');
        }

        let formatData;
        try {
          formatData = JSON.parse(data);
        } catch (e) {
          return res.status(500).send('Formato de archivo inválido');
        }

        let formats: any[] = [];
        if (formatData && formatData.formats) {
          formats = formatData.formats;
        } else if (Array.isArray(formatData)) {
          formats = formatData;
        } else {
          return res.status(500).send('Estructura de formato de archivo no reconocida');
        }

        const metadata = formatData && formatData._metadata ? formatData._metadata : {};
        const escapeHtml = (value: any) => String(value ?? '')
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;')
          .replace(/"/g, '&quot;')
          .replace(/'/g, '&#039;');
        const hasAudio = (format: any) => format.acodec && format.acodec !== 'none';
        const hasVideo = (format: any) => format.vcodec && format.vcodec !== 'none';
        const hasKnownSize = (format: any) => Number(format.filesize || format.filesize_approx) > 0;
        const videoFormats = formats
          .filter((format: any) => hasVideo(format))
          .filter((format: any) => hasKnownSize(format))
          .filter((format: any, index: number, availableFormats: any[]) => availableFormats.findIndex((candidate: any) => hasKnownSize(candidate) && `${candidate.height || 0}:${candidate.fps || 0}` === `${format.height || 0}:${format.fps || 0}`) === index)
          .sort((a: any, b: any) => (Number(b.height) || 0) - (Number(a.height) || 0) || (Number(b.fps) || 0) - (Number(a.fps) || 0) || (Number(b.tbr) || 0) - (Number(a.tbr) || 0));
        const audioFormats = formats
          .filter((format: any) => hasAudio(format) && !hasVideo(format))
          .filter((format: any) => hasKnownSize(format))
          .sort((a: any, b: any) => (Number(b.abr) || Number(b.tbr) || Number(b.bitrate) || 0) - (Number(a.abr) || Number(a.tbr) || Number(a.bitrate) || 0));
        const formatRow = (format: any, type: 'video' | 'audio') => {
          const quality = type === 'video'
            ? (format.height ? `${format.height}p${format.fps ? ` · ${format.fps} fps` : ''}` : (format.format_note || 'Video'))
            : `${Math.round(Number(format.abr || format.tbr || format.bitrate / 1000) || 0)} kbps`;
          const details = type === 'video'
            ? `${format.ext || 'N/A'} · ${format.vcodec && format.vcodec !== 'none' ? format.vcodec : 'video'}${hasAudio(format) ? ` + ${format.acodec}` : ''}`
            : `MP3 · fuente ${format.ext || 'audio'} · ${format.acodec || 'audio'}`;
          return `
          <article class="format-row">
            <div class="quality"><strong>${escapeHtml(quality)}</strong><span>${escapeHtml(details)}</span></div>
            <span class="format-size">${(format.filesize || format.filesize_approx) ? `${((format.filesize || format.filesize_approx) / (1024 * 1024)).toFixed(1)} MB` : 'Tamaño variable'}</span>
            <a class="download-btn" href="/yt/download/${encodeURIComponent(filename)}?format_id=${encodeURIComponent(format.format_id)}" aria-label="Descargar ${escapeHtml(quality)}">Descargar</a>
          </article>`;
        };
        const renderSection = (title: string, type: 'video' | 'audio', availableFormats: any[]) => `
        <section class="format-section">
          <div class="section-heading"><h2>${title}</h2><span>${availableFormats.length} opciones</span></div>
          ${availableFormats.length ? availableFormats.map((format: any) => formatRow(format, type)).join('') : '<p class="empty">No hay formatos disponibles.</p>'}
        </section>`;

        const html = `
<!DOCTYPE html>
<html>
<head>
    <title>${escapeHtml(metadata.title || 'Video de YouTube')}</title>
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <style>
    :root { color-scheme: light; --ink: #182235; --muted: #718096; --line: #e5e9f0; --accent: #246bfd; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; background: #f5f7fb; color: var(--ink); font-family: Arial, sans-serif; }
    .page { width: min(100% - 28px, 620px); margin: 34px auto; }
    .card { overflow: hidden; background: white; border: 1px solid #e7ebf2; border-radius: 12px; box-shadow: 0 12px 35px rgba(27, 43, 72, .09); }
    .hero { padding: 22px 22px 18px; text-align: center; }
    .thumbnail { display: block; width: min(100%, 360px); aspect-ratio: 16 / 9; object-fit: cover; margin: 0 auto 18px; border-radius: 7px; background: #dfe5ee; }
    .thumbnail-fallback { display: grid; place-items: center; color: #98a5b8; font-size: 36px; }
    h1 { margin: 0; font-size: clamp(20px, 4vw, 28px); line-height: 1.2; }
    .subtitle { margin: 8px 0 0; color: var(--muted); font-size: 13px; }
    .format-section { border-top: 1px solid var(--line); }
    .section-heading { display: flex; align-items: center; justify-content: space-between; padding: 15px 20px 10px; background: #f8f9fc; }
    h2 { margin: 0; font-size: 14px; text-transform: uppercase; letter-spacing: .08em; }
    .section-heading span { color: var(--muted); font-size: 12px; }
    .format-row { display: grid; grid-template-columns: 1fr auto auto; align-items: center; gap: 14px; min-height: 68px; padding: 11px 20px; border-top: 1px solid var(--line); }
    .quality { display: flex; flex-direction: column; gap: 5px; min-width: 0; }
    .quality strong { font-size: 15px; }
    .quality span, .format-size { color: var(--muted); font-size: 12px; }
    .format-size { white-space: nowrap; }
    .download-btn { display: inline-flex; align-items: center; justify-content: center; padding: 6px 12px; border: 1px solid var(--accent); border-radius: 5px; color: var(--accent); font-size: 13px; font-weight: 500; line-height: 1; text-decoration: none; white-space: nowrap; }
    .download-btn:hover { background: var(--accent); color: white; }
    .empty { margin: 0; padding: 18px 20px; color: var(--muted); font-size: 13px; }
    @media (max-width: 460px) { .page { width: min(100% - 16px, 620px); margin: 16px auto; } .hero { padding: 16px 14px; } .format-row { padding: 10px 14px; gap: 8px; } .format-size { display: none; } .download-btn { padding: 6px 10px; font-size: 12px; } }
</style>
</head>
<body>
    <main class="page"><div class="card">
      <header class="hero">
        ${metadata.thumbnail ? `<img class="thumbnail" src="${escapeHtml(metadata.thumbnail)}" alt="Miniatura del video">` : '<div class="thumbnail thumbnail-fallback" role="img" aria-label="Sin miniatura">▶</div>'}
        <h1>${escapeHtml(metadata.title || 'Video de YouTube')}</h1>
        <p class="subtitle">Selecciona la calidad que quieres descargar</p>
      </header>
      ${renderSection('Video', 'video', videoFormats)}
      ${renderSection('Audio', 'audio', audioFormats)}
    </div></main>
</body>
</html>
            `;

        res.send(html);
      });
    });
  });

  app.get('/yt/download/:filename', async (req: express.Request, res: express.Response) => {
    try {
      const filename = req.params.filename;
      const formatId = req.query.format_id as string;

      if (!formatId) {
        return res.status(400).send('Id de formato no proporcionado');
      }

      const filePath = path.join(__dirname, 'temp', filename);

      try {
        await fsPromises.access(filePath);
      } catch (err) {
        return res.status(404).send('Formato de archivo no encontrado o el archivo ha expirado');
      }

      let data: string;
      try {
        data = await fsPromises.readFile(filePath, 'utf8');
      } catch (err) {
        return res.status(500).send('Error al leer el formato de archivo');
      }

      let formatData: any;
      try {
        formatData = JSON.parse(data);
      } catch (e) {
        return res.status(500).send('Formato de archivo inválido');
      }

      let youtubeUrl = '';
      let formats: any[] = [];

      if (formatData && formatData._metadata && formatData._metadata.url) {
        youtubeUrl = formatData._metadata.url;
        formats = formatData.formats || [];
      }
      else if (Array.isArray(formatData)) {
        return res.send(`
          <p>Error: Este enlace ha expirado o es demasiado antiguo para recuperar la URL original.</p>
          <p>Por favor, use el comando !ytmp4 para descargas directas, o genere un nuevo enlace con !yt.</p>
      `);
      } else {
        return res.send(`
          <p>Error: Formato de archivo no reconocido.</p>
          <p>Por favor, use el comando !ytmp4 para descargas directas, o genere un nuevo enlace con !yt.</p>
      `);
      }

      if (!youtubeUrl) {
        return res.send(`
          <p>Error: URL de YouTube no encontrada en los metadatos.</p>
          <p>Por favor, use el comando !ytmp4 para descargas directas, o genere un nuevo enlace con !yt.</p>
      `);
      }

      const { YtDlp } = require('ytdlp-nodejs');
      const ytdlp = new YtDlp();

      const selectedFormat = formats.find((f: any) => f.format_id === formatId);
      if (!selectedFormat) {
        return res.status(400).send(`Id ${formatId} no encontrado en el archivo.`);
      }
      const isAudioOnly = selectedFormat.acodec && selectedFormat.acodec !== 'none'
        && (!selectedFormat.vcodec || selectedFormat.vcodec === 'none');

      const tempname = `yt_download_${Date.now()}`;
      const tempDir = path.join(__dirname, 'temp');

      await fsPromises.mkdir(tempDir, { recursive: true });

      let result: any;
      try {
        result = await withYoutubeCookieFallback(async (cookieOptions: Record<string, string>) => {
          if (isAudioOnly) {
            return ytdlp.downloadAudio(youtubeUrl, 'mp3', {
              output: path.join(tempDir, `${tempname}.%(ext)s`),
              audioQuality: '0',
              ...cookieOptions,
            });
          }

          const downloadAttempts = [
            () => ytdlp.downloadVideo(youtubeUrl, formatId, { output: path.join(tempDir, `${tempname}.%(ext)s`), ...cookieOptions }),
            () => ytdlp.downloadVideo(youtubeUrl, `best[format_id=${formatId}]`, { output: path.join(tempDir, `${tempname}.%(ext)s`), ...cookieOptions }),
            () => ytdlp.downloadVideo(youtubeUrl, "best", { output: path.join(tempDir, `${tempname}.%(ext)s`), ...cookieOptions }),
          ];

          let lastError: any;
          for (const attempt of downloadAttempts) {
            try {
              return await attempt();
            } catch (err: any) {
              lastError = err;
            }
          }
          throw lastError;
        });
      } catch (error: any) {
        console.error('YouTube download failed:', error);
        return res.status(500).send(`Error de descarga`);
      }

      let originalPath = result.filePaths[0];
      let outputPath = originalPath.replace(/\.[^/.]+$/, isAudioOnly ? ".mp3" : ".mp4");

      const { execSync } = require("child_process");
      if (originalPath !== outputPath) {
        try {
          const conversionOptions = isAudioOnly
            ? '-vn -c:a libmp3lame -q:a 0'
            : '-c:v copy -c:a aac -strict experimental';
          execSync(`ffmpeg -y -i "${originalPath}" ${conversionOptions} "${outputPath}"`);
        } catch (error: any) {
          outputPath = originalPath;
        }
      }

      const fileName = path.basename(outputPath);
      res.setHeader('Content-disposition', `attachment; filename=${fileName}`);

      if (isAudioOnly && outputPath.endsWith('.mp3')) {
        res.setHeader('Content-type', 'audio/mpeg');
      } else if (outputPath.endsWith('.mp4')) {
        res.setHeader('Content-type', 'video/mp4');
      } else if (outputPath.endsWith('.webm')) {
        res.setHeader('Content-type', 'video/webm');
      } else if (outputPath.endsWith('.mkv')) {
        res.setHeader('Content-type', 'video/x-matroska');
      } else {
        res.setHeader('Content-type', 'application/octet-stream');
      }

      const fileStream = fs.createReadStream(outputPath);
      fileStream.pipe(res);

      fileStream.on('close', () => {
        try {
          fs.unlinkSync(originalPath);
          if (outputPath !== originalPath) {
            fs.unlinkSync(outputPath);
          }
        } catch (e) {
        }
      });

      fileStream.on('error', (err: any) => {
        try {
          fs.unlinkSync(originalPath);
          if (outputPath !== originalPath) {
            fs.unlinkSync(outputPath);
          }
        } catch (e) {
        }
        if (!res.headersSent) {
          res.status(500).send('Error transfiriendo el archivo');
        }
      });
    } catch (error: any) {
      if (!res.headersSent) {
        res.status(500).send(`Error interno del servidor`);
      }
    }
  });

  app.use(express.static(path.join(__dirname, "dist", "admin", "browser"), { maxAge: "1h", index: false }));

  return app;
}

export { createApp };