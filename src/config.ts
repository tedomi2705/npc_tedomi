export interface BotConfig {
  healthHost: string;
  healthPort: number;
  healthUnreadyExitSeconds: number;
  healthReadTimeoutSeconds: number;
  logLevel: string;
  voiceChannelsRedisKey: string;
  alarmsRedisKey: string;
  voiceReconnectGraceSeconds: number;
  voiceReconcileSeconds: number;
}

function parseIntEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function parseFloatEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

export function loadConfig(): BotConfig {
  return {
    healthHost: process.env.HEALTH_HOST || "0.0.0.0",
    healthPort: parseIntEnv("HEALTH_PORT", 8080),
    healthUnreadyExitSeconds: parseIntEnv("HEALTH_UNREADY_EXIT_SECONDS", 300),
    healthReadTimeoutSeconds: parseFloatEnv("HEALTH_READ_TIMEOUT_SECONDS", 2.0),
    logLevel: (process.env.LOG_LEVEL || "INFO").toUpperCase(),
    voiceChannelsRedisKey:
      process.env.VOICE_CHANNELS_REDIS_KEY || "npc:voice_channels",
    alarmsRedisKey: process.env.ALARMS_REDIS_KEY || "npc:alarms",
    voiceReconnectGraceSeconds: parseIntEnv(
      "VOICE_RECONNECT_GRACE_SECONDS",
      15,
    ),
    voiceReconcileSeconds: parseIntEnv("VOICE_RECONCILE_SECONDS", 120),
  };
}
