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
        return await new Promise((resolve, reject) => {
            database.all(
                `SELECT migrations.collection,
                    (SELECT COUNT(*) FROM json_roots WHERE collection = migrations.collection) +
                    (SELECT COUNT(*) FROM json_children WHERE collection = migrations.collection) AS records
                FROM json_migrations AS migrations
                ORDER BY migrations.collection`,
                (error, rows) => {
                    if (error) reject(error);
                    else resolve(rows);
                },
            );
        });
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
    console.log("Los archivos JSON originales se conservaron.");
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
