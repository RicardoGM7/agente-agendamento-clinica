import { closeDb, getDb } from "./index.ts";
import { professionals, services, workingHours } from "./schema.ts";

// Fixed UUIDs keep the seed 100% idempotent and predictable for tests/evals.
// All clinic data below is strictly fictional (LGPD).
export const SEED_IDS = {
  clinicName: "Clínica Horizonte Saúde",
  professionals: {
    camila: "11111111-1111-4111-8111-111111111111",
    rafael: "22222222-2222-4222-8222-222222222222",
  },
  services: {
    consultaPadrao: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    consultaCompleta: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  },
} as const;

export async function seedDatabase(): Promise<void> {
  const db = getDb();

  await db
    .insert(professionals)
    .values([
      {
        id: SEED_IDS.professionals.camila,
        name: "Dra. Camila Nogueira",
        specialty: "Clínica Geral",
        bufferMin: 10,
      },
      {
        id: SEED_IDS.professionals.rafael,
        name: "Dr. Rafael Tavares",
        specialty: "Dermatologia",
        bufferMin: 10,
      },
    ])
    .onConflictDoNothing();

  await db
    .insert(services)
    .values([
      {
        id: SEED_IDS.services.consultaPadrao,
        name: "Consulta Padrão",
        durationMin: 30,
      },
      {
        id: SEED_IDS.services.consultaCompleta,
        name: "Consulta Completa",
        durationMin: 50,
      },
    ])
    .onConflictDoNothing();

  // Monday (1) to Friday (5): 08:00-12:00 and 13:00-18:00 (lunch break 12:00-13:00).
  // Saturday (6) and Sunday (0): closed (no working_hours rows).
  const weekdays = [1, 2, 3, 4, 5] as const;
  const blocks = [
    { startTime: "08:00", endTime: "12:00" },
    { startTime: "13:00", endTime: "18:00" },
  ] as const;

  const professionalIds = [
    SEED_IDS.professionals.camila,
    SEED_IDS.professionals.rafael,
  ] as const;

  const workingHoursRows = professionalIds.flatMap((professionalId) =>
    weekdays.flatMap((weekday) =>
      blocks.map((block) => ({
        professionalId,
        weekday,
        startTime: block.startTime,
        endTime: block.endTime,
      })),
    ),
  );

  await db
    .insert(workingHours)
    .values(workingHoursRows)
    .onConflictDoNothing();
}

if (import.meta.main) {
  seedDatabase()
    .then(async () => {
      console.log(`Seed completed for ${SEED_IDS.clinicName} (idempotent).`);
      await closeDb();
    })
    .catch(async (error: unknown) => {
      console.error("Failed to seed database:", error);
      await closeDb();
      process.exit(1);
    });
}
