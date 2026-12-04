const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const sqlite3 = require("sqlite3");
const { afterEach, test } = require("node:test");
const { closeDatabases, initializeDatabases, SQLiteDB } = require("../lib/sqlite_db");

const temporaryRoots = [];

const makeRoot = async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "cyopn-relational-db-"));
    temporaryRoots.push(root);
    return root;
};

const openDatabase = (filePath) =>
    new Promise((resolve, reject) => {
        const database = new sqlite3.Database(filePath, (error) => {
            if (error) reject(error);
            else resolve(database);
        });
    });

const query = (database, statement, params = []) =>
    new Promise((resolve, reject) => {
        database.get(statement, params, (error, row) => {
            if (error) reject(error);
            else resolve(row);
        });
    });

afterEach(async () => {
    await closeDatabases();
    await Promise.all(temporaryRoots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

test("stores access records and membership as relational columns", async () => {
    const root = await makeRoot();
    const accessDir = path.join(root, "db", "access");
    await fs.mkdir(accessDir, { recursive: true });
    await fs.writeFile(path.join(accessDir, "block_0001.json"), JSON.stringify({
        config: {
            authorizationMode: "whitelist",
            blacklistGroups: ["blocked-group"],
            blacklistUsers: [],
            commands: { rank: false },
        },
        groups: { group1: { id: "group1", name: "Test", enabled: true, blockedUsers: ["user1"] } },
        users: { user1: { id: "user1", name: "Ada", groupIds: ["group1"], authorizationStatus: "approved" } },
    }));

    const database = new SQLiteDB("access", { dir: root });
    assert.equal((await database.get("users.user1")).name, "Ada");
    assert.deepEqual((await database.get("groups.group1")).blockedUsers, ["user1"]);
    assert.equal(await database.get("config.commands.rank"), false);
    await database.set("groups.group2", { id: "group2", name: "Second", blockedUsers: [] });
    await database.set("users.user1", {
        id: "user1",
        name: "Ada",
        groupIds: ["group1", "group2"],
        authorizationStatus: "approved",
    });

    const raw = await openDatabase(path.join(root, "db", "bot.sqlite"));
    try {
        assert.deepEqual(
            await query(raw, "SELECT name, authorization_status FROM access_users WHERE id = 'user1'"),
            { name: "Ada", authorization_status: "approved" },
        );
        assert.equal((await query(raw, "SELECT COUNT(*) AS count FROM access_user_groups WHERE user_id = 'user1'")).count, 2);
        assert.equal((await new Promise((resolve, reject) => raw.all(
            "PRAGMA foreign_key_list(access_user_groups)",
            (error, rows) => error ? reject(error) : resolve(rows),
        ))).length, 2);
        assert.equal(
            (await query(raw, "SELECT name FROM sqlite_master WHERE type='table' AND name='json_children'")),
            undefined,
        );
    } finally {
        await new Promise((resolve, reject) => raw.close((error) => error ? reject(error) : resolve()));
    }
});

test("updates and filters relational metrics", async () => {
    const root = await makeRoot();
    const metrics = new SQLiteDB("metrics", { dir: root });
    await metrics.update("messages.2026-12-03", { $inc: { total: 3, groups: 2, direct: 1 } });
    await metrics.update("messageGroups.2026-12-03.group1", { $inc: { total: 2 } });
    await metrics.update("commands.2026-12-03.rank", { $inc: { total: 1 } });
    await metrics.update("commandGroups.2026-12-03.group1.rank", { $inc: { total: 1 } });

    assert.deepEqual(await metrics.get("commands.2026-12-03"), { rank: { total: 1 } });
    assert.deepEqual(await metrics.get("commandGroups.2026-12-03.group1"), { rank: { total: 1 } });
    assert.deepEqual(await metrics.getMetrics({ from: "2026-12-03", groupId: "group1" }), {
        messages: { "2026-12-03": { total: 2, groups: 2, direct: 0 } },
        commands: { "2026-12-03": { rank: { total: 1 } } },
    });
});

test("converts the previous SQLite JSON tables and removes them", async () => {
    const root = await makeRoot();
    const dbDir = path.join(root, "db");
    await fs.mkdir(path.join(dbDir, "level"), { recursive: true });
    const legacy = await openDatabase(path.join(dbDir, "bot.sqlite"));
    try {
        await new Promise((resolve, reject) => legacy.exec(`
            CREATE TABLE json_migrations (collection TEXT PRIMARY KEY, imported_at TEXT NOT NULL);
            CREATE TABLE json_roots (collection TEXT NOT NULL, root_key TEXT NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY(collection, root_key));
            CREATE TABLE json_children (collection TEXT NOT NULL, root_key TEXT NOT NULL, child_key TEXT NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY(collection, root_key, child_key));
            INSERT INTO json_migrations VALUES ('level', '2026-01-01');
            INSERT INTO json_children VALUES ('level', 'group1', 'user1', '{\"xp\":42,\"level\":3}');
        `, (error) => error ? reject(error) : resolve()));
    } finally {
        await new Promise((resolve, reject) => legacy.close((error) => error ? reject(error) : resolve()));
    }

    const levels = new SQLiteDB("level", { dir: root });
    await initializeDatabases();
    assert.deepEqual(await levels.get("group1.user1"), { xp: 42, level: 3 });
    const migrated = await openDatabase(path.join(dbDir, "bot.sqlite"));
    try {
        assert.deepEqual(
            await query(migrated, "SELECT xp, level FROM level_progress WHERE group_id = 'group1' AND user_id = 'user1'"),
            { xp: 42, level: 3 },
        );
        assert.equal(
            (await query(migrated, "SELECT name FROM sqlite_master WHERE type='table' AND name='json_roots'")),
            undefined,
        );
    } finally {
        await new Promise((resolve, reject) => migrated.close((error) => error ? reject(error) : resolve()));
    }
});
