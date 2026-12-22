import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { closeDb, getSqlClient } from "./index.ts";

export async function runMigrations(): Promise<void> {
  const migrationPath = resolve(import.meta.dir, "../../drizzle/0000_initial.sql");
  const sqlContent = await readFile(migrationPath, "utf8");
  const client = getSqlClient();

  await client.unsafe(sqlContent);
}

if (import.meta.main) {
  runMigrations()
    .then(async () => {
      console.log("Database migrations applied successfully.");
      await closeDb();
    })
    .catch(async (error: unknown) => {
      console.error("Failed to apply database migrations:", error);
      await closeDb();
      process.exit(1);
    });
}
