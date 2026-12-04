const fs = require("node:fs/promises");
const path = require("node:path");
const sqlite3 = require("sqlite3");
const { closeDatabases, initializeDatabases, SQLiteDB } = require("../lib/sqlite_db");

const projectRoot = process.cwd();
const dbRoot = path.join(projectRoot, "db");
const sqlitePath = path.join(dbRoot, "bot.sqlite");

const openDatabase = (filePath) =>
    new Promise((resolve, reject) => {
        const database = new sqlite3.Database(filePath, (error) => {
            if (error) reject(error);
            else resolve(database);
        });
    });

const queryMigrationStatus = async (filePath) => {
    const database = await openDatabase(filePath);
    try {
        const collections = await new Promise((resolve, reject) => {
            database.all(
                "SELECT collection FROM collection_migrations ORDER BY collection",
                (error, rows) => error ? reject(error) : resolve(rows),
            );
        });
        const tableCounts = {
            access: "access_groups + access_users + access_lists + access_commands",
            groups: "group_settings",
            level: "level_progress",
            afk: "afk_status",
            metrics: "message_metrics + message_group_metrics + command_metrics + command_group_metrics",
            error: "error_events",
            suggest: "suggestions",
            admin_audit: "admin_audit",
        };
        const rows = [];
        for (const { collection } of collections) {
            const tables = tableCounts[collection];
            let records = 0;
            if (tables) {
                for (const table of tables.split(" + ")) {
                    const count = await new Promise((resolve, reject) => {
                        database.get(`SELECT COUNT(*) AS count FROM ${table}`, (error, row) => {
                            if (error) reject(error);
                            else resolve(row.count);
                        });
                    });
                    records += count;
                }
            }
            rows.push({ collection, records });
        }
        const legacyTables = await new Promise((resolve, reject) => {
            database.all(
                "SELECT name FROM sqlite_master WHERE type='table' AND name IN ('json_roots', 'json_children', 'json_migrations')",
                (error, rows) => error ? reject(error) : resolve(rows),
            );
        });
        if (legacyTables.length) throw new Error("La base conserva tablas SQLite antiguas con value_json.");
        return rows;
    } finally {
        await new Promise((resolve, reject) => {
            database.close((error) => {
                if (error) reject(error);
                else resolve();
            });
        });
    }
};

const main = async () => {
    if (!process.argv.includes("--confirm-stopped")) {
        throw new Error(
            "Detén el bot y vuelve a ejecutar con --confirm-stopped para evitar importar datos mientras cambian.",
        );
    }

    let entries;
    try {
        entries = await fs.readdir(dbRoot, { withFileTypes: true });
    } catch (error) {
        if (error.code === "ENOENT") {
            throw new Error(`No se encontró la carpeta de datos: ${dbRoot}`);
        }
        throw error;
    }

    const collections = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name);
    if (collections.length === 0) {
        throw new Error(`No se encontraron colecciones JSON para importar en ${dbRoot}`);
    }

    for (const collection of collections) {
        new SQLiteDB(collection, { dir: projectRoot, flushInterval: 200 });
    }

    await initializeDatabases();
    await closeDatabases();

    const migrationStatus = await queryMigrationStatus(sqlitePath);
    const migratedCollections = new Set(migrationStatus.map((row) => row.collection));
    const missingCollections = collections.filter((collection) => !migratedCollections.has(collection));
    if (missingCollections.length > 0) {
        throw new Error(`No se completó la migración de: ${missingCollections.join(", ")}`);
    }

    console.log(`Migración SQLite verificada en ${sqlitePath}`);
    for (const collection of collections) {
        const row = migrationStatus.find((status) => status.collection === collection);
        console.log(`- ${collection}: ${row.records} registros`);
    }
    console.log("Las tablas antiguas con value_json se retiraron y los archivos JSON originales se conservaron.");
};

main().catch(async (error) => {
    console.error("Falló la migración a SQLite:", error);
    try {
        await closeDatabases();
    } catch (closeError) {
        console.error("No se pudo cerrar SQLite limpiamente:", closeError);
    }
    process.exitCode = 1;
});
