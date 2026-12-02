import {
  type DiscordGatewayAdapterCreator,
  entersState,
  getVoiceConnection,
  getVoiceConnections,
  joinVoiceChannel,
  type VoiceConnection,
  VoiceConnectionStatus,
} from "@discordjs/voice";

export { VoiceConnectionStatus };

export interface VoiceConnectionLike {
  readonly joinConfig: {
    readonly guildId: string;
    readonly channelId: string | null;
  };
  readonly state: {
    readonly status: VoiceConnectionStatus;
  };
  on(event: string | symbol, listener: (...args: unknown[]) => void): unknown;
  off(event: string | symbol, listener: (...args: unknown[]) => void): unknown;
  destroy(): void;
}

export interface JoinVoiceOptions {
  channelId: string;
  guildId: string;
  adapterCreator: DiscordGatewayAdapterCreator;
  selfDeaf: boolean;
  selfMute: boolean;
}

export interface VoiceTransport {
  joinVoiceChannel(options: JoinVoiceOptions): VoiceConnectionLike;
  getVoiceConnection(guildId: string): VoiceConnectionLike | undefined;
  getVoiceConnections(): Map<string, VoiceConnectionLike>;
  entersState(
    connection: VoiceConnectionLike,
    status: VoiceConnectionStatus,
    timeoutMs: number,
  ): Promise<VoiceConnectionLike>;
}

export const discordVoiceTransport: VoiceTransport = {
  joinVoiceChannel(options: JoinVoiceOptions): VoiceConnectionLike {
    return joinVoiceChannel(options);
  },
  getVoiceConnection(guildId: string): VoiceConnectionLike | undefined {
    return getVoiceConnection(guildId);
  },
  getVoiceConnections(): Map<string, VoiceConnectionLike> {
    return getVoiceConnections();
  },
  async entersState(
    connection: VoiceConnectionLike,
    status: VoiceConnectionStatus,
    timeoutMs: number,
  ): Promise<VoiceConnectionLike> {
    return entersState(connection as VoiceConnection, status, timeoutMs);
  },
};
