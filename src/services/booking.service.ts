import { and, asc, eq, gt, lte, sql } from "drizzle-orm";
import type { Database } from "../db/index.ts";
import {
  appointments,
  idempotencyKeys,
  professionals,
  services,
  workingHours,
  type Appointment,
} from "../db/schema.ts";
import { fitsInsideWorkingBlocks } from "../domain/availability.ts";
import {
  ConflictError,
  ForbiddenError,
  HoldExpiredError,
  NotFoundError,
  ValidationError,
} from "../domain/errors.ts";
import {
  addMinutes,
  formatClinicDisplay,
  formatClinicIso,
  getClinicWeekday,
  toClinicDateString,
} from "../domain/time.ts";

type DbTransaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

function getPgErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") {
    return undefined;
  }
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string") {
    return direct;
  }
  const cause = (error as { cause?: unknown }).cause;
  if (cause && typeof cause === "object") {
    const causeCode = (cause as { code?: unknown }).code;
    if (typeof causeCode === "string") {
      return causeCode;
    }
  }
  return undefined;
}

function isExclusionViolation(error: unknown): boolean {
  return getPgErrorCode(error) === "23P01";
}

function isUniqueViolation(error: unknown): boolean {
  return getPgErrorCode(error) === "23505";
}

export interface BookingSummary {
  appointmentId: string;
  status: Appointment["status"];
  professionalId: string;
  professionalName: string;
  serviceId: string;
  serviceName: string;
  durationMin: number;
  patientName: string;
  startsAt: string;
  endsAt: string;
  display: string;
  holdExpiresAt: string | null;
}

export interface CreateHoldInput {
  professionalId: string;
  serviceId: string;
  patientName: string;
  patientPhone: string;
  startsAt: Date;
  conversationId?: string;
  currentTurn?: number;
  holdTtlMinutes?: number;
  now?: Date;
}

export interface ConfirmHoldInput {
  holdId: string;
  patientPhone: string;
  idempotencyKey: string;
  currentTurn?: number;
  now?: Date;
}

export interface ConfirmHoldResult {
  booking: BookingSummary;
  idempotentReplay: boolean;
}

export interface CancelAppointmentInput {
  appointmentId: string;
  patientPhone: string;
  now?: Date;
}

export interface RescheduleAppointmentInput {
  appointmentId: string;
  patientPhone: string;
  newStartsAt: Date;
  now?: Date;
}

export class BookingService {
  constructor(
    private readonly db: Database,
    private readonly defaultHoldTtlMinutes = 5,
  ) {}

  private async lockProfessionalAndExpireHolds(
    tx: DbTransaction,
    professionalId: string,
    now: Date,
  ): Promise<void> {
    // Transaction-scoped advisory lock serializes writes for the same professional
    // while expired holds are cleaned up before checking/writing intervals.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${professionalId}))`);

    await tx
      .update(appointments)
      .set({ status: "expired", updatedAt: now })
      .where(
        and(
          eq(appointments.professionalId, professionalId),
          eq(appointments.status, "held"),
          lte(appointments.holdExpiresAt, now),
        ),
      );
  }

  private toSummary(
    appt: Appointment,
    professionalName: string,
    serviceName: string,
    durationMin: number,
  ): BookingSummary {
    return {
      appointmentId: appt.id,
      status: appt.status,
      professionalId: appt.professionalId,
      professionalName,
      serviceId: appt.serviceId,
      serviceName,
      durationMin,
      patientName: appt.patientName,
      startsAt: formatClinicIso(appt.startsAt),
      endsAt: formatClinicIso(appt.endsAt),
      display: formatClinicDisplay(appt.startsAt),
      holdExpiresAt: appt.holdExpiresAt ? formatClinicIso(appt.holdExpiresAt) : null,
    };
  }

  async createHold(input: CreateHoldInput): Promise<BookingSummary> {
    const now = input.now ?? new Date();
    const ttlMinutes = input.holdTtlMinutes ?? this.defaultHoldTtlMinutes;

    if (Number.isNaN(input.startsAt.getTime())) {
      throw new ValidationError("Data/horário de início inválido.");
    }
    if (input.startsAt.getTime() <= now.getTime()) {
      throw new ValidationError("Não é possível agendar em um horário no passado.");
    }

    return this.db.transaction(async (tx) => {
      const [professional] = await tx
        .select()
        .from(professionals)
        .where(eq(professionals.id, input.professionalId))
        .limit(1);

      if (!professional) {
        throw new NotFoundError("Profissional não encontrado.");
      }

      const [service] = await tx
        .select()
        .from(services)
        .where(eq(services.id, input.serviceId))
        .limit(1);

      if (!service) {
        throw new NotFoundError("Serviço não encontrado.");
      }

      await this.lockProfessionalAndExpireHolds(tx, professional.id, now);

      const dateStr = toClinicDateString(input.startsAt);
      const weekday = getClinicWeekday(dateStr);
      const dayBlocks = await tx
        .select({
          startTime: workingHours.startTime,
          endTime: workingHours.endTime,
        })
        .from(workingHours)
        .where(
          and(
            eq(workingHours.professionalId, professional.id),
            eq(workingHours.weekday, weekday),
          ),
        );

      if (!fitsInsideWorkingBlocks(input.startsAt, service.durationMin, dayBlocks)) {
        throw new ValidationError(
          "Horário fora do expediente ou durante a pausa de almoço.",
        );
      }

      const endsAt = addMinutes(input.startsAt, service.durationMin);
      const blockedEndsAt = addMinutes(endsAt, professional.bufferMin);
      const holdExpiresAt = addMinutes(now, ttlMinutes);

      try {
        const [created] = await tx
          .insert(appointments)
          .values({
            professionalId: professional.id,
            serviceId: service.id,
            conversationId: input.conversationId ?? null,
            createdInTurn: input.currentTurn ?? null,
            patientName: input.patientName,
            patientPhone: input.patientPhone,
            startsAt: input.startsAt,
            endsAt,
            blockedEndsAt,
            status: "held",
            holdExpiresAt,
            createdAt: now,
            updatedAt: now,
          })
          .returning();

        if (!created) {
          throw new Error("Failed to insert appointment hold.");
        }

        return this.toSummary(
          created,
          professional.name,
          service.name,
          service.durationMin,
        );
      } catch (error) {
        if (isExclusionViolation(error)) {
          throw new ConflictError(
            "Este horário já está ocupado ou em reserva temporária para este profissional.",
          );
        }
        throw error;
      }
    });
  }

  async confirmHold(input: ConfirmHoldInput): Promise<ConfirmHoldResult> {
    const now = input.now ?? new Date();

    if (!input.idempotencyKey.trim()) {
      throw new ValidationError("idempotencyKey é obrigatório para confirmar.");
    }

    return this.db.transaction(async (tx) => {
      // 1. Check idempotency key first so retries never duplicate or fail.
      const [existingKey] = await tx
        .select()
        .from(idempotencyKeys)
        .where(eq(idempotencyKeys.key, input.idempotencyKey))
        .limit(1);

      if (existingKey) {
        const replay = await this.loadSummaryById(tx, existingKey.appointmentId);
        if (!replay) {
          throw new NotFoundError(
            "Agendamento associado à chave de idempotência não encontrado.",
          );
        }
        if (replay.patientPhone !== input.patientPhone) {
          throw new ForbiddenError(
            "Você não tem permissão para acessar esta confirmação.",
          );
        }
        return { booking: replay.summary, idempotentReplay: true };
      }

      // 2. Load the hold and verify patient ownership before acquiring lock.
      const [initialHold] = await tx
        .select()
        .from(appointments)
        .where(eq(appointments.id, input.holdId))
        .limit(1);

      if (!initialHold) {
        throw new NotFoundError("Reserva temporária não encontrada.");
      }

      if (initialHold.patientPhone !== input.patientPhone) {
        throw new ForbiddenError("Você só pode confirmar suas próprias reservas.");
      }

      await this.lockProfessionalAndExpireHolds(tx, initialHold.professionalId, now);

      // 3. Re-read after lock + expiration sweep to ensure fresh state.
      const [hold] = await tx
        .select()
        .from(appointments)
        .where(eq(appointments.id, input.holdId))
        .limit(1);

      if (!hold) {
        throw new NotFoundError("Reserva temporária não encontrada.");
      }

      if (hold.status === "expired") {
        throw new HoldExpiredError();
      }
      if (hold.status === "cancelled") {
        throw new ConflictError("Esta reserva foi cancelada e não pode ser confirmada.");
      }
      if (hold.status === "confirmed") {
        throw new ConflictError("Esta reserva já foi confirmada anteriormente.");
      }

      // Guardrail in code: when called from a conversation, a hold cannot be
      // confirmed in the exact same turn it was created (requires explicit user reply).
      if (
        input.currentTurn !== undefined &&
        hold.createdInTurn !== null &&
        input.currentTurn <= hold.createdInTurn
      ) {
        throw new ValidationError(
          "A confirmação definitiva exige resposta explícita do paciente após ver o resumo.",
        );
      }

      if (hold.startsAt.getTime() <= now.getTime()) {
        await tx
          .update(appointments)
          .set({ status: "expired", updatedAt: now })
          .where(eq(appointments.id, hold.id));
        throw new HoldExpiredError("O horário desta reserva já passou.");
      }

      try {
        const [confirmed] = await tx
          .update(appointments)
          .set({
            status: "confirmed",
            holdExpiresAt: null,
            updatedAt: now,
          })
          .where(eq(appointments.id, hold.id))
          .returning();

        if (!confirmed) {
          throw new Error("Failed to confirm appointment hold.");
        }

        await tx.insert(idempotencyKeys).values({
          key: input.idempotencyKey,
          appointmentId: confirmed.id,
          createdAt: now,
        });

        const loaded = await this.loadSummaryById(tx, confirmed.id);
        if (!loaded) {
          throw new Error("Failed to load confirmed appointment summary.");
        }

        return { booking: loaded.summary, idempotentReplay: false };
      } catch (error) {
        if (isExclusionViolation(error)) {
          throw new ConflictError(
            "Conflito detectado ao confirmar o agendamento. Escolha outro horário.",
          );
        }
        if (isUniqueViolation(error)) {
          const [keyRow] = await tx
            .select()
            .from(idempotencyKeys)
            .where(eq(idempotencyKeys.key, input.idempotencyKey))
            .limit(1);
          if (keyRow) {
            const loaded = await this.loadSummaryById(tx, keyRow.appointmentId);
            if (loaded && loaded.patientPhone === input.patientPhone) {
              return { booking: loaded.summary, idempotentReplay: true };
            }
          }
        }
        throw error;
      }
    });
  }

  async listPatientAppointments(
    patientPhone: string,
    now = new Date(),
  ): Promise<BookingSummary[]> {
    const rows = await this.db
      .select({
        appointment: appointments,
        professionalName: professionals.name,
        serviceName: services.name,
        durationMin: services.durationMin,
      })
      .from(appointments)
      .innerJoin(professionals, eq(appointments.professionalId, professionals.id))
      .innerJoin(services, eq(appointments.serviceId, services.id))
      .where(
        and(
          eq(appointments.patientPhone, patientPhone),
          eq(appointments.status, "confirmed"),
          gt(appointments.startsAt, now),
        ),
      )
      .orderBy(asc(appointments.startsAt));

    return rows.map((row) =>
      this.toSummary(
        row.appointment,
        row.professionalName,
        row.serviceName,
        row.durationMin,
      ),
    );
  }

  async cancelAppointment(input: CancelAppointmentInput): Promise<BookingSummary> {
    const now = input.now ?? new Date();

    return this.db.transaction(async (tx) => {
      const [appt] = await tx
        .select()
        .from(appointments)
        .where(eq(appointments.id, input.appointmentId))
        .limit(1);

      if (!appt) {
        throw new NotFoundError("Consulta não encontrada.");
      }

      if (appt.patientPhone !== input.patientPhone) {
        throw new ForbiddenError("Você só pode cancelar suas próprias consultas.");
      }

      if (appt.status === "cancelled") {
        throw new ConflictError("Esta consulta já foi cancelada.");
      }
      if (appt.status === "expired") {
        throw new ConflictError("Esta reserva já expirou.");
      }

      await this.lockProfessionalAndExpireHolds(tx, appt.professionalId, now);

      await tx
        .update(appointments)
        .set({ status: "cancelled", updatedAt: now })
        .where(eq(appointments.id, appt.id));

      const loaded = await this.loadSummaryById(tx, appt.id);
      if (!loaded) {
        throw new Error("Failed to load cancelled appointment summary.");
      }
      return loaded.summary;
    });
  }

  async rescheduleAppointment(
    input: RescheduleAppointmentInput,
  ): Promise<BookingSummary> {
    const now = input.now ?? new Date();

    if (Number.isNaN(input.newStartsAt.getTime())) {
      throw new ValidationError("Novo horário inválido.");
    }
    if (input.newStartsAt.getTime() <= now.getTime()) {
      throw new ValidationError("Não é possível remarcar para um horário no passado.");
    }

    return this.db.transaction(async (tx) => {
      const [appt] = await tx
        .select()
        .from(appointments)
        .where(eq(appointments.id, input.appointmentId))
        .limit(1);

      if (!appt) {
        throw new NotFoundError("Consulta não encontrada.");
      }

      if (appt.patientPhone !== input.patientPhone) {
        throw new ForbiddenError("Você só pode remarcar suas próprias consultas.");
      }

      if (appt.status !== "confirmed") {
        throw new ConflictError("Apenas consultas confirmadas podem ser remarcadas.");
      }

      const [professional] = await tx
        .select()
        .from(professionals)
        .where(eq(professionals.id, appt.professionalId))
        .limit(1);

      const [service] = await tx
        .select()
        .from(services)
        .where(eq(services.id, appt.serviceId))
        .limit(1);

      if (!professional || !service) {
        throw new NotFoundError("Profissional ou serviço associado não encontrado.");
      }

      await this.lockProfessionalAndExpireHolds(tx, professional.id, now);

      const dateStr = toClinicDateString(input.newStartsAt);
      const weekday = getClinicWeekday(dateStr);
      const dayBlocks = await tx
        .select({
          startTime: workingHours.startTime,
          endTime: workingHours.endTime,
        })
        .from(workingHours)
        .where(
          and(
            eq(workingHours.professionalId, professional.id),
            eq(workingHours.weekday, weekday),
          ),
        );

      if (!fitsInsideWorkingBlocks(input.newStartsAt, service.durationMin, dayBlocks)) {
        throw new ValidationError(
          "O novo horário está fora do expediente ou durante o almoço. Sua consulta original foi mantida.",
        );
      }

      const newEndsAt = addMinutes(input.newStartsAt, service.durationMin);
      const newBlockedEndsAt = addMinutes(newEndsAt, professional.bufferMin);

      try {
        // Atomic UPDATE: if EXCLUDE USING gist rejects the new range, PostgreSQL
        // rolls back the transaction and the original appointment remains untouched.
        const [updated] = await tx
          .update(appointments)
          .set({
            startsAt: input.newStartsAt,
            endsAt: newEndsAt,
            blockedEndsAt: newBlockedEndsAt,
            updatedAt: now,
          })
          .where(eq(appointments.id, appt.id))
          .returning();

        if (!updated) {
          throw new Error("Failed to reschedule appointment.");
        }

        return this.toSummary(
          updated,
          professional.name,
          service.name,
          service.durationMin,
        );
      } catch (error) {
        if (isExclusionViolation(error)) {
          throw new ConflictError(
            "O novo horário escolhido já está ocupado. Sua consulta original foi mantida.",
          );
        }
        throw error;
      }
    });
  }

  private async loadSummaryById(
    tx: DbTransaction,
    appointmentId: string,
  ): Promise<{ summary: BookingSummary; patientPhone: string } | null> {
    const [row] = await tx
      .select({
        appointment: appointments,
        professionalName: professionals.name,
        serviceName: services.name,
        durationMin: services.durationMin,
      })
      .from(appointments)
      .innerJoin(professionals, eq(appointments.professionalId, professionals.id))
      .innerJoin(services, eq(appointments.serviceId, services.id))
      .where(eq(appointments.id, appointmentId))
      .limit(1);

    if (!row) {
      return null;
    }

    return {
      patientPhone: row.appointment.patientPhone,
      summary: this.toSummary(
        row.appointment,
        row.professionalName,
        row.serviceName,
        row.durationMin,
      ),
    };
  }
}
