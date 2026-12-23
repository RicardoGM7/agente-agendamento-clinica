import { and, asc, eq, gt, inArray, lt, lte, ne, or, sql } from "drizzle-orm";
import type { Database } from "../db/index.ts";
import {
  appointments,
  idempotencyKeys,
  professionals,
  services,
  workingHours,
  type Appointment,
} from "../db/schema.ts";
import {
  fitsInsideWorkingBlocks,
  intervalsOverlap,
  isAlignedToSlotGrid,
  isAppointmentBlocking,
} from "../domain/availability.ts";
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
type DbExecutor = Database | DbTransaction;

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

      // If the same conversation already has an active hold, release it so the
      // patient can switch to an adjacent slot (e.g. 13:00 -> 13:30) without
      // colliding with their own previous unconfirmed hold.
      if (input.conversationId) {
        await tx
          .update(appointments)
          .set({ status: "cancelled", updatedAt: now })
          .where(
            and(
              eq(appointments.conversationId, input.conversationId),
              eq(appointments.patientPhone, input.patientPhone),
              eq(appointments.status, "held"),
            ),
          );
      }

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

      if (!isAlignedToSlotGrid(input.startsAt, dayBlocks)) {
        throw new ValidationError(
          "Horário inválido: escolha um dos horários retornados pela consulta de disponibilidade.",
        );
      }

      const endsAt = addMinutes(input.startsAt, service.durationMin);
      const blockedEndsAt = addMinutes(endsAt, professional.bufferMin);

      await this.assertPatientHasNoOverlap(tx, {
        patientPhone: input.patientPhone,
        startsAt: input.startsAt,
        endsAt,
        now,
      });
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
      const earlyReplay = await this.findIdempotentReplay(tx, input);
      if (earlyReplay) {
        return earlyReplay;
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

      // A concurrent retry with the same key may have committed while we waited
      // for the advisory lock: re-check so it returns the same result (no conflict).
      const lateReplay = await this.findIdempotentReplay(tx, input);
      if (lateReplay) {
        return lateReplay;
      }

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
        throw error;
      }
    });
  }

  async listActiveHolds(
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
          eq(appointments.status, "held"),
          gt(appointments.holdExpiresAt, now),
        ),
      )
      .orderBy(asc(appointments.createdAt));

    return rows.map((row) =>
      this.toSummary(
        row.appointment,
        row.professionalName,
        row.serviceName,
        row.durationMin,
      ),
    );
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

  async previewCancellation(input: CancelAppointmentInput): Promise<BookingSummary> {
    const now = input.now ?? new Date();
    const { summary } = await this.validateCancellation(this.db, input, now);
    return summary;
  }

  async previewReschedule(input: RescheduleAppointmentInput): Promise<{
    current: BookingSummary;
    newStartsAtIso: string;
    newDisplay: string;
  }> {
    const now = input.now ?? new Date();
    const validated = await this.validateReschedule(this.db, input, now, true);
    return {
      current: validated.currentSummary,
      newStartsAtIso: formatClinicIso(input.newStartsAt),
      newDisplay: formatClinicDisplay(input.newStartsAt),
    };
  }

  async cancelAppointment(input: CancelAppointmentInput): Promise<BookingSummary> {
    const now = input.now ?? new Date();

    return this.db.transaction(async (tx) => {
      const { appointment } = await this.validateCancellation(tx, input, now);
      await this.lockProfessionalAndExpireHolds(tx, appointment.professionalId, now);

      await tx
        .update(appointments)
        .set({ status: "cancelled", updatedAt: now })
        .where(eq(appointments.id, appointment.id));

      const loaded = await this.loadSummaryById(tx, appointment.id);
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

    return this.db.transaction(async (tx) => {
      const { appointment, professional, service, newEndsAt, newBlockedEndsAt } =
        await this.validateReschedule(tx, input, now, false);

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
          .where(eq(appointments.id, appointment.id))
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

  private async validateCancellation(
    exec: DbExecutor,
    input: CancelAppointmentInput,
    now: Date,
  ) {
    const [row] = await exec
      .select({
        appointment: appointments,
        professionalName: professionals.name,
        serviceName: services.name,
        durationMin: services.durationMin,
      })
      .from(appointments)
      .innerJoin(professionals, eq(appointments.professionalId, professionals.id))
      .innerJoin(services, eq(appointments.serviceId, services.id))
      .where(eq(appointments.id, input.appointmentId))
      .limit(1);

    if (!row) {
      throw new NotFoundError("Consulta não encontrada.");
    }
    if (row.appointment.patientPhone !== input.patientPhone) {
      throw new ForbiddenError("Você só pode cancelar suas próprias consultas.");
    }
    if (row.appointment.status === "cancelled") {
      throw new ConflictError("Esta consulta já foi cancelada.");
    }
    if (row.appointment.status === "expired") {
      throw new ConflictError("Esta reserva já expirou.");
    }
    if (
      row.appointment.status === "confirmed" &&
      row.appointment.startsAt.getTime() <= now.getTime()
    ) {
      throw new ConflictError("Não é possível cancelar uma consulta que já aconteceu.");
    }

    return {
      appointment: row.appointment,
      summary: this.toSummary(
        row.appointment,
        row.professionalName,
        row.serviceName,
        row.durationMin,
      ),
    };
  }

  private async validateReschedule(
    exec: DbExecutor,
    input: RescheduleAppointmentInput,
    now: Date,
    isPreview: boolean,
  ) {
    if (Number.isNaN(input.newStartsAt.getTime())) {
      throw new ValidationError("Novo horário inválido.");
    }
    if (input.newStartsAt.getTime() <= now.getTime()) {
      throw new ValidationError("Não é possível remarcar para um horário no passado.");
    }

    const [row] = await exec
      .select({
        appointment: appointments,
        professional: professionals,
        service: services,
      })
      .from(appointments)
      .innerJoin(professionals, eq(appointments.professionalId, professionals.id))
      .innerJoin(services, eq(appointments.serviceId, services.id))
      .where(eq(appointments.id, input.appointmentId))
      .limit(1);

    if (!row) {
      throw new NotFoundError("Consulta não encontrada.");
    }
    if (row.appointment.patientPhone !== input.patientPhone) {
      throw new ForbiddenError("Você só pode remarcar suas próprias consultas.");
    }
    if (row.appointment.status !== "confirmed") {
      throw new ConflictError("Apenas consultas confirmadas podem ser remarcadas.");
    }
    if (row.appointment.startsAt.getTime() <= now.getTime()) {
      throw new ConflictError("Não é possível remarcar uma consulta que já aconteceu.");
    }

    if (!isPreview) {
      await this.lockProfessionalAndExpireHolds(
        exec as DbTransaction,
        row.professional.id,
        now,
      );
    }

    const dayBlocks = await exec
      .select({
        startTime: workingHours.startTime,
        endTime: workingHours.endTime,
      })
      .from(workingHours)
      .where(
        and(
          eq(workingHours.professionalId, row.professional.id),
          eq(workingHours.weekday, getClinicWeekday(toClinicDateString(input.newStartsAt))),
        ),
      );

    if (!fitsInsideWorkingBlocks(input.newStartsAt, row.service.durationMin, dayBlocks)) {
      throw new ValidationError(
        "O novo horário está fora do expediente ou durante o almoço. Sua consulta original foi mantida.",
      );
    }
    if (!isAlignedToSlotGrid(input.newStartsAt, dayBlocks)) {
      throw new ValidationError(
        "Novo horário inválido: escolha um dos horários retornados pela consulta de disponibilidade. Sua consulta original foi mantida.",
      );
    }

    const newEndsAt = addMinutes(input.newStartsAt, row.service.durationMin);
    const newBlockedEndsAt = addMinutes(newEndsAt, row.professional.bufferMin);

    if (isPreview) {
      const profExisting = await exec
        .select({
          startsAt: appointments.startsAt,
          endsAt: appointments.endsAt,
          blockedEndsAt: appointments.blockedEndsAt,
          status: appointments.status,
          holdExpiresAt: appointments.holdExpiresAt,
        })
        .from(appointments)
        .where(
          and(
            eq(appointments.professionalId, row.professional.id),
            ne(appointments.id, row.appointment.id),
            inArray(appointments.status, ["held", "confirmed"]),
            lt(appointments.startsAt, newBlockedEndsAt),
            gt(appointments.blockedEndsAt, input.newStartsAt),
          ),
        );

      const hasConflict = profExisting.some(
        (other) =>
          isAppointmentBlocking(other, now) &&
          intervalsOverlap(
            input.newStartsAt,
            newBlockedEndsAt,
            other.startsAt,
            other.blockedEndsAt,
          ),
      );
      if (hasConflict) {
        throw new ConflictError(
          "O novo horário escolhido já está ocupado. Sua consulta original foi mantida.",
        );
      }
    }

    await this.assertPatientHasNoOverlap(exec, {
      patientPhone: input.patientPhone,
      startsAt: input.newStartsAt,
      endsAt: newEndsAt,
      now,
      excludeAppointmentId: row.appointment.id,
    });

    return {
      appointment: row.appointment,
      professional: row.professional,
      service: row.service,
      newEndsAt,
      newBlockedEndsAt,
      currentSummary: this.toSummary(
        row.appointment,
        row.professional.name,
        row.service.name,
        row.service.durationMin,
      ),
    };
  }

  private async findIdempotentReplay(
    tx: DbTransaction,
    input: ConfirmHoldInput,
  ): Promise<ConfirmHoldResult | null> {
    const [existingKey] = await tx
      .select()
      .from(idempotencyKeys)
      .where(eq(idempotencyKeys.key, input.idempotencyKey))
      .limit(1);

    if (!existingKey) {
      return null;
    }

    // A key is bound to exactly one hold: reusing it for another hold must never
    // silently return the old booking instead of confirming the new one.
    if (existingKey.appointmentId !== input.holdId) {
      throw new ConflictError(
        "Esta chave de idempotência já foi usada para outra reserva.",
      );
    }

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

  /**
   * The EXCLUDE constraint is per professional; this rule prevents the same
   * patient from holding/booking two overlapping slots with different professionals.
   */
  private async assertPatientHasNoOverlap(
    tx: DbExecutor,
    params: {
      patientPhone: string;
      startsAt: Date;
      endsAt: Date;
      now: Date;
      excludeAppointmentId?: string;
    },
  ): Promise<void> {
    const [overlap] = await tx
      .select({ id: appointments.id })
      .from(appointments)
      .where(
        and(
          eq(appointments.patientPhone, params.patientPhone),
          lt(appointments.startsAt, params.endsAt),
          gt(appointments.endsAt, params.startsAt),
          or(
            eq(appointments.status, "confirmed"),
            and(
              inArray(appointments.status, ["held"]),
              gt(appointments.holdExpiresAt, params.now),
            ),
          ),
          params.excludeAppointmentId
            ? ne(appointments.id, params.excludeAppointmentId)
            : undefined,
        ),
      )
      .limit(1);

    if (overlap) {
      throw new ConflictError(
        "Você já tem uma consulta ou reserva nesse mesmo horário.",
      );
    }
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
