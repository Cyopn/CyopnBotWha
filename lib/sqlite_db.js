const fsPromises = require("fs/promises");
const path = require("path");
const sqlite3 = require("sqlite3");
const { tempPath } = require("./temp");

const connections = new Map();
const stores = new Map();

const run = (database, statement, params = []) =>
    new Promise((resolve, reject) => {
        database.run(statement, params, function (error) {
            if (error) reject(error);
            else resolve({ changes: this.changes, lastID: this.lastID });
        });
    });

const get = (database, statement, params = []) =>
    new Promise((resolve, reject) => {
        database.get(statement, params, (error, row) => {
            if (error) reject(error);
            else resolve(row);
        });
    });

const all = (database, statement, params = []) =>
    new Promise((resolve, reject) => {
        database.all(statement, params, (error, rows) => {
            if (error) reject(error);
            else resolve(rows);
        });
    });

const execute = (database, statement) =>
    new Promise((resolve, reject) => {
        database.exec(statement, (error) => {
            if (error) reject(error);
            else resolve();
        });
    });

const withTransaction = async (connection, operation) => {
    const previous = connection.queue;
    let release;
    connection.queue = new Promise((resolve) => {
        release = resolve;
    });
    await previous;
    try {
        await execute(connection.database, "BEGIN IMMEDIATE");
        try {
            const result = await operation(connection.database);
            await execute(connection.database, "COMMIT");
            return result;
        } catch (error) {
            await execute(connection.database, "ROLLBACK").catch(() => {});
            throw error;
        }
    } finally {
        release();
    }
};

const openConnection = (databasePath) => {
    if (connections.has(databasePath)) return connections.get(databasePath);

    const connectionPromise = (async () => {
        await fsPromises.mkdir(path.dirname(databasePath), { recursive: true });
        const database = await new Promise((resolve, reject) => {
            const connection = new sqlite3.Database(databasePath, (error) => {
                if (error) reject(error);
                else resolve(connection);
            });
        });
        database.configure("busyTimeout", 5000);
        await execute(database, "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
        await execute(database, `
            CREATE TABLE IF NOT EXISTS collection_migrations (
                collection TEXT PRIMARY KEY,
                imported_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS access_config (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                authorization_mode TEXT NOT NULL DEFAULT 'blacklist'
            );
            CREATE TABLE IF NOT EXISTS access_lists (
                list_name TEXT NOT NULL,
                identifier TEXT NOT NULL,
                PRIMARY KEY (list_name, identifier)
            );
            CREATE TABLE IF NOT EXISTS access_commands (
                command_name TEXT PRIMARY KEY,
                enabled INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS access_groups (
                id TEXT PRIMARY KEY,
                jid TEXT,
                name TEXT,
                description TEXT,
                enabled INTEGER,
                announce INTEGER,
                restrict_mode INTEGER,
                member_add_mode INTEGER,
                join_approval_mode INTEGER,
                owner TEXT,
                creation REAL,
                size INTEGER,
                linked_parent TEXT,
                is_community INTEGER,
                last_seen TEXT
            );
            CREATE TABLE IF NOT EXISTS access_group_blocked_users (
                group_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                PRIMARY KEY (group_id, user_id),
                FOREIGN KEY (group_id) REFERENCES access_groups(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS access_users (
                id TEXT PRIMARY KEY,
                jid TEXT,
                lid TEXT,
                name TEXT,
                authorization_status TEXT,
                authorization_requested_at TEXT,
                authorization_updated_at TEXT,
                pending_notified_at TEXT,
                pending_notification_attempted_at TEXT,
                pending_user_notified_at TEXT,
                pending_user_notification_attempted_at TEXT,
                approved_notified_at TEXT,
                approved_notification_attempted_at TEXT,
                last_seen TEXT
            );
            CREATE TABLE IF NOT EXISTS access_user_groups (
                user_id TEXT NOT NULL,
                group_id TEXT NOT NULL,
                PRIMARY KEY (user_id, group_id),
                FOREIGN KEY (user_id) REFERENCES access_users(id) ON DELETE CASCADE,
                FOREIGN KEY (group_id) REFERENCES access_groups(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS group_settings (
                group_id TEXT NOT NULL,
                setting_name TEXT NOT NULL,
                value_type TEXT NOT NULL,
                text_value TEXT,
                number_value REAL,
                boolean_value INTEGER,
                PRIMARY KEY (group_id, setting_name)
            );
            CREATE TABLE IF NOT EXISTS level_progress (
                group_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                xp REAL NOT NULL DEFAULT 0,
                level REAL NOT NULL DEFAULT 1,
                PRIMARY KEY (group_id, user_id)
            );
            CREATE TABLE IF NOT EXISTS afk_status (
                group_id TEXT NOT NULL,
                user_id TEXT NOT NULL,
                status TEXT,
                reason TEXT,
                PRIMARY KEY (group_id, user_id)
            );
            CREATE TABLE IF NOT EXISTS message_metrics (
                day TEXT PRIMARY KEY,
                total INTEGER NOT NULL DEFAULT 0,
                groups INTEGER NOT NULL DEFAULT 0,
                direct INTEGER NOT NULL DEFAULT 0
            );
            CREATE TABLE IF NOT EXISTS message_group_metrics (
                day TEXT NOT NULL,
                group_id TEXT NOT NULL,
                total INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (day, group_id)
            );
            CREATE TABLE IF NOT EXISTS command_metrics (
                day TEXT NOT NULL,
                command_name TEXT NOT NULL,
                total INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (day, command_name)
            );
            CREATE TABLE IF NOT EXISTS command_group_metrics (
                day TEXT NOT NULL,
                group_id TEXT NOT NULL,
                command_name TEXT NOT NULL,
                total INTEGER NOT NULL DEFAULT 0,
                PRIMARY KEY (day, group_id, command_name)
            );
            CREATE TABLE IF NOT EXISTS error_events (
                id TEXT PRIMARY KEY,
                category TEXT NOT NULL,
                occurred_at TEXT NOT NULL,
                error_text TEXT,
                sender_jid TEXT,
                chat_jid TEXT,
                push_name TEXT,
                message_type TEXT,
                message_text TEXT
            );
            CREATE TABLE IF NOT EXISTS error_event_values (
                error_id TEXT NOT NULL,
                section TEXT NOT NULL,
                field_path TEXT NOT NULL,
                value_type TEXT NOT NULL,
                text_value TEXT,
                number_value REAL,
                boolean_value INTEGER,
                PRIMARY KEY (error_id, section, field_path)
            );
            CREATE TABLE IF NOT EXISTS suggestions (
                group_id TEXT NOT NULL,
                suggestion_key TEXT NOT NULL,
                suggestion TEXT,
                quoted_message TEXT,
                PRIMARY KEY (group_id, suggestion_key)
            );
            CREATE TABLE IF NOT EXISTS admin_audit (
                id TEXT PRIMARY KEY,
                timestamp TEXT NOT NULL,
                actor TEXT NOT NULL,
                action TEXT NOT NULL,
                target TEXT NOT NULL DEFAULT '',
                details TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE IF NOT EXISTS subbot_config (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                enabled INTEGER NOT NULL DEFAULT 1,
                max_sessions INTEGER NOT NULL DEFAULT 2 CHECK (max_sessions BETWEEN 1 AND 10)
            );
            CREATE TABLE IF NOT EXISTS subbot_sessions (
                id TEXT PRIMARY KEY,
                owner_phone TEXT NOT NULL UNIQUE,
                owner_jid TEXT NOT NULL,
                auth_dir TEXT NOT NULL UNIQUE,
                enabled INTEGER NOT NULL DEFAULT 1,
                authorized INTEGER NOT NULL DEFAULT 0 CHECK (authorized IN (0, 1)),
                status TEXT NOT NULL DEFAULT 'pending',
                prefix TEXT NOT NULL DEFAULT '!',
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL,
                connected_at TEXT,
                last_error TEXT
            );
            CREATE TABLE IF NOT EXISTS subbot_commands (
                subbot_id TEXT NOT NULL,
                command_name TEXT NOT NULL,
                enabled INTEGER NOT NULL,
                PRIMARY KEY (subbot_id, command_name),
                FOREIGN KEY (subbot_id) REFERENCES subbot_sessions(id) ON DELETE CASCADE
            );
            CREATE TABLE IF NOT EXISTS subbot_admin_sessions (
                token_hash TEXT PRIMARY KEY,
                phone TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS misc_values (
                collection TEXT NOT NULL,
                record_key TEXT NOT NULL,
                field_path TEXT NOT NULL,
                value_type TEXT NOT NULL,
                text_value TEXT,
                number_value REAL,
                boolean_value INTEGER,
                PRIMARY KEY (collection, record_key, field_path)
            );
            CREATE INDEX IF NOT EXISTS idx_error_events_occurred_at ON error_events(occurred_at);
            CREATE INDEX IF NOT EXISTS idx_suggestions_group ON suggestions(group_id);
            CREATE INDEX IF NOT EXISTS idx_admin_audit_timestamp ON admin_audit(timestamp);
            CREATE INDEX IF NOT EXISTS idx_subbot_sessions_owner ON subbot_sessions(owner_phone);
        `);
        const subbotSessionColumns = await all(database, "PRAGMA table_info(subbot_sessions)");
        if (!subbotSessionColumns.some((column) => column.name === "authorized")) {
            await execute(database, "ALTER TABLE subbot_sessions ADD COLUMN authorized INTEGER NOT NULL DEFAULT 0 CHECK (authorized IN (0, 1))");
        }
        return { database, queue: Promise.resolve() };
    })();

    connections.set(databasePath, connectionPromise);
    connectionPromise.catch(() => connections.delete(databasePath));
    return connectionPromise;
};

const parseLegacyFile = (filePath, contents) => {
    const trimmed = contents.trim();
    if (!trimmed) return {};
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    } catch (error) {
        throw new Error(`No se pudo importar ${filePath}: ${error.message}`);
    }
    if (parsed?.data && typeof parsed.data === "object" && !Array.isArray(parsed.data)) {
        return parsed.data;
    }
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
};

const readLegacyData = async (dbDir, collection) => {
    const data = {};
    await fsPromises.mkdir(dbDir, { recursive: true });
    const tempId = require("crypto").createHash("sha256").update(dbDir).digest("hex");
    const legacyTempDirs = [dbDir, tempPath("json-db", tempId)];
    for (const directory of legacyTempDirs) {
        let files = [];
        try {
            files = await fsPromises.readdir(directory);
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
        for (const file of files) {
            if (!file.endsWith(".tmp")) continue;
            const temporaryPath = path.join(directory, file);
            const targetPath = path.join(dbDir, file.slice(0, -4));
            const temporaryStat = await fsPromises.stat(temporaryPath).catch((error) => {
                if (error.code === "ENOENT") return null;
                throw error;
            });
            if (!temporaryStat) continue;
            const targetStat = await fsPromises.stat(targetPath).catch((error) => {
                if (error.code === "ENOENT") return null;
                throw error;
            });
            if (!targetStat || temporaryStat.mtimeMs > targetStat.mtimeMs) {
                parseLegacyFile(temporaryPath, await fsPromises.readFile(temporaryPath, "utf8"));
                await fsPromises.rm(targetPath, { force: true });
                await fsPromises.rename(temporaryPath, targetPath);
            } else {
                await fsPromises.rm(temporaryPath, { force: true });
            }
        }
    }

    let files = [];
    try {
        files = await fsPromises.readdir(dbDir);
    } catch (error) {
        if (error.code !== "ENOENT") throw error;
    }
    const blockFiles = files.filter((file) => /^block_\d{4}\.json$/.test(file)).sort();
    for (const file of blockFiles) {
        Object.assign(data, parseLegacyFile(path.join(dbDir, file), await fsPromises.readFile(path.join(dbDir, file), "utf8")));
    }
    if (blockFiles.length === 0) {
        const legacyPath = path.join(dbDir, `${collection}.json`);
        try {
            Object.assign(data, parseLegacyFile(legacyPath, await fsPromises.readFile(legacyPath, "utf8")));
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
    }
    return data;
};

const readOldSqliteData = async (database, collection) => {
    const exists = await get(database, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'json_migrations'");
    if (!exists) return null;
    const migration = await get(database, "SELECT collection FROM json_migrations WHERE collection = ?", [collection]);
    if (!migration) return null;
    const data = {};
    const rootTable = await get(database, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'json_roots'");
    const childTable = await get(database, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'json_children'");
    if (!rootTable || !childTable) throw new Error("La base SQLite heredada está incompleta; no se modificó.");
    const roots = await all(database, "SELECT root_key, value_json FROM json_roots WHERE collection = ?", [collection]);
    const children = await all(database, "SELECT root_key, child_key, value_json FROM json_children WHERE collection = ?", [collection]);
    try {
        for (const row of roots) data[row.root_key] = JSON.parse(row.value_json);
        for (const row of children) {
            if (!data[row.root_key] || typeof data[row.root_key] !== "object" || Array.isArray(data[row.root_key])) {
                data[row.root_key] = {};
            }
            data[row.root_key][row.child_key] = JSON.parse(row.value_json);
        }
    } catch (error) {
        throw new Error(`No se pudo leer la colección SQLite heredada "${collection}": ${error.message}`);
    }
    return data;
};

const asBool = (value) => value === undefined || value === null ? null : value ? 1 : 0;
const boolFromDb = (value) => value === null || value === undefined ? undefined : Boolean(value);
const omitNulls = (record) =>
    Object.fromEntries(Object.entries(record).filter(([, value]) => value !== null && value !== undefined));

const upsertAccessGroup = async (database, id, group) => {
    const fields = ["jid", "name", "description", "enabled", "announce", "restrict", "memberAddMode", "joinApprovalMode", "owner", "creation", "size", "linkedParent", "isCommunity", "lastSeen"];
    await run(database, `INSERT INTO access_groups
        (id, jid, name, description, enabled, announce, restrict_mode, member_add_mode, join_approval_mode, owner, creation, size, linked_parent, is_community, last_seen)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET jid=excluded.jid, name=excluded.name, description=excluded.description,
        enabled=excluded.enabled, announce=excluded.announce, restrict_mode=excluded.restrict_mode,
        member_add_mode=excluded.member_add_mode, join_approval_mode=excluded.join_approval_mode,
        owner=excluded.owner, creation=excluded.creation, size=excluded.size, linked_parent=excluded.linked_parent,
        is_community=excluded.is_community, last_seen=excluded.last_seen`, [
        id,
        ...fields.map((field) => ["enabled", "announce", "restrict", "memberAddMode", "joinApprovalMode", "isCommunity"].includes(field) ? asBool(group[field]) : group[field] ?? null),
    ]);
    await run(database, "DELETE FROM access_group_blocked_users WHERE group_id = ?", [id]);
    for (const userId of Array.isArray(group.blockedUsers) ? group.blockedUsers : []) {
        await run(database, "INSERT OR IGNORE INTO access_group_blocked_users (group_id, user_id) VALUES (?, ?)", [id, String(userId)]);
    }
};

const upsertAccessUser = async (database, id, user) => {
    const fields = ["jid", "lid", "name", "authorizationStatus", "authorizationRequestedAt", "authorizationUpdatedAt", "pendingNotifiedAt", "pendingNotificationAttemptedAt", "pendingUserNotifiedAt", "pendingUserNotificationAttemptedAt", "approvedNotifiedAt", "approvedNotificationAttemptedAt", "lastSeen"];
    await run(database, `INSERT INTO access_users
        (id, jid, lid, name, authorization_status, authorization_requested_at, authorization_updated_at,
         pending_notified_at, pending_notification_attempted_at, pending_user_notified_at,
         pending_user_notification_attempted_at, approved_notified_at, approved_notification_attempted_at, last_seen)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET jid=excluded.jid, lid=excluded.lid, name=excluded.name,
        authorization_status=excluded.authorization_status, authorization_requested_at=excluded.authorization_requested_at,
        authorization_updated_at=excluded.authorization_updated_at, pending_notified_at=excluded.pending_notified_at,
        pending_notification_attempted_at=excluded.pending_notification_attempted_at,
        pending_user_notified_at=excluded.pending_user_notified_at,
        pending_user_notification_attempted_at=excluded.pending_user_notification_attempted_at,
        approved_notified_at=excluded.approved_notified_at,
        approved_notification_attempted_at=excluded.approved_notification_attempted_at, last_seen=excluded.last_seen`, [
        id,
        ...fields.map((field) => user[field] ?? null),
    ]);
    await run(database, "DELETE FROM access_user_groups WHERE user_id = ?", [id]);
    for (const groupId of Array.isArray(user.groupIds) ? user.groupIds : []) {
        await run(database, "INSERT OR IGNORE INTO access_user_groups (user_id, group_id) VALUES (?, ?)", [id, String(groupId)]);
    }
};

const setAccessConfig = async (database, config) => {
    await run(database, "INSERT INTO access_config (id, authorization_mode) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET authorization_mode=excluded.authorization_mode", [
        config.authorizationMode || "blacklist",
    ]);
    await run(database, "DELETE FROM access_lists");
    for (const listName of ["blacklistGroups", "blacklistUsers"]) {
        for (const identifier of Array.isArray(config[listName]) ? config[listName] : []) {
            await run(database, "INSERT OR IGNORE INTO access_lists (list_name, identifier) VALUES (?, ?)", [
                listName,
                String(identifier),
            ]);
        }
    }
    await run(database, "DELETE FROM access_commands");
    for (const [commandName, enabled] of Object.entries(config.commands || {})) {
        await run(database, "INSERT INTO access_commands (command_name, enabled) VALUES (?, ?)", [commandName, asBool(enabled) ?? 1]);
    }
};

const writeTypedValue = async (database, table, keys, values, value) => {
    const isArray = Array.isArray(value);
    const type = value === null ? "null" : isArray ? "array" : typeof value;
    if (isArray || (value !== null && typeof value === "object")) {
        throw new TypeError("Solo se pueden guardar valores escalares en esta columna relacional.");
    }
    const valueColumns = type === "string"
        ? [String(value), null, null]
        : type === "number"
            ? [null, Number(value), null]
            : type === "boolean"
                ? [null, null, value ? 1 : 0]
                : [null, null, null];
    const names = [...keys, "value_type", "text_value", "number_value", "boolean_value"];
    const placeholders = names.map(() => "?").join(", ");
    const conflict = keys.join(", ");
    const updates = ["value_type", "text_value", "number_value", "boolean_value"]
        .map((column) => `${column}=excluded.${column}`).join(", ");
    await run(database, `INSERT INTO ${table} (${names.join(", ")}) VALUES (${placeholders})
        ON CONFLICT(${conflict}) DO UPDATE SET ${updates}`, [...values, type, ...valueColumns]);
};

const flattenValues = (value, prefix = "", output = []) => {
    if (value !== null && typeof value === "object") {
        const entries = Array.isArray(value) ? value.map((item, index) => [String(index), item]) : Object.entries(value);
        for (const [key, child] of entries) flattenValues(child, prefix ? `${prefix}.${key}` : key, output);
    } else {
        output.push([prefix, value]);
    }
    return output;
};

const restoreValues = (rows) => {
    const result = {};
    for (const row of rows) {
        const parts = row.field_path.split(".");
        let node = result;
        for (let index = 0; index < parts.length - 1; index += 1) {
            const part = parts[index];
            if (!node[part] || typeof node[part] !== "object") node[part] = {};
            node = node[part];
        }
        const last = parts[parts.length - 1];
        node[last] = row.value_type === "null" ? null
            : row.value_type === "number" ? row.number_value
                : row.value_type === "boolean" ? Boolean(row.boolean_value)
                    : row.text_value;
    }
    const normalizeArrays = (node) => {
        if (!node || typeof node !== "object") return node;
        for (const [key, child] of Object.entries(node)) node[key] = normalizeArrays(child);
        const keys = Object.keys(node);
        return keys.length && keys.every((key, index) => key === String(index)) ? keys.map((key) => node[key]) : node;
    };
    return normalizeArrays(result);
};

const importErrorRecord = async (database, category, id, record) => {
    await run(database, "DELETE FROM error_event_values WHERE error_id = ?", [id]);
    const message = record?.message && typeof record.message === "object" ? record.message : {};
    const messageBody = message.message && typeof message.message === "object" ? message.message : {};
    const messageType = Object.keys(messageBody)[0] || "";
    const text = messageBody.conversation
        || messageBody.extendedTextMessage?.text
        || messageBody.imageMessage?.caption
        || messageBody.videoMessage?.caption
        || "";
    await run(database, `INSERT OR REPLACE INTO error_events
        (id, category, occurred_at, error_text, sender_jid, chat_jid, push_name, message_type, message_text)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
        id, category, new Date().toISOString(), record?.error ?? null,
        message.key?.participant || "", message.key?.remoteJid || "", message.pushName || "", messageType, text,
    ]);
    for (const section of Object.keys(record || {})) {
        if (section === "error") continue;
        const value = record[section];
        for (const [fieldPath, fieldValue] of flattenValues(value)) {
            const type = fieldValue === null ? "null" : typeof fieldValue;
            await run(database, `INSERT OR REPLACE INTO error_event_values
                (error_id, section, field_path, value_type, text_value, number_value, boolean_value)
                VALUES (?, ?, ?, ?, ?, ?, ?)`, [
                id, section, fieldPath, type,
                typeof fieldValue === "string" ? fieldValue : null,
                typeof fieldValue === "number" ? fieldValue : null,
                typeof fieldValue === "boolean" ? (fieldValue ? 1 : 0) : null,
            ]);
        }
    }
};

const importCollection = async (database, collection, data) => {
    if (collection === "access") {
        if (data.config) await setAccessConfig(database, data.config);
        for (const [id, group] of Object.entries(data.groups || {})) await upsertAccessGroup(database, id, group || {});
        for (const [id, user] of Object.entries(data.users || {})) await upsertAccessUser(database, id, user || {});
        return;
    }
    if (collection === "groups") {
        for (const [groupId, settings] of Object.entries(data)) {
            for (const [settingName, value] of Object.entries(settings || {})) {
                await writeTypedValue(database, "group_settings", ["group_id", "setting_name"], [groupId, settingName], value);
            }
        }
        return;
    }
    if (collection === "level") {
        for (const [groupId, users] of Object.entries(data)) {
            for (const [userId, record] of Object.entries(users || {})) {
                await run(database, `INSERT OR REPLACE INTO level_progress (group_id, user_id, xp, level) VALUES (?, ?, ?, ?)`, [
                    groupId, userId, Number(record?.xp) || 0, Number(record?.level) || 1,
                ]);
            }
        }
        return;
    }
    if (collection === "afk") {
        for (const [groupId, users] of Object.entries(data)) {
            for (const [userId, record] of Object.entries(users || {})) {
                await run(database, "INSERT OR REPLACE INTO afk_status (group_id, user_id, status, reason) VALUES (?, ?, ?, ?)", [
                    groupId, userId, record?.status ?? null, record?.reason ?? null,
                ]);
            }
        }
        return;
    }
    if (collection === "metrics") {
        for (const [day, values] of Object.entries(data.messages || {})) {
            await run(database, "INSERT OR REPLACE INTO message_metrics (day, total, groups, direct) VALUES (?, ?, ?, ?)", [
                day, Number(values.total) || 0, Number(values.groups) || 0, Number(values.direct) || 0,
            ]);
        }
        for (const [day, groups] of Object.entries(data.messageGroups || {})) {
            for (const [groupId, value] of Object.entries(groups || {})) {
                await run(database, "INSERT OR REPLACE INTO message_group_metrics (day, group_id, total) VALUES (?, ?, ?)", [day, groupId, Number(value?.total) || 0]);
            }
        }
        for (const [day, commands] of Object.entries(data.commands || {})) {
            for (const [commandName, value] of Object.entries(commands || {})) {
                await run(database, "INSERT OR REPLACE INTO command_metrics (day, command_name, total) VALUES (?, ?, ?)", [day, commandName, Number(value?.total) || 0]);
            }
        }
        for (const [day, groups] of Object.entries(data.commandGroups || {})) {
            for (const [groupId, commands] of Object.entries(groups || {})) {
                for (const [commandName, value] of Object.entries(commands || {})) {
                    await run(database, "INSERT OR REPLACE INTO command_group_metrics (day, group_id, command_name, total) VALUES (?, ?, ?, ?)", [day, groupId, commandName, Number(value?.total) || 0]);
                }
            }
        }
        return;
    }
    if (collection === "error") {
        for (const [category, records] of Object.entries(data)) {
            for (const [id, record] of Object.entries(records || {})) {
                await importErrorRecord(database, category, `${category}.${id}`, record || {});
            }
        }
        return;
    }
    if (collection === "suggest") {
        for (const [groupId, suggestions] of Object.entries(data)) {
            for (const [key, value] of Object.entries(suggestions || {})) {
                await run(database, "INSERT OR REPLACE INTO suggestions (group_id, suggestion_key, suggestion, quoted_message) VALUES (?, ?, ?, ?)", [
                    groupId, key, value?.suggest ?? null, value?.suggestQuoted ?? null,
                ]);
            }
        }
        return;
    }
    if (collection === "admin_audit") {
        for (const [id, record] of Object.entries(data)) {
            await run(database, `INSERT OR REPLACE INTO admin_audit (id, timestamp, actor, action, target, details)
                VALUES (?, ?, ?, ?, ?, ?)`, [
                id, record?.timestamp || new Date().toISOString(), String(record?.actor || "desconocido"),
                String(record?.action || "acción"), String(record?.target || ""), String(record?.details || ""),
            ]);
        }
        return;
    }
    for (const [recordKey, record] of Object.entries(data)) {
        for (const [fieldPath, value] of flattenValues(record)) {
            await writeTypedValue(database, "misc_values", ["collection", "record_key", "field_path"], [collection, recordKey, fieldPath], value);
        }
    }
};

const loadCollection = async (connection, collection, dbDir) => {
    const alreadyMigrated = await get(connection.database, "SELECT collection FROM collection_migrations WHERE collection = ?", [collection]);
    if (alreadyMigrated) return;
    const legacyData = await readOldSqliteData(connection.database, collection) ?? await readLegacyData(dbDir, collection);
    await withTransaction(connection, async (database) => {
        const migrated = await get(database, "SELECT collection FROM collection_migrations WHERE collection = ?", [collection]);
        if (migrated) return;
        await importCollection(database, collection, legacyData);
        await run(database, "INSERT INTO collection_migrations (collection, imported_at) VALUES (?, ?)", [
            collection, new Date().toISOString(),
        ]);
    });
};

const getStore = (databasePath, dbDir, collection) => {
    const storeId = `${databasePath}\0${collection}`;
    if (stores.has(storeId)) return stores.get(storeId);
    const store = { databasePath, dbDir, collection, ready: null };
    store.ready = openConnection(databasePath).then((connection) => loadCollection(connection, collection, dbDir));
    stores.set(storeId, store);
    store.ready.catch(() => stores.delete(storeId));
    return store;
};

const accessLists = async (database, name) =>
    (await all(database, "SELECT identifier FROM access_lists WHERE list_name = ? ORDER BY identifier", [name])).map((row) => row.identifier);

const getAccessRecord = async (database, kind, id) => {
    if (kind === "groups") {
        const row = await get(database, "SELECT * FROM access_groups WHERE id = ?", [id]);
        if (!row) return undefined;
        const group = omitNulls({
            id: row.id, jid: row.jid, name: row.name, description: row.description,
            enabled: boolFromDb(row.enabled), announce: boolFromDb(row.announce),
            restrict: boolFromDb(row.restrict_mode), memberAddMode: boolFromDb(row.member_add_mode),
            joinApprovalMode: boolFromDb(row.join_approval_mode), owner: row.owner, creation: row.creation,
            size: row.size, linkedParent: row.linked_parent, isCommunity: boolFromDb(row.is_community), lastSeen: row.last_seen,
        });
        group.blockedUsers = (await all(database, "SELECT user_id FROM access_group_blocked_users WHERE group_id = ? ORDER BY user_id", [id])).map((item) => item.user_id);
        return group;
    }
    const row = await get(database, "SELECT * FROM access_users WHERE id = ?", [id]);
    if (!row) return undefined;
    const user = omitNulls({
        id: row.id, jid: row.jid, lid: row.lid, name: row.name,
        authorizationStatus: row.authorization_status, authorizationRequestedAt: row.authorization_requested_at,
        authorizationUpdatedAt: row.authorization_updated_at, pendingNotifiedAt: row.pending_notified_at,
        pendingNotificationAttemptedAt: row.pending_notification_attempted_at,
        pendingUserNotifiedAt: row.pending_user_notified_at,
        pendingUserNotificationAttemptedAt: row.pending_user_notification_attempted_at,
        approvedNotifiedAt: row.approved_notified_at,
        approvedNotificationAttemptedAt: row.approved_notification_attempted_at, lastSeen: row.last_seen,
    });
    user.groupIds = (await all(database, "SELECT group_id FROM access_user_groups WHERE user_id = ? ORDER BY group_id", [id])).map((item) => item.group_id);
    return user;
};

const getAccessRoot = async (database, kind) => {
    if (kind === "groups") {
        const rows = await all(database, "SELECT * FROM access_groups ORDER BY id");
        const result = Object.fromEntries(rows.map((row) => [row.id, omitNulls({
            id: row.id, jid: row.jid, name: row.name, description: row.description,
            enabled: boolFromDb(row.enabled), announce: boolFromDb(row.announce),
            restrict: boolFromDb(row.restrict_mode), memberAddMode: boolFromDb(row.member_add_mode),
            joinApprovalMode: boolFromDb(row.join_approval_mode), owner: row.owner, creation: row.creation,
            size: row.size, linkedParent: row.linked_parent, isCommunity: boolFromDb(row.is_community), lastSeen: row.last_seen,
        })]));
        for (const group of Object.values(result)) group.blockedUsers = [];
        for (const row of await all(database, "SELECT group_id, user_id FROM access_group_blocked_users ORDER BY group_id, user_id")) {
            result[row.group_id]?.blockedUsers.push(row.user_id);
        }
        return result;
    }

    const rows = await all(database, "SELECT * FROM access_users ORDER BY id");
    const result = Object.fromEntries(rows.map((row) => [row.id, omitNulls({
        id: row.id, jid: row.jid, lid: row.lid, name: row.name,
        authorizationStatus: row.authorization_status, authorizationRequestedAt: row.authorization_requested_at,
        authorizationUpdatedAt: row.authorization_updated_at, pendingNotifiedAt: row.pending_notified_at,
        pendingNotificationAttemptedAt: row.pending_notification_attempted_at,
        pendingUserNotifiedAt: row.pending_user_notified_at,
        pendingUserNotificationAttemptedAt: row.pending_user_notification_attempted_at,
        approvedNotifiedAt: row.approved_notified_at,
        approvedNotificationAttemptedAt: row.approved_notification_attempted_at, lastSeen: row.last_seen,
    })]));
    for (const user of Object.values(result)) user.groupIds = [];
    for (const row of await all(database, "SELECT user_id, group_id FROM access_user_groups ORDER BY user_id, group_id")) {
        result[row.user_id]?.groupIds.push(row.group_id);
    }
    return result;
};

const getConfigObject = async (database) => {
    const row = await get(database, "SELECT authorization_mode FROM access_config WHERE id = 1");
    const commandRows = await all(database, "SELECT command_name, enabled FROM access_commands ORDER BY command_name");
    return {
        authorizationMode: row?.authorization_mode || "blacklist",
        blacklistGroups: await accessLists(database, "blacklistGroups"),
        blacklistUsers: await accessLists(database, "blacklistUsers"),
        commands: Object.fromEntries(commandRows.map((item) => [item.command_name, Boolean(item.enabled)])),
    };
};

const getErrorRecord = async (database, id) => {
    const row = await get(database, "SELECT * FROM error_events WHERE id = ?", [id]);
    if (!row) return undefined;
    const values = await all(database, "SELECT section, field_path, value_type, text_value, number_value, boolean_value FROM error_event_values WHERE error_id = ? ORDER BY section, field_path", [id]);
    const sections = {};
    for (const section of new Set(values.map((item) => item.section))) {
        sections[section] = restoreValues(values.filter((item) => item.section === section));
    }
    return {
        error: row.error_text,
        errorobj: sections.errorobj || {},
        message: sections.message || {},
    };
};

const getTableRows = async (database, collection, parts) => {
    if (collection === "groups") {
        const rows = parts.length
            ? await all(database, "SELECT setting_name, value_type, text_value, number_value, boolean_value FROM group_settings WHERE group_id = ? ORDER BY setting_name", [parts[0]])
            : await all(database, "SELECT group_id, setting_name, value_type, text_value, number_value, boolean_value FROM group_settings ORDER BY group_id, setting_name");
        return rows;
    }
    if (collection === "level") {
        const rows = parts.length
            ? await all(database, "SELECT user_id, xp, level FROM level_progress WHERE group_id = ? ORDER BY user_id", [parts[0]])
            : await all(database, "SELECT group_id, user_id, xp, level FROM level_progress ORDER BY group_id, user_id");
        return rows;
    }
    if (collection === "afk") {
        return parts.length
            ? await all(database, "SELECT user_id, status, reason FROM afk_status WHERE group_id = ? ORDER BY user_id", [parts[0]])
            : await all(database, "SELECT group_id, user_id, status, reason FROM afk_status ORDER BY group_id, user_id");
    }
    if (collection === "suggest") {
        return parts.length
            ? await all(database, "SELECT suggestion_key, suggestion, quoted_message FROM suggestions WHERE group_id = ? ORDER BY suggestion_key", [parts[0]])
            : await all(database, "SELECT group_id, suggestion_key, suggestion, quoted_message FROM suggestions ORDER BY group_id, suggestion_key");
    }
    return [];
};

const decodeTypedValue = (row) => row.value_type === "boolean" ? Boolean(row.boolean_value)
    : row.value_type === "number" ? row.number_value
        : row.value_type === "null" ? null
            : row.text_value;

const getMetricsCategory = async (database, category, parts) => {
    if (category === "messages") {
        const rows = parts.length
            ? await all(database, "SELECT day, total, groups, direct FROM message_metrics WHERE day = ?", [parts[0]])
            : await all(database, "SELECT day, total, groups, direct FROM message_metrics ORDER BY day");
        return Object.fromEntries(rows.map((row) => [row.day, { total: row.total, groups: row.groups, direct: row.direct }]));
    }
    if (category === "messageGroups") {
        const rows = parts.length
            ? await all(database, "SELECT day, group_id, total FROM message_group_metrics WHERE day = ? ORDER BY group_id", [parts[0]])
            : await all(database, "SELECT day, group_id, total FROM message_group_metrics ORDER BY day, group_id");
        const result = {};
        for (const row of rows) {
            if (!result[row.day]) result[row.day] = {};
            result[row.day][row.group_id] = { total: row.total };
        }
        return parts.length ? result[parts[0]] || {} : result;
    }
    if (category === "commands") {
        const rows = parts.length
            ? await all(database, "SELECT day, command_name, total FROM command_metrics WHERE day = ? ORDER BY command_name", [parts[0]])
            : await all(database, "SELECT day, command_name, total FROM command_metrics ORDER BY day, command_name");
        const result = {};
        for (const row of rows) {
            if (!result[row.day]) result[row.day] = {};
            result[row.day][row.command_name] = { total: row.total };
        }
        return parts.length ? result[parts[0]] || {} : result;
    }
    if (category === "commandGroups") {
        const rows = parts.length
            ? await all(database, "SELECT day, group_id, command_name, total FROM command_group_metrics WHERE day = ? ORDER BY group_id, command_name", [parts[0]])
            : await all(database, "SELECT day, group_id, command_name, total FROM command_group_metrics ORDER BY day, group_id, command_name");
        const result = {};
        for (const row of rows) {
            if (!result[row.day]) result[row.day] = {};
            if (!result[row.day][row.group_id]) result[row.day][row.group_id] = {};
            result[row.day][row.group_id][row.command_name] = { total: row.total };
        }
        return parts.length ? result[parts[0]] || {} : result;
    }
    return undefined;
};

class SQLiteDB {
    constructor(name, options = {}) {
        this.name = String(name);
        this.rootDir = path.resolve(options.dir || ".", "db");
        this.dbDir = path.join(this.rootDir, this.name);
        this.databasePath = path.join(this.rootDir, "bot.sqlite");
        this.store = getStore(this.databasePath, this.dbDir, this.name);
    }

    async _database() {
        await this.store.ready;
        return (await openConnection(this.databasePath)).database;
    }

    _parts(key) {
        return key === undefined || key === null ? [] : String(key).split(".");
    }

    async get(key) {
        const database = await this._database();
        const parts = this._parts(key);
        if (this.name === "access") {
            if (!parts.length) return {
                config: await getConfigObject(database),
                groups: await getAccessRoot(database, "groups"),
                users: await getAccessRoot(database, "users"),
            };
            if (parts[0] === "config") {
                const config = await getConfigObject(database);
                if (parts.length === 1) return config;
                if (parts[1] === "commands" && parts.length > 2) return config.commands[parts[2]];
                if (parts[1] === "commands") return config.commands;
                return parts.length === 2 ? config[parts[1]] : undefined;
            }
            if (["groups", "users"].includes(parts[0])) {
                if (parts.length === 1) return getAccessRoot(database, parts[0]);
                const record = await getAccessRecord(database, parts[0], parts[1]);
                if (parts.length === 2 || !record) return record;
                return parts.length === 3 ? record[parts[2]] : undefined;
            }
            return undefined;
        }
        if (this.name === "groups") {
            const rows = await getTableRows(database, this.name, parts);
            if (!parts.length) {
                const result = {};
                for (const row of rows) {
                    if (!result[row.group_id]) result[row.group_id] = {};
                    result[row.group_id][row.setting_name] = decodeTypedValue(row);
                }
                return result;
            }
            const settings = Object.fromEntries(rows.map((row) => [row.setting_name, decodeTypedValue(row)]));
            return parts.length === 1 ? settings : settings[parts[1]];
        }
        if (this.name === "level") {
            const rows = await getTableRows(database, this.name, parts);
            if (!parts.length) {
                const result = {};
                for (const row of rows) {
                    if (!result[row.group_id]) result[row.group_id] = {};
                    result[row.group_id][row.user_id] = { xp: row.xp, level: row.level };
                }
                return result;
            }
            if (parts.length === 1) return Object.fromEntries(rows.map((row) => [row.user_id, { xp: row.xp, level: row.level }]));
            const row = await get(database, "SELECT xp, level FROM level_progress WHERE group_id = ? AND user_id = ?", [parts[0], parts[1]]);
            return row ? { xp: row.xp, level: row.level } : undefined;
        }
        if (this.name === "metrics") {
            if (!parts.length) {
                const result = {};
                for (const category of ["messages", "messageGroups", "commands", "commandGroups"]) {
                    result[category] = await getMetricsCategory(database, category, []);
                }
                return result;
            }
            const categoryValue = await getMetricsCategory(database, parts[0], parts.slice(1));
            if (parts.length === 1 || categoryValue === undefined) return categoryValue;
            if (parts[0] === "messages") return categoryValue[parts[1]];
            if (parts[0] === "messageGroups") return parts.length === 2 ? categoryValue : categoryValue[parts[2]];
            if (parts[0] === "commands") return parts.length === 2 ? categoryValue : categoryValue[parts[2]];
            if (parts[0] === "commandGroups") {
                if (parts.length === 2) return categoryValue;
                if (parts.length === 3) return categoryValue[parts[2]];
                return categoryValue[parts[2]]?.[parts[3]];
            }
            return undefined;
        }
        if (this.name === "error") {
            if (!parts.length) return {};
            if (parts.length === 1) {
                const rows = await all(database, "SELECT id FROM error_events WHERE category = ? ORDER BY id", [parts[0]]);
                const result = {};
                for (const row of rows) result[row.id.slice(parts[0].length + 1)] = await getErrorRecord(database, row.id);
                return result;
            }
            const id = `${parts[0]}.${parts[1]}`;
            const record = await getErrorRecord(database, id);
            if (parts.length === 2 || !record) return record;
            return parts.length === 3 ? record[parts[2]] : undefined;
        }
        if (this.name === "suggest") {
            const rows = await getTableRows(database, this.name, parts);
            if (!parts.length) {
                const result = {};
                for (const row of rows) {
                    if (!result[row.group_id]) result[row.group_id] = {};
                    result[row.group_id][row.suggestion_key] = { suggest: row.suggestion, suggestQuoted: row.quoted_message };
                }
                return result;
            }
            if (parts.length === 1) return Object.fromEntries(rows.map((row) => [row.suggestion_key, { suggest: row.suggestion, suggestQuoted: row.quoted_message }]));
            const row = await get(database, "SELECT suggestion, quoted_message FROM suggestions WHERE group_id = ? AND suggestion_key = ?", [parts[0], parts[1]]);
            return row ? { suggest: row.suggestion, suggestQuoted: row.quoted_message } : undefined;
        }
        if (this.name === "afk") {
            const rows = await getTableRows(database, this.name, parts);
            if (!parts.length) {
                const result = {};
                for (const row of rows) {
                    if (!result[row.group_id]) result[row.group_id] = {};
                    result[row.group_id][row.user_id] = omitNulls({ status: row.status, reason: row.reason });
                }
                return result;
            }
            if (parts.length === 1) return Object.fromEntries(rows.map((row) => [row.user_id, omitNulls({ status: row.status, reason: row.reason })]));
            const row = await get(database, "SELECT status, reason FROM afk_status WHERE group_id = ? AND user_id = ?", [parts[0], parts[1]]);
            return row ? omitNulls({ status: row.status, reason: row.reason }) : undefined;
        }
        if (this.name === "admin_audit") {
            if (!parts.length) {
                const rows = await all(database, "SELECT * FROM admin_audit ORDER BY id");
                return Object.fromEntries(rows.map((row) => [row.id, omitNulls(row)]));
            }
            const row = await get(database, "SELECT * FROM admin_audit WHERE id = ?", [parts[0]]);
            return row ? omitNulls(row) : undefined;
        }
        const rows = await all(database, "SELECT record_key, field_path, value_type, text_value, number_value, boolean_value FROM misc_values WHERE collection = ? ORDER BY record_key, field_path", [this.name]);
        return rows;
    }

    async has(key) {
        return (await this.get(key)) !== undefined;
    }

    async set(key, value) {
        const database = await this._database();
        const parts = this._parts(key);
        if (!parts.length) return false;
        await withTransaction(await openConnection(this.databasePath), async (transaction) => {
            if (this.name === "access") {
                if (parts[0] === "config") {
                    if (parts.length === 1) return setAccessConfig(transaction, value || {});
                    if (parts[1] === "commands") {
                        if (parts.length === 2) {
                            const config = await getConfigObject(transaction);
                            config.commands = value || {};
                            return setAccessConfig(transaction, config);
                        }
                        await run(transaction, "INSERT INTO access_commands (command_name, enabled) VALUES (?, ?) ON CONFLICT(command_name) DO UPDATE SET enabled=excluded.enabled", [parts[2], asBool(value) ?? 1]);
                        return;
                    }
                    if (parts[1] === "blacklistGroups" || parts[1] === "blacklistUsers") {
                        await run(transaction, "DELETE FROM access_lists WHERE list_name = ?", [parts[1]]);
                        for (const item of Array.isArray(value) ? value : []) await run(transaction, "INSERT OR IGNORE INTO access_lists (list_name, identifier) VALUES (?, ?)", [parts[1], String(item)]);
                        return;
                    }
                    throw new Error(`Campo de configuración de acceso no reconocido: ${parts[1]}`);
                }
                if (parts[0] === "groups" && parts.length >= 2) {
                    const id = parts[1];
                    if (parts.length === 2) return upsertAccessGroup(transaction, id, value || {});
                    const record = await getAccessRecord(transaction, "groups", id) || { id };
                    record[parts[2]] = value;
                    return upsertAccessGroup(transaction, id, record);
                }
                if (parts[0] === "users" && parts.length >= 2) {
                    const id = parts[1];
                    if (parts.length === 2) return upsertAccessUser(transaction, id, value || {});
                    const record = await getAccessRecord(transaction, "users", id) || { id };
                    record[parts[2]] = value;
                    return upsertAccessUser(transaction, id, record);
                }
                throw new Error("La clave de acceso debe apuntar a config, groups o users.");
            }
            if (this.name === "groups") {
                if (parts.length !== 2) throw new Error("La configuración de grupo requiere groupId.settingName.");
                return writeTypedValue(transaction, "group_settings", ["group_id", "setting_name"], [parts[0], parts[1]], value);
            }
            if (this.name === "level") {
                if (parts.length !== 2) throw new Error("El progreso requiere groupId.userId.");
                const current = await get(transaction, "SELECT xp, level FROM level_progress WHERE group_id = ? AND user_id = ?", [parts[0], parts[1]]);
                const record = value || {};
                return run(transaction, `INSERT INTO level_progress (group_id, user_id, xp, level) VALUES (?, ?, ?, ?)
                    ON CONFLICT(group_id, user_id) DO UPDATE SET xp=excluded.xp, level=excluded.level`, [
                    parts[0], parts[1], Number(record.xp ?? current?.xp) || 0, Number(record.level ?? current?.level) || 1,
                ]);
            }
            if (this.name === "metrics") return this._setMetric(transaction, parts, value);
            if (this.name === "error") {
                if (parts.length < 2) throw new Error("Un error debe tener categoría e identificador.");
                return importErrorRecord(transaction, parts[0], `${parts[0]}.${parts.slice(1).join(".")}`, value || {});
            }
            if (this.name === "suggest") {
                if (parts.length !== 2) throw new Error("Una sugerencia requiere groupId.suggestionKey.");
                return run(transaction, "INSERT INTO suggestions (group_id, suggestion_key, suggestion, quoted_message) VALUES (?, ?, ?, ?) ON CONFLICT(group_id, suggestion_key) DO UPDATE SET suggestion=excluded.suggestion, quoted_message=excluded.quoted_message", [
                    parts[0], parts[1], value?.suggest ?? null, value?.suggestQuoted ?? null,
                ]);
            }
            if (this.name === "afk") {
                if (parts.length !== 2) throw new Error("El estado AFK requiere groupId.userId.");
                return run(transaction, "INSERT INTO afk_status (group_id, user_id, status, reason) VALUES (?, ?, ?, ?) ON CONFLICT(group_id, user_id) DO UPDATE SET status=excluded.status, reason=excluded.reason", [
                    parts[0], parts[1], value?.status ?? null, value?.reason ?? null,
                ]);
            }
            if (this.name === "admin_audit") {
                return run(transaction, "INSERT INTO admin_audit (id, timestamp, actor, action, target, details) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET timestamp=excluded.timestamp, actor=excluded.actor, action=excluded.action, target=excluded.target, details=excluded.details", [
                    parts[0], value?.timestamp || new Date().toISOString(), String(value?.actor || "desconocido"),
                    String(value?.action || "acción"), String(value?.target || ""), String(value?.details || ""),
                ]);
            }
            throw new Error(`No se admite escritura para la colección "${this.name}".`);
        });
        return true;
    }

    async _setMetric(database, parts, value) {
        const [category, day, groupOrCommand, command] = parts;
        const total = Number(value?.total) || 0;
        if (category === "messages" && parts.length === 2) {
            return run(database, "INSERT INTO message_metrics (day, total, groups, direct) VALUES (?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET total=excluded.total, groups=excluded.groups, direct=excluded.direct", [
                day, total, Number(value?.groups) || 0, Number(value?.direct) || 0,
            ]);
        }
        if (category === "messageGroups" && parts.length === 3) {
            return run(database, "INSERT INTO message_group_metrics (day, group_id, total) VALUES (?, ?, ?) ON CONFLICT(day, group_id) DO UPDATE SET total=excluded.total", [day, groupOrCommand, total]);
        }
        if (category === "commands" && parts.length === 3) {
            return run(database, "INSERT INTO command_metrics (day, command_name, total) VALUES (?, ?, ?) ON CONFLICT(day, command_name) DO UPDATE SET total=excluded.total", [day, groupOrCommand, total]);
        }
        if (category === "commandGroups" && parts.length === 4) {
            return run(database, "INSERT INTO command_group_metrics (day, group_id, command_name, total) VALUES (?, ?, ?, ?) ON CONFLICT(day, group_id, command_name) DO UPDATE SET total=excluded.total", [day, groupOrCommand, command, total]);
        }
        throw new Error(`Ruta de métricas inválida: ${parts.join(".")}`);
    }

    async update(key, updateOps = {}) {
        await this._database();
        const parts = this._parts(key);
        const { $set = {}, $inc = {} } = updateOps;
        if (this.name === "level" && parts.length === 2) {
            return withTransaction(await openConnection(this.databasePath), async (transaction) => {
                const current = await get(transaction, "SELECT xp, level FROM level_progress WHERE group_id = ? AND user_id = ?", parts);
                const values = { xp: current?.xp ?? 0, level: current?.level ?? 1, ...$set };
                for (const [field, amount] of Object.entries($inc)) {
                    if (!["xp", "level"].includes(field)) throw new Error(`Campo de nivel no reconocido: ${field}`);
                    values[field] = (Number(values[field]) || 0) + (Number(amount) || 0);
                }
                await run(transaction, "INSERT INTO level_progress (group_id, user_id, xp, level) VALUES (?, ?, ?, ?) ON CONFLICT(group_id, user_id) DO UPDATE SET xp=excluded.xp, level=excluded.level", [
                    parts[0], parts[1], Number(values.xp) || 0, Number(values.level) || 1,
                ]);
                return values;
            });
        }
        if (this.name === "metrics") {
            return withTransaction(await openConnection(this.databasePath), async (transaction) => {
                const [category, day, groupId, commandName] = parts;
                let table, where, params, columns;
                if (category === "messages" && parts.length === 2) {
                    table = "message_metrics"; where = "day = ?"; params = [day]; columns = ["total", "groups", "direct"];
                } else if (category === "messageGroups" && parts.length === 3) {
                    table = "message_group_metrics"; where = "day = ? AND group_id = ?"; params = [day, groupId]; columns = ["total"];
                } else if (category === "commands" && parts.length === 3) {
                    table = "command_metrics"; where = "day = ? AND command_name = ?"; params = [day, groupId]; columns = ["total"];
                } else if (category === "commandGroups" && parts.length === 4) {
                    table = "command_group_metrics"; where = "day = ? AND group_id = ? AND command_name = ?"; params = [day, groupId, commandName]; columns = ["total"];
                } else {
                    throw new Error(`Ruta de métricas inválida: ${parts.join(".")}`);
                }
                const row = await get(transaction, `SELECT ${columns.join(", ")} FROM ${table} WHERE ${where}`, params);
                const values = Object.fromEntries(columns.map((column) => [column, Number(row?.[column]) || 0]));
                for (const column of columns) {
                    if (Object.prototype.hasOwnProperty.call($set, column)) values[column] = Number($set[column]) || 0;
                    if (Object.prototype.hasOwnProperty.call($inc, column)) values[column] += Number($inc[column]) || 0;
                }
                if (table === "message_metrics") {
                    await run(transaction, "INSERT INTO message_metrics (day, total, groups, direct) VALUES (?, ?, ?, ?) ON CONFLICT(day) DO UPDATE SET total=excluded.total, groups=excluded.groups, direct=excluded.direct", [day, values.total, values.groups, values.direct]);
                } else if (table === "message_group_metrics") {
                    await run(transaction, "INSERT INTO message_group_metrics (day, group_id, total) VALUES (?, ?, ?) ON CONFLICT(day, group_id) DO UPDATE SET total=excluded.total", [day, groupId, values.total]);
                } else if (table === "command_metrics") {
                    await run(transaction, "INSERT INTO command_metrics (day, command_name, total) VALUES (?, ?, ?) ON CONFLICT(day, command_name) DO UPDATE SET total=excluded.total", [day, groupId, values.total]);
                } else {
                    await run(transaction, "INSERT INTO command_group_metrics (day, group_id, command_name, total) VALUES (?, ?, ?, ?) ON CONFLICT(day, group_id, command_name) DO UPDATE SET total=excluded.total", [day, groupId, commandName, values.total]);
                }
                return values;
            });
        }
        throw new Error(`update() no está implementado para la colección "${this.name}".`);
    }

    async delete(key) {
        const database = await this._database();
        const parts = this._parts(key);
        if (!parts.length) return false;
        return withTransaction(await openConnection(this.databasePath), async (transaction) => {
            if (this.name === "access") {
                if (parts.length === 1 && parts[0] === "config") {
                    await run(transaction, "DELETE FROM access_config");
                    await run(transaction, "DELETE FROM access_lists");
                    await run(transaction, "DELETE FROM access_commands");
                } else if (parts.length === 1 && ["groups", "users"].includes(parts[0])) {
                    await run(transaction, `DELETE FROM access_${parts[0]}`);
                    await run(transaction, parts[0] === "groups" ? "DELETE FROM access_group_blocked_users" : "DELETE FROM access_user_groups");
                } else if (parts[0] === "groups" && parts.length === 2) {
                    await run(transaction, "DELETE FROM access_groups WHERE id = ?", [parts[1]]);
                    await run(transaction, "DELETE FROM access_group_blocked_users WHERE group_id = ?", [parts[1]]);
                } else if (parts[0] === "users" && parts.length === 2) {
                    await run(transaction, "DELETE FROM access_users WHERE id = ?", [parts[1]]);
                    await run(transaction, "DELETE FROM access_user_groups WHERE user_id = ?", [parts[1]]);
                }
                return true;
            }
            if (this.name === "groups" && parts.length === 1) {
                await run(transaction, "DELETE FROM group_settings WHERE group_id = ?", [parts[0]]);
                return true;
            }
            if (this.name === "groups" && parts.length === 2) {
                await run(transaction, "DELETE FROM group_settings WHERE group_id = ? AND setting_name = ?", parts);
                return true;
            }
            if (this.name === "level" && parts.length === 1) {
                await run(transaction, "DELETE FROM level_progress WHERE group_id = ?", parts);
                return true;
            }
            if (this.name === "level" && parts.length === 2) {
                await run(transaction, "DELETE FROM level_progress WHERE group_id = ? AND user_id = ?", parts);
                return true;
            }
            if (this.name === "error" && parts.length >= 2) {
                await run(transaction, "DELETE FROM error_events WHERE id = ?", [`${parts[0]}.${parts.slice(1).join(".")}`]);
                await run(transaction, "DELETE FROM error_event_values WHERE error_id = ?", [`${parts[0]}.${parts.slice(1).join(".")}`]);
                return true;
            }
            if (this.name === "suggest" && parts.length === 1) {
                await run(transaction, "DELETE FROM suggestions WHERE group_id = ?", parts);
                return true;
            }
            if (this.name === "suggest" && parts.length === 2) {
                await run(transaction, "DELETE FROM suggestions WHERE group_id = ? AND suggestion_key = ?", parts);
                return true;
            }
            if (this.name === "admin_audit") {
                await run(transaction, "DELETE FROM admin_audit WHERE id = ?", [parts[0]]);
                return true;
            }
            return false;
        });
    }

    async keys(prefix) {
        const database = await this._database();
        const parts = this._parts(prefix);
        if (this.name === "access") {
            if (!parts.length) return ["config", "groups", "users"];
            if (parts[0] === "config") {
                const config = await getConfigObject(database);
                if (parts.length === 1) return Object.keys(config);
                if (parts[1] === "commands") return Object.keys(config.commands);
                return [];
            }
            if (["groups", "users"].includes(parts[0]) && parts.length === 1) {
                const rows = await all(database, `SELECT id FROM access_${parts[0]} ORDER BY id`);
                return rows.map((row) => row.id);
            }
            if (parts[0] === "groups" && parts.length === 2) {
                const group = await getAccessRecord(database, "groups", parts[1]);
                return group ? Object.keys(group) : [];
            }
            if (parts[0] === "users" && parts.length === 2) {
                const user = await getAccessRecord(database, "users", parts[1]);
                return user ? Object.keys(user) : [];
            }
            return [];
        }
        if (this.name === "groups") {
            const rows = parts.length
                ? await all(database, "SELECT setting_name FROM group_settings WHERE group_id = ? ORDER BY setting_name", [parts[0]])
                : await all(database, "SELECT DISTINCT group_id FROM group_settings ORDER BY group_id");
            return rows.map((row) => row.setting_name || row.group_id);
        }
        if (this.name === "level") {
            const rows = parts.length
                ? await all(database, "SELECT user_id FROM level_progress WHERE group_id = ? ORDER BY user_id", [parts[0]])
                : await all(database, "SELECT DISTINCT group_id FROM level_progress ORDER BY group_id");
            return rows.map((row) => row.user_id || row.group_id);
        }
        if (this.name === "metrics") {
            const tables = { messages: "message_metrics", messageGroups: "message_group_metrics", commands: "command_metrics", commandGroups: "command_group_metrics" };
            if (!parts.length) return Object.keys(tables);
            if (!tables[parts[0]]) return [];
            if (parts.length === 1) {
                const rows = await all(database, `SELECT DISTINCT day FROM ${tables[parts[0]]} ORDER BY day`);
                return rows.map((row) => row.day);
            }
            const category = parts[0];
            const day = parts[1];
            const columns = category === "messages" ? [] : category === "messageGroups" ? ["group_id"] : category === "commands" ? ["command_name"] : ["group_id", "command_name"];
            if (category === "messages") return ["total", "groups", "direct"];
            if (columns.length === 1) {
                const rows = await all(database, `SELECT DISTINCT ${columns[0]} AS item FROM ${tables[category]} WHERE day = ? ORDER BY item`, [day]);
                return rows.map((row) => row.item);
            }
            if (parts.length === 2) {
                const rows = await all(database, `SELECT DISTINCT group_id AS item FROM ${tables[category]} WHERE day = ? ORDER BY item`, [day]);
                return rows.map((row) => row.item);
            }
            const rows = await all(database, "SELECT DISTINCT command_name AS item FROM command_group_metrics WHERE day = ? AND group_id = ? ORDER BY item", [day, parts[2]]);
            return rows.map((row) => row.item);
        }
        if (this.name === "error") {
            if (!parts.length) {
                const rows = await all(database, "SELECT DISTINCT category FROM error_events ORDER BY category");
                return rows.map((row) => row.category);
            }
            const rows = await all(database, "SELECT id FROM error_events WHERE category = ? ORDER BY id", [parts[0]]);
            return rows.map((row) => row.id.slice(parts[0].length + 1));
        }
        if (this.name === "suggest") {
            const rows = parts.length
                ? await all(database, "SELECT suggestion_key FROM suggestions WHERE group_id = ? ORDER BY suggestion_key", [parts[0]])
                : await all(database, "SELECT DISTINCT group_id FROM suggestions ORDER BY group_id");
            return rows.map((row) => row.suggestion_key || row.group_id);
        }
        if (this.name === "afk") {
            const rows = parts.length
                ? await all(database, "SELECT user_id FROM afk_status WHERE group_id = ? ORDER BY user_id", [parts[0]])
                : await all(database, "SELECT DISTINCT group_id FROM afk_status ORDER BY group_id");
            return rows.map((row) => row.user_id || row.group_id);
        }
        if (this.name === "admin_audit") {
            const rows = await all(database, "SELECT id FROM admin_audit ORDER BY id");
            return rows.map((row) => row.id);
        }
        return [];
    }

    async getRecentErrors(limit = 40) {
        if (this.name !== "error") throw new Error("getRecentErrors() solo está disponible en la colección error.");
        const database = await this._database();
        const rows = await all(database, "SELECT id, error_text FROM error_events ORDER BY id DESC LIMIT ?", [Math.max(0, Math.floor(limit))]);
        return Promise.all(rows.map(async (row) => ({
            id: row.id,
            ...(await getErrorRecord(database, row.id)),
        })));
    }

    async getMetrics(filters = {}) {
        if (this.name !== "metrics") throw new Error("getMetrics() solo está disponible en la colección metrics.");
        const database = await this._database();
        const from = String(filters.from || "");
        const to = String(filters.to || "");
        const groupId = String(filters.groupId || "").trim();
        const command = String(filters.command || "").trim();
        const dateConditions = [];
        const params = [];
        if (from) { dateConditions.push("day >= ?"); params.push(from); }
        if (to) { dateConditions.push("day <= ?"); params.push(to); }
        const dateWhere = dateConditions.length ? `WHERE ${dateConditions.join(" AND ")}` : "";
        let messageRows;
        if (groupId) {
            messageRows = await all(database, `SELECT day, total FROM message_group_metrics ${dateWhere ? `${dateWhere} AND` : "WHERE"} group_id = ? ORDER BY day`, [...params, groupId]);
        } else {
            messageRows = await all(database, `SELECT day, total, groups, direct FROM message_metrics ${dateWhere} ORDER BY day`, params);
        }
        const commandConditions = [...dateConditions];
        const commandParams = [...params];
        if (groupId) { commandConditions.push("group_id = ?"); commandParams.push(groupId); }
        if (command) { commandConditions.push("command_name = ?"); commandParams.push(command); }
        const commandWhere = commandConditions.length ? `WHERE ${commandConditions.join(" AND ")}` : "";
        const commandRows = groupId
            ? await all(database, `SELECT day, command_name, total FROM command_group_metrics ${commandWhere} ORDER BY day, command_name`, commandParams)
            : await all(database, `SELECT day, command_name, total FROM command_metrics ${commandWhere} ORDER BY day, command_name`, commandParams);
        const messages = {};
        for (const row of messageRows) {
            messages[row.day] = groupId
                ? { total: row.total, groups: groupId === "direct" ? 0 : row.total, direct: groupId === "direct" ? row.total : 0 }
                : { total: row.total, groups: row.groups, direct: row.direct };
        }
        const commands = {};
        for (const row of commandRows) {
            if (!commands[row.day]) commands[row.day] = {};
            commands[row.day][row.command_name] = { total: row.total };
        }
        return { messages, commands };
    }

    async flush() {
        await this.store.ready;
    }
}

const migrateLegacyCollections = async (database) => {
    const oldTable = await get(database, "SELECT name FROM sqlite_master WHERE type='table' AND name='json_migrations'");
    if (!oldTable) return;
    const rows = await all(database, "SELECT collection FROM json_migrations");
    const missing = [];
    for (const row of rows) {
        const migrated = await get(database, "SELECT collection FROM collection_migrations WHERE collection = ?", [row.collection]);
        if (!migrated) missing.push(row.collection);
    }
    if (missing.length) {
        throw new Error(`No se retiraron las tablas SQLite antiguas; faltan colecciones por migrar: ${missing.join(", ")}`);
    }
    await execute(database, "DROP TABLE json_children; DROP TABLE json_roots; DROP TABLE json_migrations;");
};

const initializeDatabases = async () => {
    const databasePaths = new Set(Array.from(stores.values(), (store) => store.databasePath));
    for (const databasePath of databasePaths) {
        const rootDir = path.dirname(databasePath);
        const entries = await fsPromises.readdir(rootDir, { withFileTypes: true }).catch((error) => {
            if (error.code === "ENOENT") return [];
            throw error;
        });
        const directories = entries.filter((entry) => entry.isDirectory());
        const dbDirs = new Map(directories.map((entry) => [entry.name, path.join(rootDir, entry.name)]));
        for (const store of stores.values()) {
            if (store.databasePath === databasePath) dbDirs.set(store.collection, store.dbDir);
        }
        await Promise.all(Array.from(dbDirs, ([collection, dbDir]) => getStore(databasePath, dbDir, collection).ready));
        const connection = await openConnection(databasePath);
        await withTransaction(connection, migrateLegacyCollections);
    }
};

const closeDatabases = async () => {
    await Promise.all(Array.from(stores.values(), (store) => store.ready));
    await Promise.all(Array.from(connections.values(), async (connectionPromise) => {
        const { database } = await connectionPromise;
        await new Promise((resolve, reject) => {
            database.close((error) => {
                if (error) reject(error);
                else resolve();
            });
        });
    }));
    stores.clear();
    connections.clear();
};

const getSubbotConfig = async () => {
    const connection = await openConnection(path.resolve("db", "bot.sqlite"));
    await run(connection.database, "INSERT OR IGNORE INTO subbot_config (id) VALUES (1)");
    const row = await get(connection.database, "SELECT enabled, max_sessions FROM subbot_config WHERE id = 1");
    return { enabled: Boolean(row.enabled), maxSessions: row.max_sessions };
};

const setSubbotConfig = async ({ enabled, maxSessions }) => {
    if (typeof enabled !== "boolean" || !Number.isInteger(maxSessions) || maxSessions < 1 || maxSessions > 10) {
        throw new TypeError("La configuración de subbots es inválida.");
    }
    const connection = await openConnection(path.resolve("db", "bot.sqlite"));
    await run(connection.database, `INSERT INTO subbot_config (id, enabled, max_sessions) VALUES (1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET enabled=excluded.enabled, max_sessions=excluded.max_sessions`,
    [enabled ? 1 : 0, maxSessions]);
    return { enabled, maxSessions };
};

const getSubbotSessions = async (ownerPhone) => {
    const connection = await openConnection(path.resolve("db", "bot.sqlite"));
    const rows = ownerPhone
        ? await all(connection.database, "SELECT * FROM subbot_sessions WHERE owner_phone = ? ORDER BY created_at", [String(ownerPhone)])
        : await all(connection.database, "SELECT * FROM subbot_sessions ORDER BY created_at");
    return Promise.all(rows.map(async (row) => {
        const commands = await all(connection.database, "SELECT command_name, enabled FROM subbot_commands WHERE subbot_id = ?", [row.id]);
        return {
            id: row.id,
            ownerPhone: row.owner_phone,
            ownerJid: row.owner_jid,
            authDir: row.auth_dir,
            enabled: Boolean(row.enabled),
            authorized: Boolean(row.authorized),
            status: row.status,
            prefix: row.prefix,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            connectedAt: row.connected_at,
            lastError: row.last_error,
            commands: Object.fromEntries(commands.map((item) => [item.command_name, Boolean(item.enabled)])),
        };
    }));
};

const getSubbotSession = async (id) => (await getSubbotSessions()).find((session) => session.id === String(id));

const createSubbotSession = async ({ id, ownerPhone, ownerJid, authDir, prefix }) => {
    const connection = await openConnection(path.resolve("db", "bot.sqlite"));
    const now = new Date().toISOString();
    await run(connection.database, `INSERT INTO subbot_sessions
        (id, owner_phone, owner_jid, auth_dir, enabled, status, prefix, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, 'pending', ?, ?, ?)`,
    [id, ownerPhone, ownerJid, authDir, prefix, now, now]);
    return getSubbotSession(id);
};

const updateSubbotSession = async (id, changes) => {
    const allowed = {
        enabled: ["enabled", (value) => value === true ? 1 : value === false ? 0 : undefined],
        authorized: ["authorized", (value) => value === true ? 1 : value === false ? 0 : undefined],
        status: ["status", (value) => ["pending", "starting", "connecting", "open", "closed", "stopped", "logged-out", "error"].includes(value) ? value : undefined],
        prefix: ["prefix", (value) => typeof value === "string" && value.length <= 8 ? value : undefined],
        connectedAt: ["connected_at", (value) => value === null || typeof value === "string" ? value : undefined],
        lastError: ["last_error", (value) => value === null || typeof value === "string" ? value : undefined],
    };
    const updates = [];
    const values = [];
    for (const [key, value] of Object.entries(changes || {})) {
        const entry = allowed[key];
        if (!entry) throw new TypeError(`Campo de subbot no permitido: ${key}`);
        const normalized = entry[1](value);
        if (normalized === undefined) throw new TypeError(`Valor inválido para ${key}.`);
        updates.push(`${entry[0]} = ?`);
        values.push(normalized);
    }
    if (!updates.length) return getSubbotSession(id);
    updates.push("updated_at = ?");
    values.push(new Date().toISOString(), String(id));
    const connection = await openConnection(path.resolve("db", "bot.sqlite"));
    const result = await run(connection.database, `UPDATE subbot_sessions SET ${updates.join(", ")} WHERE id = ?`, values);
    return result.changes ? getSubbotSession(id) : undefined;
};

const deleteSubbotSession = async (id) => {
    const connection = await openConnection(path.resolve("db", "bot.sqlite"));
    const result = await run(connection.database, "DELETE FROM subbot_sessions WHERE id = ?", [String(id)]);
    return result.changes > 0;
};

const setSubbotCommand = async (id, commandName, enabled) => {
    if (!/^[a-z0-9_-]{1,64}$/i.test(String(commandName)) || typeof enabled !== "boolean") {
        throw new TypeError("La configuración del comando de subbot es inválida.");
    }
    const connection = await openConnection(path.resolve("db", "bot.sqlite"));
    await run(connection.database, `INSERT INTO subbot_commands (subbot_id, command_name, enabled) VALUES (?, ?, ?)
        ON CONFLICT(subbot_id, command_name) DO UPDATE SET enabled=excluded.enabled`,
    [String(id), String(commandName), enabled ? 1 : 0]);
    return true;
};

const createSubbotAdminSession = async (tokenHash, phone) => {
    if (!/^[a-f0-9]{64}$/.test(String(tokenHash)) || !/^\d{7,15}$/.test(String(phone))) {
        throw new TypeError("La sesión de administrador de subbots es inválida.");
    }
    const connection = await openConnection(path.resolve("db", "bot.sqlite"));
    await run(connection.database, "INSERT INTO subbot_admin_sessions (token_hash, phone, created_at) VALUES (?, ?, ?)", [
        String(tokenHash),
        String(phone),
        new Date().toISOString(),
    ]);
};

const getSubbotAdminSession = async (tokenHash) => {
    if (!/^[a-f0-9]{64}$/.test(String(tokenHash))) return null;
    const connection = await openConnection(path.resolve("db", "bot.sqlite"));
    const row = await get(connection.database, "SELECT phone, created_at FROM subbot_admin_sessions WHERE token_hash = ?", [String(tokenHash)]);
    return row ? { phone: row.phone, createdAt: row.created_at } : null;
};

const deleteSubbotAdminSession = async (tokenHash) => {
    if (!/^[a-f0-9]{64}$/.test(String(tokenHash))) return false;
    const connection = await openConnection(path.resolve("db", "bot.sqlite"));
    const result = await run(connection.database, "DELETE FROM subbot_admin_sessions WHERE token_hash = ?", [String(tokenHash)]);
    return result.changes > 0;
};

module.exports = {
    SQLiteDB,
    closeDatabases,
    initializeDatabases,
    getSubbotConfig,
    setSubbotConfig,
    getSubbotSessions,
    getSubbotSession,
    createSubbotSession,
    updateSubbotSession,
    deleteSubbotSession,
    setSubbotCommand,
    createSubbotAdminSession,
    getSubbotAdminSession,
    deleteSubbotAdminSession,
};
