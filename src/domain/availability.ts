import { and, eq, gt, inArray, lt } from "drizzle-orm";
import type { Database } from "../db/index.ts";
import {
  appointments,
  professionals,
  services,
  workingHours,
  type AppointmentStatus,
} from "../db/schema.ts";
import { NotFoundError } from "./errors.ts";
import {
  addDaysToDateString,
  addMinutes,
  expandDateRange,
  formatClinicDisplay,
  formatClinicIso,
  getClinicWeekday,
  parseClinicDateTime,
  toClinicDateString,
} from "./time.ts";

/** All offered slots start on this grid, relative to the start of each working block. */
export const SLOT_STEP_MIN = 30;

export interface WorkingBlock {
  startTime: string;
  endTime: string;
}

export interface ExistingAppointmentInterval {
  id?: string;
  startsAt: Date;
  endsAt: Date;
  blockedEndsAt: Date;
  status: AppointmentStatus;
  holdExpiresAt: Date | null;
}

export interface AvailableSlot {
  date: string;
  startsAt: string;
  endsAt: string;
  display: string;
}

export interface CalculateSlotsInput {
  date: string;
  workingBlocks: WorkingBlock[];
  durationMin: number;
  bufferMin: number;
  existingAppointments: ExistingAppointmentInterval[];
  now: Date;
  slotStepMin?: number;
}

export function isAppointmentBlocking(
  appt: ExistingAppointmentInterval,
  now: Date,
): boolean {
  if (appt.status === "confirmed") {
    return true;
  }
  if (appt.status === "held") {
    return appt.holdExpiresAt !== null && appt.holdExpiresAt.getTime() > now.getTime();
  }
  return false;
}

/** Half-open interval overlap check: [startA, endA) && [startB, endB). */
export function intervalsOverlap(
  startA: Date,
  endA: Date,
  startB: Date,
  endB: Date,
): boolean {
  return startA.getTime() < endB.getTime() && startB.getTime() < endA.getTime();
}

/**
 * Pure deterministic slot calculator.
 * Matches the PostgreSQL EXCLUDE USING gist invariant:
 * a candidate slot [slotStart, slotEnd + bufferMin) cannot overlap any active
 * appointment [appt.startsAt, appt.blockedEndsAt), and [slotStart, slotEnd)
 * must fit completely inside a working block without crossing lunch/closing time.
 */
export function calculateAvailableSlots(
  input: CalculateSlotsInput,
): AvailableSlot[] {
  const {
    date,
    workingBlocks,
    durationMin,
    bufferMin,
    existingAppointments,
    now,
    slotStepMin = SLOT_STEP_MIN,
  } = input;

  if (workingBlocks.length === 0) {
    return [];
  }

  const activeAppointments = existingAppointments.filter((appt) =>
    isAppointmentBlocking(appt, now),
  );

  const sortedBlocks = [...workingBlocks].sort((a, b) =>
    a.startTime.localeCompare(b.startTime),
  );

  const slots: AvailableSlot[] = [];

  for (const block of sortedBlocks) {
    const blockStart = parseClinicDateTime(date, block.startTime);
    const blockEnd = parseClinicDateTime(date, block.endTime);

    let cursor = blockStart;
    while (true) {
      const slotEnd = addMinutes(cursor, durationMin);
      if (slotEnd.getTime() > blockEnd.getTime()) {
        break;
      }

      const isInFuture = cursor.getTime() > now.getTime();
      if (isInFuture) {
        const candidateBlockedEnd = addMinutes(slotEnd, bufferMin);
        const hasConflict = activeAppointments.some((appt) =>
          intervalsOverlap(
            cursor,
            candidateBlockedEnd,
            appt.startsAt,
            appt.blockedEndsAt,
          ),
        );

        if (!hasConflict) {
          slots.push({
            date,
            startsAt: formatClinicIso(cursor),
            endsAt: formatClinicIso(slotEnd),
            display: formatClinicDisplay(cursor),
          });
        }
      }

      cursor = addMinutes(cursor, slotStepMin);
    }
  }

  return slots;
}

/**
 * Checks whether a specific requested start time fits inside one of the
 * professional's working blocks for that day (respecting lunch breaks and closing time).
 */
export function fitsInsideWorkingBlocks(
  startsAt: Date,
  durationMin: number,
  workingBlocks: WorkingBlock[],
): boolean {
  const dateStr = toClinicDateString(startsAt);
  const endsAt = addMinutes(startsAt, durationMin);

  return workingBlocks.some((block) => {
    const blockStart = parseClinicDateTime(dateStr, block.startTime);
    const blockEnd = parseClinicDateTime(dateStr, block.endTime);
    return (
      startsAt.getTime() >= blockStart.getTime() &&
      endsAt.getTime() <= blockEnd.getTime()
    );
  });
}

/**
 * Backend guarantee that a requested start time is one of the slots the engine
 * would offer (e.g. 09:00 or 09:30), so the LLM cannot invent 09:17.
 */
export function isAlignedToSlotGrid(
  startsAt: Date,
  workingBlocks: WorkingBlock[],
  slotStepMin = SLOT_STEP_MIN,
): boolean {
  const dateStr = toClinicDateString(startsAt);

  return workingBlocks.some((block) => {
    const blockStart = parseClinicDateTime(dateStr, block.startTime);
    const blockEnd = parseClinicDateTime(dateStr, block.endTime);
    const offsetMin = (startsAt.getTime() - blockStart.getTime()) / 60_000;
    return (
      startsAt.getTime() >= blockStart.getTime() &&
      startsAt.getTime() < blockEnd.getTime() &&
      Number.isInteger(offsetMin) &&
      offsetMin % slotStepMin === 0
    );
  });
}

export interface AvailabilityRangeResult {
  professional: {
    id: string;
    name: string;
    specialty: string;
    bufferMin: number;
  };
  service: {
    id: string;
    name: string;
    durationMin: number;
  };
  startDate: string;
  endDate: string;
  slots: AvailableSlot[];
}

export class AvailabilityService {
  constructor(private readonly db: Database) {}

  async getAvailableSlots(params: {
    professionalId: string;
    serviceId: string;
    startDate: string;
    endDate?: string;
    now?: Date;
  }): Promise<AvailabilityRangeResult> {
    const now = params.now ?? new Date();
    const dates = expandDateRange(params.startDate, params.endDate, 7);
    const firstDate = dates[0]!;
    const lastDate = dates[dates.length - 1]!;

    const [professional] = await this.db
      .select()
      .from(professionals)
      .where(eq(professionals.id, params.professionalId))
      .limit(1);

    if (!professional) {
      throw new NotFoundError("Profissional não encontrado.");
    }

    const [service] = await this.db
      .select()
      .from(services)
      .where(eq(services.id, params.serviceId))
      .limit(1);

    if (!service) {
      throw new NotFoundError("Serviço não encontrado.");
    }

    const profWorkingHours = await this.db
      .select()
      .from(workingHours)
      .where(eq(workingHours.professionalId, professional.id));

    const rangeStart = parseClinicDateTime(firstDate, "00:00");
    const rangeEnd = parseClinicDateTime(addDaysToDateString(lastDate, 1), "00:00");

    const existing = await this.db
      .select({
        id: appointments.id,
        startsAt: appointments.startsAt,
        endsAt: appointments.endsAt,
        blockedEndsAt: appointments.blockedEndsAt,
        status: appointments.status,
        holdExpiresAt: appointments.holdExpiresAt,
      })
      .from(appointments)
      .where(
        and(
          eq(appointments.professionalId, professional.id),
          inArray(appointments.status, ["held", "confirmed"]),
          lt(appointments.startsAt, rangeEnd),
          gt(appointments.blockedEndsAt, rangeStart),
        ),
      );

    const allSlots: AvailableSlot[] = [];

    for (const date of dates) {
      const weekday = getClinicWeekday(date);
      const dayBlocks = profWorkingHours
        .filter((wh) => wh.weekday === weekday)
        .map((wh) => ({ startTime: wh.startTime, endTime: wh.endTime }));

      const daySlots = calculateAvailableSlots({
        date,
        workingBlocks: dayBlocks,
        durationMin: service.durationMin,
        bufferMin: professional.bufferMin,
        existingAppointments: existing,
        now,
      });

      allSlots.push(...daySlots);
    }

    return {
      professional: {
        id: professional.id,
        name: professional.name,
        specialty: professional.specialty,
        bufferMin: professional.bufferMin,
      },
      service: {
        id: service.id,
        name: service.name,
        durationMin: service.durationMin,
      },
      startDate: firstDate,
      endDate: lastDate,
      slots: allSlots,
    };
  }
}
