const fsPromises = require("fs/promises");
const path = require("path");
const crypto = require("crypto");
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

        await new Promise((resolve, reject) => {
            database.configure("busyTimeout", 5000);
            database.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;", (error) => {
                if (error) reject(error);
                else resolve();
            });
        });
        await run(
            database,
            `CREATE TABLE IF NOT EXISTS json_roots (
                collection TEXT NOT NULL,
                root_key TEXT NOT NULL,
                value_json TEXT NOT NULL,
                PRIMARY KEY (collection, root_key)
            )`,
        );
        await run(
            database,
            `CREATE TABLE IF NOT EXISTS json_children (
                collection TEXT NOT NULL,
                root_key TEXT NOT NULL,
                child_key TEXT NOT NULL,
                value_json TEXT NOT NULL,
                PRIMARY KEY (collection, root_key, child_key)
            )`,
        );
        await run(
            database,
            `CREATE TABLE IF NOT EXISTS json_migrations (
                collection TEXT PRIMARY KEY,
                imported_at TEXT NOT NULL
            )`,
        );

        return { database, queue: Promise.resolve() };
    })();

    connections.set(databasePath, connectionPromise);
    connectionPromise.catch(() => connections.delete(databasePath));
    return connectionPromise;
};

const withConnectionLock = async (connection, operation) => {
    const previous = connection.queue;
    let release;
    connection.queue = new Promise((resolve) => {
        release = resolve;
    });
    await previous;
    try {
        return await operation();
    } finally {
        release();
    }
};

const withTransaction = (connection, operation) =>
    withConnectionLock(connection, async () => {
        await new Promise((resolve, reject) => {
            connection.database.exec("BEGIN IMMEDIATE", (error) => {
                if (error) reject(error);
                else resolve();
            });
        });
        try {
            const result = await operation(connection.database);
            await new Promise((resolve, reject) => {
                connection.database.exec("COMMIT", (error) => {
                    if (error) reject(error);
                    else resolve();
                });
            });
            return result;
        } catch (error) {
            await new Promise((resolve) => {
                connection.database.exec("ROLLBACK", () => resolve());
            });
            throw error;
        }
    });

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
    const tempId = crypto.createHash("sha256").update(dbDir).digest("hex");
    const legacyTempDirs = [dbDir, tempPath("json-db", tempId)];
    for (const directory of legacyTempDirs) {
        let temporaryFiles = [];
        try {
            temporaryFiles = await fsPromises.readdir(directory);
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
            continue;
        }
        for (const file of temporaryFiles) {
            if (!file.endsWith(".tmp")) continue;
            const temporaryPath = path.join(directory, file);
            const targetPath = path.join(dbDir, file.slice(0, -4));
            let useTemporary = false;
            try {
                const temporaryStat = await fsPromises.stat(temporaryPath);
                const targetStat = await fsPromises.stat(targetPath).catch((error) => {
                    if (error.code === "ENOENT") return null;
                    throw error;
                });
                useTemporary = !targetStat || temporaryStat.mtimeMs > targetStat.mtimeMs;
            } catch (error) {
                if (error.code !== "ENOENT") throw error;
            }
            if (useTemporary) {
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

    const blockFiles = files
        .filter((file) => /^block_\d{4}\.json$/.test(file))
        .sort();
    for (const file of blockFiles) {
        const filePath = path.join(dbDir, file);
        const parsed = parseLegacyFile(filePath, await fsPromises.readFile(filePath, "utf8"));
        Object.assign(data, parsed);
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

const insertRoot = async (database, collection, rootKey, value) => {
    if (
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length > 0
    ) {
        const statement = `INSERT INTO json_children (collection, root_key, child_key, value_json)
            VALUES (?, ?, ?, ?)`;
        for (const [childKey, childValue] of Object.entries(value)) {
            await run(database, statement, [collection, rootKey, childKey, JSON.stringify(childValue)]);
        }
    } else {
        await run(
            database,
            "INSERT INTO json_roots (collection, root_key, value_json) VALUES (?, ?, ?)",
            [collection, rootKey, JSON.stringify(value)],
        );
    }
};

const loadCollection = async (connection, collection, dbDir) => {
    const { database } = connection;
    await withTransaction(connection, async (transaction) => {
        const migration = await get(
            transaction,
            "SELECT collection FROM json_migrations WHERE collection = ?",
            [collection],
        );
        if (migration) return;

        const legacyData = await readLegacyData(dbDir, collection);
        for (const [rootKey, value] of Object.entries(legacyData)) {
            await insertRoot(transaction, collection, rootKey, value);
        }
        await run(
            transaction,
            "INSERT INTO json_migrations (collection, imported_at) VALUES (?, ?)",
            [collection, new Date().toISOString()],
        );
    });

    return withConnectionLock(connection, async () => {
        const data = {};
        const roots = await all(
            database,
            "SELECT root_key, value_json FROM json_roots WHERE collection = ?",
            [collection],
        );
        const children = await all(
            database,
            "SELECT root_key, child_key, value_json FROM json_children WHERE collection = ?",
            [collection],
        );
        try {
            for (const row of roots) data[row.root_key] = JSON.parse(row.value_json);
            for (const row of children) {
                if (!data[row.root_key] || typeof data[row.root_key] !== "object" || Array.isArray(data[row.root_key])) {
                    data[row.root_key] = {};
                }
                data[row.root_key][row.child_key] = JSON.parse(row.value_json);
            }
        } catch (error) {
            throw new Error(`No se pudo cargar la colección SQLite "${collection}": ${error.message}`);
        }
        return data;
    });
};

const getStore = (databasePath, dbDir, collection, flushInterval) => {
    const storeId = `${databasePath}\0${collection}`;
    if (stores.has(storeId)) return stores.get(storeId);

    const store = {
        databasePath,
        dbDir,
        collection,
        data: {},
        ready: null,
        flushInterval,
        dirtyRoots: new Map(),
        dirtyChildren: new Map(),
        timer: null,
        flushPromise: null,
        version: 0,
    };
    store.ready = openConnection(databasePath)
        .then((connection) => loadCollection(connection, collection, dbDir))
        .then((data) => {
            store.data = data;
        });
    stores.set(storeId, store);
    return store;
};

const persistBatch = async (store, rootChanges, childChanges) => {
    const connection = await openConnection(store.databasePath);
    await withTransaction(connection, async (database) => {
        for (const change of rootChanges) {
            await run(database, "DELETE FROM json_roots WHERE collection = ? AND root_key = ?", [
                store.collection,
                change.rootKey,
            ]);
            await run(database, "DELETE FROM json_children WHERE collection = ? AND root_key = ?", [
                store.collection,
                change.rootKey,
            ]);
            if (change.valueJson !== null) {
                await insertRoot(database, store.collection, change.rootKey, JSON.parse(change.valueJson));
            }
        }
        for (const change of childChanges) {
            await run(database, "DELETE FROM json_roots WHERE collection = ? AND root_key = ?", [
                store.collection,
                change.rootKey,
            ]);
            if (change.valueJson === null) {
                await run(
                    database,
                    "DELETE FROM json_children WHERE collection = ? AND root_key = ? AND child_key = ?",
                    [store.collection, change.rootKey, change.childKey],
                );
            } else {
                await run(
                    database,
                    `INSERT INTO json_children (collection, root_key, child_key, value_json)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(collection, root_key, child_key) DO UPDATE SET value_json = excluded.value_json`,
                    [store.collection, change.rootKey, change.childKey, change.valueJson],
                );
            }
        }
    });
};

const scheduleStoreFlush = (store, retry = false) => {
    if (store.timer || store.flushPromise) return;
    const delay = retry ? Math.max(store.flushInterval, 1000) : store.flushInterval;
    store.timer = setTimeout(() => {
        store.timer = null;
        flushStore(store).catch((error) => {
            console.error(`Error al guardar la colección SQLite "${store.collection}":`, error);
            scheduleStoreFlush(store, true);
        });
    }, delay);
};

const flushStore = (store) => {
    if (store.flushPromise) return store.flushPromise;
    const rootChanges = [];
    const childChanges = [];

    for (const [rootKey, version] of store.dirtyRoots) {
        let valueJson = null;
        if (Object.prototype.hasOwnProperty.call(store.data, rootKey)) {
            valueJson = JSON.stringify(store.data[rootKey]);
            if (valueJson === undefined) valueJson = null;
        }
        rootChanges.push({ rootKey, valueJson, version });
    }

    for (const [rootKey, childVersions] of store.dirtyChildren) {
        if (store.dirtyRoots.has(rootKey)) continue;
        for (const [childKey, version] of childVersions) {
            const child = store.data[rootKey]?.[childKey];
            const valueJson = child === undefined ? null : JSON.stringify(child);
            childChanges.push({ rootKey, childKey, valueJson: valueJson ?? null, version });
        }
    }

    if (rootChanges.length === 0 && childChanges.length === 0) return Promise.resolve();

    store.flushPromise = persistBatch(store, rootChanges, childChanges)
        .then(() => {
            for (const change of rootChanges) {
                if (store.dirtyRoots.get(change.rootKey) === change.version) {
                    store.dirtyRoots.delete(change.rootKey);
                    store.dirtyChildren.delete(change.rootKey);
                }
            }
            for (const change of childChanges) {
                const childVersions = store.dirtyChildren.get(change.rootKey);
                if (childVersions?.get(change.childKey) === change.version) {
                    childVersions.delete(change.childKey);
                    if (childVersions.size === 0) store.dirtyChildren.delete(change.rootKey);
                }
            }
        })
        .finally(() => {
            store.flushPromise = null;
            if (store.dirtyRoots.size || store.dirtyChildren.size) scheduleStoreFlush(store);
        });
    return store.flushPromise;
};

class SQLiteDB {
    constructor(name, options = {}) {
        this.name = String(name);
        this.rootDir = path.resolve(options.dir || ".", "db");
        this.dbDir = path.join(this.rootDir, this.name);
        this.databasePath = path.join(this.rootDir, "bot.sqlite");
        this.flushInterval =
            typeof options.flushInterval === "number" ? options.flushInterval : 0;
        this.store = getStore(this.databasePath, this.dbDir, this.name, this.flushInterval);
    }

    async _ensureReady() {
        await this.store.ready;
    }

    _splitKey(key) {
        if (key === undefined || key === null) return [];
        return String(key).split(".");
    }

    _getNode(base, parts, create) {
        let node = base;
        for (let i = 0; i < parts.length - 1; i += 1) {
            const part = parts[i];
            if (
                !Object.prototype.hasOwnProperty.call(node, part) ||
                typeof node[part] !== "object" ||
                node[part] === null
            ) {
                if (!create) return { parent: null, key: "" };
                node[part] = {};
            }
            node = node[part];
        }
        return { parent: node, key: parts[parts.length - 1] };
    }

    _getValue(base, parts) {
        let node = base;
        for (const part of parts) {
            if (!node || !Object.prototype.hasOwnProperty.call(node, part)) return undefined;
            node = node[part];
        }
        return node;
    }

    _markDirty(parts) {
        const rootKey = parts[0];
        const version = ++this.store.version;
        if (parts.length === 1) {
            this.store.dirtyRoots.set(rootKey, version);
            this.store.dirtyChildren.delete(rootKey);
            return;
        }
        if (this.store.dirtyRoots.has(rootKey)) {
            this.store.dirtyRoots.set(rootKey, version);
            return;
        }
        let children = this.store.dirtyChildren.get(rootKey);
        if (!children) {
            children = new Map();
            this.store.dirtyChildren.set(rootKey, children);
        }
        children.set(parts[1], version);
    }

    async _scheduleFlush() {
        if (this.flushInterval <= 0) return flushStore(this.store);
        scheduleStoreFlush(this.store);
    }

    async has(key) {
        await this._ensureReady();
        const parts = this._splitKey(key);
        if (parts.length === 0) return false;
        return this._getValue(this.store.data, parts) !== undefined;
    }

    async get(key) {
        await this._ensureReady();
        const parts = this._splitKey(key);
        if (parts.length === 0) return undefined;
        return this._getValue(this.store.data, parts);
    }

    async set(key, value) {
        await this._ensureReady();
        const parts = this._splitKey(key);
        if (parts.length === 0) return false;
        const { parent, key: lastKey } = this._getNode(this.store.data, parts, true);
        if (!parent) return false;
        parent[lastKey] = value;
        this._markDirty(parts);
        await this._scheduleFlush();
        return true;
    }

    async delete(key) {
        await this._ensureReady();
        const parts = this._splitKey(key);
        if (parts.length === 0) return false;
        const { parent, key: lastKey } = this._getNode(this.store.data, parts, false);
        if (!parent || !Object.prototype.hasOwnProperty.call(parent, lastKey)) return false;
        delete parent[lastKey];
        this._markDirty(parts);
        await this._scheduleFlush();
        return true;
    }

    async update(key, updateOps = {}) {
        await this._ensureReady();
        const parts = this._splitKey(key);
        if (parts.length === 0) return undefined;
        const { parent, key: lastKey } = this._getNode(this.store.data, parts, true);
        if (!parent) return undefined;
        if (!parent[lastKey] || typeof parent[lastKey] !== "object") {
            parent[lastKey] = {};
        }
        const target = parent[lastKey];
        const { $set, $inc } = updateOps;
        if ($set && typeof $set === "object") {
            for (const [keyName, value] of Object.entries($set)) target[keyName] = value;
        }
        if ($inc && typeof $inc === "object") {
            for (const [keyName, value] of Object.entries($inc)) {
                const current = Number(target[keyName]) || 0;
                const increment = Number(value) || 0;
                target[keyName] = current + increment;
            }
        }
        this._markDirty(parts);
        await this._scheduleFlush();
        return target;
    }

    async keys(prefix) {
        await this._ensureReady();
        const parts = this._splitKey(prefix);
        if (parts.length === 0) return Object.keys(this.store.data);
        const value = this._getValue(this.store.data, parts);
        if (value && typeof value === "object") return Object.keys(value);
        return [];
    }

    async flush() {
        await this._ensureReady();
        if (this.store.timer) {
            clearTimeout(this.store.timer);
            this.store.timer = null;
        }
        await flushStore(this.store);
    }
}

const initializeDatabases = async () => {
    const registeredPaths = new Set(Array.from(stores.values(), (store) => store.databasePath));
    for (const databasePath of registeredPaths) {
        const rootDir = path.dirname(databasePath);
        const rootDbDir = rootDir;
        let entries = [];
        try {
            entries = await fsPromises.readdir(rootDbDir, { withFileTypes: true });
        } catch (error) {
            if (error.code !== "ENOENT") throw error;
        }
        const collectionDirs = entries.filter((entry) => entry.isDirectory());
        await Promise.all(collectionDirs.map(async (entry) => {
            const dbDir = path.join(rootDbDir, entry.name);
            const storeId = `${databasePath}\0${entry.name}`;
            let store = stores.get(storeId);
            if (!store) {
                store = getStore(databasePath, dbDir, entry.name, 200);
            }
            await store.ready;
        }));
    }
    await Promise.all(Array.from(stores.values(), (store) => store.ready));
};

const closeDatabases = async () => {
    for (const store of stores.values()) {
        if (store.timer) clearTimeout(store.timer);
        store.timer = null;
    }
    await Promise.all(Array.from(stores.values(), (store) => flushStore(store)));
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

module.exports = { SQLiteDB, closeDatabases, initializeDatabases };
