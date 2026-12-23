import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { requireDatabaseUrl } from "../config/env.ts";
import * as schema from "./schema.ts";

export type Database = PostgresJsDatabase<typeof schema>;

let sqlClient: Sql | null = null;
let dbInstance: Database | null = null;

export function getSqlClient(): Sql {
  if (!sqlClient) {
    sqlClient = postgres(requireDatabaseUrl(), {
      max: 10,
      idle_timeout: 60,
      connect_timeout: 30,
      max_lifetime: 60 * 5,
      prepare: false,
      onnotice: () => {},
    });
  }
  return sqlClient;
}

export function getDb(): Database {
  if (!dbInstance) {
    dbInstance = drizzle(getSqlClient(), { schema });
  }
  return dbInstance;
}

export async function closeDb(): Promise<void> {
  if (sqlClient) {
    await sqlClient.end();
    sqlClient = null;
    dbInstance = null;
  }
}
