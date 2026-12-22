import { createLanguageModelFromEnv } from "./ai/provider.ts";
import { getEnv } from "./config/env.ts";
import { getDb, getSqlClient } from "./db/index.ts";
import { AvailabilityService } from "./domain/availability.ts";
import { createApp } from "./http/app.ts";
import { AgentService } from "./services/agent.service.ts";
import { BookingService } from "./services/booking.service.ts";
import { ConversationService } from "./services/conversation.service.ts";

const env = getEnv();
const db = getDb();
const { model, modelName } = createLanguageModelFromEnv();

const availabilityService = new AvailabilityService(db);
const bookingService = new BookingService(db, env.HOLD_TTL_MINUTES);
const conversationService = new ConversationService(db);

const agentService = new AgentService({
  db,
  availabilityService,
  bookingService,
  conversationService,
  model,
  modelName,
});

const app = createApp({
  agentService,
  conversationService,
  checkDbHealth: async () => {
    try {
      await getSqlClient()`SELECT 1`;
      return true;
    } catch {
      return false;
    }
  },
});

console.log(
  `Analu Scheduling Agent API listening on http://localhost:${env.PORT} (provider=${env.LLM_PROVIDER}, model=${modelName})`,
);

export default {
  port: env.PORT,
  fetch: app.fetch,
};
