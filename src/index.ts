import { NPCBot } from "./bot.ts";
import { createLogger } from "./logger.ts";

const logger = createLogger("npc.main");

async function main(): Promise<void> {
  const token = process.env.TOKEN;
  if (!token) {
    throw new Error("TOKEN environment variable is required");
  }

  const bot = new NPCBot();

  const shutdown = (signal: string) => {
    logger.info(`Received ${signal}, shutting down gracefully...`);
    void bot.close().finally(() => {
      process.exit(0);
    });
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  await bot.start(token);
}

main().catch((error) => {
  logger.error("Fatal startup error:", error);
  process.exit(1);
});
