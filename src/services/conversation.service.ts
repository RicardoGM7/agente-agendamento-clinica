import { asc, eq, sql } from "drizzle-orm";
import type { Database } from "../db/index.ts";
import {
  conversationMessages,
  conversations,
  type Conversation,
  type ConversationMessage,
  type MessageRole,
} from "../db/schema.ts";
import { NotFoundError } from "../domain/errors.ts";
import type { ToolExecutionRecord } from "../ai/guardrails.ts";

export class ConversationService {
  constructor(private readonly db: Database) {}

  async createConversation(input: {
    patientName: string;
    patientPhone: string;
  }): Promise<Conversation> {
    const [created] = await this.db
      .insert(conversations)
      .values({
        patientName: input.patientName.trim(),
        patientPhone: input.patientPhone.trim(),
        status: "active",
      })
      .returning();

    if (!created) {
      throw new Error("Failed to create conversation.");
    }
    return created;
  }

  async getConversation(conversationId: string): Promise<Conversation> {
    const [conv] = await this.db
      .select()
      .from(conversations)
      .where(eq(conversations.id, conversationId))
      .limit(1);

    if (!conv) {
      throw new NotFoundError("Conversa não encontrada.");
    }
    return conv;
  }

  async listMessages(conversationId: string): Promise<ConversationMessage[]> {
    return this.db
      .select()
      .from(conversationMessages)
      .where(eq(conversationMessages.conversationId, conversationId))
      .orderBy(asc(conversationMessages.createdAt));
  }

  async appendMessage(
    conversationId: string,
    role: MessageRole,
    content: string,
    toolExecutions?: ToolExecutionRecord[],
  ): Promise<void> {
    await this.db.insert(conversationMessages).values({
      conversationId,
      role,
      content,
      toolCallsJson:
        toolExecutions && toolExecutions.length > 0
          ? JSON.stringify(toolExecutions)
          : null,
    });
  }

  async incrementTurn(conversationId: string, now = new Date()): Promise<number> {
    const [updated] = await this.db
      .update(conversations)
      .set({
        turnCount: sql`${conversations.turnCount} + 1`,
        updatedAt: now,
      })
      .where(eq(conversations.id, conversationId))
      .returning({ turnCount: conversations.turnCount });

    if (!updated) {
      throw new NotFoundError("Conversa não encontrada.");
    }
    return updated.turnCount;
  }

  async handoffToHuman(
    conversationId: string,
    reason: string,
    summary: string,
    now = new Date(),
  ): Promise<Conversation> {
    const [updated] = await this.db
      .update(conversations)
      .set({
        status: "handed_off",
        handoffReason: reason,
        handoffSummary: summary,
        updatedAt: now,
      })
      .where(eq(conversations.id, conversationId))
      .returning();

    if (!updated) {
      throw new NotFoundError("Conversa não encontrada.");
    }
    return updated;
  }

  async resumeFromHuman(
    conversationId: string,
    now = new Date(),
  ): Promise<Conversation> {
    const [updated] = await this.db
      .update(conversations)
      .set({
        status: "active",
        handoffReason: null,
        handoffSummary: null,
        updatedAt: now,
      })
      .where(eq(conversations.id, conversationId))
      .returning();

    if (!updated) {
      throw new NotFoundError("Conversa não encontrada.");
    }
    return updated;
  }
}
