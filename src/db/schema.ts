import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

export const appointmentStatuses = [
  "held",
  "confirmed",
  "cancelled",
  "expired",
] as const;
export type AppointmentStatus = (typeof appointmentStatuses)[number];

export const conversationStatuses = ["active", "handed_off"] as const;
export type ConversationStatus = (typeof conversationStatuses)[number];

export const messageRoles = ["user", "assistant"] as const;
export type MessageRole = (typeof messageRoles)[number];

export const professionals = pgTable("professionals", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  specialty: text("specialty").notNull(),
  bufferMin: integer("buffer_min").notNull().default(10),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const services = pgTable("services", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  durationMin: integer("duration_min").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const workingHours = pgTable(
  "working_hours",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    professionalId: uuid("professional_id")
      .notNull()
      .references(() => professionals.id, { onDelete: "cascade" }),
    /** 0 = Sunday, 1 = Monday, ..., 6 = Saturday */
    weekday: integer("weekday").notNull(),
    /** Local time in HH:MM format (clinic timezone) */
    startTime: text("start_time").notNull(),
    /** Local time in HH:MM format (clinic timezone) */
    endTime: text("end_time").notNull(),
  },
  (table) => [
    unique("working_hours_unique_block").on(
      table.professionalId,
      table.weekday,
      table.startTime,
      table.endTime,
    ),
    index("working_hours_prof_weekday_idx").on(
      table.professionalId,
      table.weekday,
    ),
  ],
);

export const conversations = pgTable("conversations", {
  id: uuid("id").primaryKey().defaultRandom(),
  patientName: text("patient_name").notNull(),
  patientPhone: text("patient_phone").notNull(),
  status: text("status", { enum: conversationStatuses })
    .notNull()
    .default("active"),
  handoffReason: text("handoff_reason"),
  handoffSummary: text("handoff_summary"),
  pendingActionJson: text("pending_action_json"),
  turnCount: integer("turn_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export const conversationMessages = pgTable(
  "conversation_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    role: text("role", { enum: messageRoles }).notNull(),
    content: text("content").notNull(),
    toolCallsJson: text("tool_calls_json"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("conversation_messages_conv_created_idx").on(
      table.conversationId,
      table.createdAt,
    ),
  ],
);

export const appointments = pgTable(
  "appointments",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    professionalId: uuid("professional_id")
      .notNull()
      .references(() => professionals.id, { onDelete: "restrict" }),
    serviceId: uuid("service_id")
      .notNull()
      .references(() => services.id, { onDelete: "restrict" }),
    conversationId: uuid("conversation_id").references(() => conversations.id, {
      onDelete: "set null",
    }),
    createdInTurn: integer("created_in_turn"),
    patientName: text("patient_name").notNull(),
    patientPhone: text("patient_phone").notNull(),
    startsAt: timestamp("starts_at", { withTimezone: true }).notNull(),
    endsAt: timestamp("ends_at", { withTimezone: true }).notNull(),
    /** ends_at + professional.buffer_min; enforced by PostgreSQL EXCLUDE USING gist */
    blockedEndsAt: timestamp("blocked_ends_at", { withTimezone: true }).notNull(),
    status: text("status", { enum: appointmentStatuses }).notNull(),
    holdExpiresAt: timestamp("hold_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    index("appointments_prof_starts_idx").on(
      table.professionalId,
      table.startsAt,
    ),
    index("appointments_patient_phone_idx").on(
      table.patientPhone,
      table.startsAt,
    ),
  ],
);

export const idempotencyKeys = pgTable("idempotency_keys", {
  key: text("key").primaryKey(),
  appointmentId: uuid("appointment_id")
    .notNull()
    .references(() => appointments.id, { onDelete: "cascade" }),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

export type Professional = typeof professionals.$inferSelect;
export type Service = typeof services.$inferSelect;
export type WorkingHour = typeof workingHours.$inferSelect;
export type Appointment = typeof appointments.$inferSelect;
export type Conversation = typeof conversations.$inferSelect;
export type ConversationMessage = typeof conversationMessages.$inferSelect;
