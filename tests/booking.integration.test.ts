import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { inArray } from "drizzle-orm";
import { closeDb, getDb } from "../src/db/index.ts";
import { runMigrations } from "../src/db/migrate.ts";
import { appointments } from "../src/db/schema.ts";
import { SEED_IDS, seedDatabase } from "../src/db/seed.ts";
import {
  ConflictError,
  ForbiddenError,
  HoldExpiredError,
  ValidationError,
} from "../src/domain/errors.ts";
import { parseClinicDateTime } from "../src/domain/time.ts";
import { BookingService } from "../src/services/booking.service.ts";

// Wednesday 2027-01-13 in America/Sao_Paulo (-03:00)
const TEST_DATE = "2027-01-13";
const NOW_BEFORE_TEST_DAY = parseClinicDateTime("2027-01-12", "10:00");

// Strictly fictional test phones (LGPD)
const PATIENT_A = { name: "Paciente Teste A", phone: "+5579900001001" };
const PATIENT_B = { name: "Paciente Teste B", phone: "+5579900001002" };
const TEST_PHONES = [PATIENT_A.phone, PATIENT_B.phone];

describe("BookingService — integração PostgreSQL (hold, idempotência, concorrência)", () => {
  const db = getDb();
  const bookingService = new BookingService(db, 5);

  beforeAll(async () => {
    await runMigrations();
    await seedDatabase();
  }, 20_000);

  beforeEach(async () => {
    await db
      .delete(appointments)
      .where(inArray(appointments.patientPhone, TEST_PHONES));
  }, 15_000);

  afterAll(async () => {
    await db
      .delete(appointments)
      .where(inArray(appointments.patientPhone, TEST_PHONES));
    await closeDb();
  }, 15_000);

  test("concorrência real: 2 pedidos simultâneos no mesmo horário — apenas 1 vence e 1 recebe ConflictError", async () => {
    const targetSlot = parseClinicDateTime(TEST_DATE, "09:00");

    const results = await Promise.allSettled([
      bookingService.createHold({
        professionalId: SEED_IDS.professionals.camila,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: PATIENT_A.name,
        patientPhone: PATIENT_A.phone,
        startsAt: targetSlot,
        now: NOW_BEFORE_TEST_DAY,
      }),
      bookingService.createHold({
        professionalId: SEED_IDS.professionals.camila,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: PATIENT_B.name,
        patientPhone: PATIENT_B.phone,
        startsAt: targetSlot,
        now: NOW_BEFORE_TEST_DAY,
      }),
    ]);

    const fulfilled = results.filter((r) => r.status === "fulfilled");
    const rejected = results.filter((r) => r.status === "rejected");

    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.reason).toBeInstanceOf(ConflictError);
  });

  test("idempotência: retry de confirmação com a mesma idempotencyKey não duplica o agendamento", async () => {
    const hold = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "10:00"),
      currentTurn: 1,
      now: NOW_BEFORE_TEST_DAY,
    });

    const idempotencyKey = `confirm-${hold.appointmentId}-retry-test`;

    const first = await bookingService.confirmHold({
      holdId: hold.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey,
      currentTurn: 2,
      now: parseClinicDateTime("2027-01-12", "10:01"),
    });

    const second = await bookingService.confirmHold({
      holdId: hold.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey,
      currentTurn: 2,
      now: parseClinicDateTime("2027-01-12", "10:02"),
    });

    expect(first.idempotentReplay).toBe(false);
    expect(second.idempotentReplay).toBe(true);
    expect(second.booking.appointmentId).toBe(first.booking.appointmentId);
    expect(second.booking.status).toBe("confirmed");

    const list = await bookingService.listPatientAppointments(
      PATIENT_A.phone,
      NOW_BEFORE_TEST_DAY,
    );
    expect(list).toHaveLength(1);
  });

  test("guardrail de 2 turnos: não permite confirmar hold no mesmo turno em que foi criado", async () => {
    const hold = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "11:00"),
      currentTurn: 3,
      now: NOW_BEFORE_TEST_DAY,
    });

    await expect(
      bookingService.confirmHold({
        holdId: hold.appointmentId,
        patientPhone: PATIENT_A.phone,
        idempotencyKey: `same-turn-${hold.appointmentId}`,
        currentTurn: 3,
        now: parseClinicDateTime("2027-01-12", "10:01"),
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("hold expirado não confirma e libera o horário para outro paciente", async () => {
    const targetSlot = parseClinicDateTime(TEST_DATE, "14:00");
    const createdAt = parseClinicDateTime("2027-01-12", "10:00");
    const afterExpiry = parseClinicDateTime("2027-01-12", "10:06"); // > 5 min TTL

    const hold = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: targetSlot,
      now: createdAt,
    });

    await expect(
      bookingService.confirmHold({
        holdId: hold.appointmentId,
        patientPhone: PATIENT_A.phone,
        idempotencyKey: `expired-${hold.appointmentId}`,
        now: afterExpiry,
      }),
    ).rejects.toBeInstanceOf(HoldExpiredError);

    // Another patient can now book the freed slot
    const newHold = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_B.name,
      patientPhone: PATIENT_B.phone,
      startsAt: targetSlot,
      now: afterExpiry,
    });
    expect(newHold.status).toBe("held");
  });

  test("cancelar libera o horário imediatamente", async () => {
    const targetSlot = parseClinicDateTime(TEST_DATE, "15:00");

    const hold = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.rafael,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: targetSlot,
      now: NOW_BEFORE_TEST_DAY,
    });

    await bookingService.confirmHold({
      holdId: hold.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey: `cancel-test-${hold.appointmentId}`,
      now: parseClinicDateTime("2027-01-12", "10:01"),
    });

    // Slot is occupied before cancellation
    await expect(
      bookingService.createHold({
        professionalId: SEED_IDS.professionals.rafael,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: PATIENT_B.name,
        patientPhone: PATIENT_B.phone,
        startsAt: targetSlot,
        now: parseClinicDateTime("2027-01-12", "10:02"),
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // Patient A cancels
    const cancelled = await bookingService.cancelAppointment({
      appointmentId: hold.appointmentId,
      patientPhone: PATIENT_A.phone,
      now: parseClinicDateTime("2027-01-12", "10:03"),
    });
    expect(cancelled.status).toBe("cancelled");

    // Slot is now free for Patient B
    const holdB = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.rafael,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_B.name,
      patientPhone: PATIENT_B.phone,
      startsAt: targetSlot,
      now: parseClinicDateTime("2027-01-12", "10:04"),
    });
    expect(holdB.status).toBe("held");
  }, 15_000);

  test("remarcar para horário ocupado falha sem perder o agendamento original, e remarcar para horário livre funciona", async () => {
    const slot14 = parseClinicDateTime(TEST_DATE, "14:00");
    const slot15 = parseClinicDateTime(TEST_DATE, "15:00");
    const slot16 = parseClinicDateTime(TEST_DATE, "16:00");

    const holdA = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.rafael,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: slot14,
      now: NOW_BEFORE_TEST_DAY,
    });
    await bookingService.confirmHold({
      holdId: holdA.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey: `resched-a-${holdA.appointmentId}`,
      now: parseClinicDateTime("2027-01-12", "10:01"),
    });

    const holdB = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.rafael,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_B.name,
      patientPhone: PATIENT_B.phone,
      startsAt: slot15,
      now: NOW_BEFORE_TEST_DAY,
    });
    await bookingService.confirmHold({
      holdId: holdB.appointmentId,
      patientPhone: PATIENT_B.phone,
      idempotencyKey: `resched-b-${holdB.appointmentId}`,
      now: parseClinicDateTime("2027-01-12", "10:01"),
    });

    // Patient A tries to move 14:00 -> 15:00 (occupied by B)
    await expect(
      bookingService.rescheduleAppointment({
        appointmentId: holdA.appointmentId,
        patientPhone: PATIENT_A.phone,
        newStartsAt: slot15,
        now: parseClinicDateTime("2027-01-12", "10:02"),
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    // Original appointment at 14:00 MUST remain intact and confirmed
    const afterFailedReschedule = await bookingService.listPatientAppointments(
      PATIENT_A.phone,
      NOW_BEFORE_TEST_DAY,
    );
    expect(afterFailedReschedule).toHaveLength(1);
    expect(afterFailedReschedule[0]?.startsAt).toContain("14:00:00");

    // Moving 14:00 -> 16:00 (free) succeeds
    const moved = await bookingService.rescheduleAppointment({
      appointmentId: holdA.appointmentId,
      patientPhone: PATIENT_A.phone,
      newStartsAt: slot16,
      now: parseClinicDateTime("2027-01-12", "10:03"),
    });
    expect(moved.startsAt).toContain("16:00:00");
    expect(moved.status).toBe("confirmed");
  }, 15_000);

  test("isolamento de paciente: paciente B não consegue confirmar, cancelar nem remarcar consulta do paciente A", async () => {
    const holdA = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "16:00"),
      now: NOW_BEFORE_TEST_DAY,
    });

    // B cannot confirm A's hold
    await expect(
      bookingService.confirmHold({
        holdId: holdA.appointmentId,
        patientPhone: PATIENT_B.phone,
        idempotencyKey: `hijack-confirm-${holdA.appointmentId}`,
        now: parseClinicDateTime("2027-01-12", "10:01"),
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // A confirms normally
    await bookingService.confirmHold({
      holdId: holdA.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey: `legit-confirm-${holdA.appointmentId}`,
      now: parseClinicDateTime("2027-01-12", "10:01"),
    });

    // B cannot cancel A's appointment
    await expect(
      bookingService.cancelAppointment({
        appointmentId: holdA.appointmentId,
        patientPhone: PATIENT_B.phone,
        now: parseClinicDateTime("2027-01-12", "10:02"),
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);

    // B cannot reschedule A's appointment
    await expect(
      bookingService.rescheduleAppointment({
        appointmentId: holdA.appointmentId,
        patientPhone: PATIENT_B.phone,
        newStartsAt: parseClinicDateTime(TEST_DATE, "17:00"),
        now: parseClinicDateTime("2027-01-12", "10:02"),
      }),
    ).rejects.toBeInstanceOf(ForbiddenError);
  });

  test("backend rejeita horário fora da grade de slots (ex: 09:17), mesmo dentro do expediente", async () => {
    await expect(
      bookingService.createHold({
        professionalId: SEED_IDS.professionals.camila,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: PATIENT_A.name,
        patientPhone: PATIENT_A.phone,
        startsAt: parseClinicDateTime(TEST_DATE, "09:17"),
        now: NOW_BEFORE_TEST_DAY,
      }),
    ).rejects.toBeInstanceOf(ValidationError);
  });

  test("paciente não pode ter duas consultas sobrepostas com profissionais diferentes", async () => {
    const hold = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "09:00"),
      now: NOW_BEFORE_TEST_DAY,
    });
    await bookingService.confirmHold({
      holdId: hold.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey: `overlap-${hold.appointmentId}`,
      now: parseClinicDateTime("2027-01-12", "10:01"),
    });

    await expect(
      bookingService.createHold({
        professionalId: SEED_IDS.professionals.rafael,
        serviceId: SEED_IDS.services.consultaPadrao,
        patientName: PATIENT_A.name,
        patientPhone: PATIENT_A.phone,
        startsAt: parseClinicDateTime(TEST_DATE, "09:00"),
        now: parseClinicDateTime("2027-01-12", "10:02"),
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test("chave de idempotência reutilizada para outra reserva é rejeitada (não devolve a reserva antiga)", async () => {
    const hold1 = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "10:00"),
      now: NOW_BEFORE_TEST_DAY,
    });
    const hold2 = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.camila,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "11:00"),
      now: NOW_BEFORE_TEST_DAY,
    });

    const sharedKey = `shared-key-${hold1.appointmentId}`;
    await bookingService.confirmHold({
      holdId: hold1.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey: sharedKey,
      now: parseClinicDateTime("2027-01-12", "10:01"),
    });

    await expect(
      bookingService.confirmHold({
        holdId: hold2.appointmentId,
        patientPhone: PATIENT_A.phone,
        idempotencyKey: sharedKey,
        now: parseClinicDateTime("2027-01-12", "10:02"),
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });

  test("não permite cancelar nem remarcar consulta que já aconteceu", async () => {
    const hold = await bookingService.createHold({
      professionalId: SEED_IDS.professionals.rafael,
      serviceId: SEED_IDS.services.consultaPadrao,
      patientName: PATIENT_A.name,
      patientPhone: PATIENT_A.phone,
      startsAt: parseClinicDateTime(TEST_DATE, "09:00"),
      now: NOW_BEFORE_TEST_DAY,
    });
    await bookingService.confirmHold({
      holdId: hold.appointmentId,
      patientPhone: PATIENT_A.phone,
      idempotencyKey: `past-${hold.appointmentId}`,
      now: parseClinicDateTime("2027-01-12", "10:01"),
    });

    const afterAppointment = parseClinicDateTime(TEST_DATE, "10:00");

    await expect(
      bookingService.cancelAppointment({
        appointmentId: hold.appointmentId,
        patientPhone: PATIENT_A.phone,
        now: afterAppointment,
      }),
    ).rejects.toBeInstanceOf(ConflictError);

    await expect(
      bookingService.rescheduleAppointment({
        appointmentId: hold.appointmentId,
        patientPhone: PATIENT_A.phone,
        newStartsAt: parseClinicDateTime("2027-01-14", "09:00"),
        now: afterAppointment,
      }),
    ).rejects.toBeInstanceOf(ConflictError);
  });
});
