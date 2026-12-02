import { describe, expect, test } from "bun:test";
import { createHelpCommand } from "../src/commands/help.ts";
import { CommandRouter, type RoutableMessage } from "../src/commands/router.ts";
import {
  BadArgumentError,
  ChannelNotFoundError,
  type CommandDefinition,
  MissingRequiredArgumentError,
} from "../src/commands/types.ts";

function makeMessage(
  content: string,
  options: { bot?: boolean; inGuild?: boolean } = {},
): { msg: RoutableMessage; replies: unknown[] } {
  const replies: unknown[] = [];
  const msg: RoutableMessage = {
    content,
    author: {
      id: "123",
      bot: options.bot ?? false,
    } as RoutableMessage["author"],
    channel: { id: "456" } as RoutableMessage["channel"],
    guild: null,
    guildId: options.inGuild ? "789" : null,
    member: null,
    inGuild: () => options.inGuild ?? false,
    reply: async (payload: unknown) => {
      replies.push(payload);
      return payload;
    },
  };
  return { msg, replies };
}

describe("CommandRouter", () => {
  const executed: Array<{ name: string; rawArgs: string }> = [];

  let router!: CommandRouter;
  const pingCmd: CommandDefinition = {
    name: "ping",
    qualifiedName: "ping",
    aliases: ["p"],
    category: "General",
    description: "Ping test",
    usage: "tping",
    async execute(ctx) {
      executed.push({ name: ctx.command.qualifiedName, rawArgs: ctx.rawArgs });
    },
  };

  const guildCmd: CommandDefinition = {
    name: "join",
    qualifiedName: "join",
    category: "Voice",
    description: "Join voice",
    usage: "tjoin",
    guildOnly: true,
    async execute(ctx) {
      if (ctx.rawArgs === "missing-chan") {
        throw new ChannelNotFoundError(ctx.rawArgs);
      }
      if (ctx.rawArgs === "bad") {
        throw new BadArgumentError("join");
      }
      executed.push({ name: "join", rawArgs: ctx.rawArgs });
    },
  };

  const calcStub: CommandDefinition = {
    name: "calc",
    qualifiedName: "calc",
    category: "General",
    description: "Calc",
    usage: "tcalc <expr>",
    async execute(ctx) {
      if (!ctx.rawArgs) {
        throw new MissingRequiredArgumentError("expression", "calc");
      }
      executed.push({ name: "calc", rawArgs: ctx.rawArgs });
    },
  };

  const alarmStub: CommandDefinition = {
    name: "alarm",
    qualifiedName: "alarm",
    category: "Alarm",
    description: "Alarm",
    usage: "talarm <duration> <msg>",
    subcommands: [
      {
        name: "list",
        qualifiedName: "alarm list",
        category: "Alarm",
        description: "List alarms",
        usage: "talarm list",
        async execute(ctx) {
          executed.push({ name: "alarm list", rawArgs: ctx.rawArgs });
        },
      },
    ],
    async execute(ctx) {
      executed.push({ name: "alarm", rawArgs: ctx.rawArgs });
    },
  };

  router = new CommandRouter([
    pingCmd,
    guildCmd,
    calcStub,
    alarmStub,
    createHelpCommand(() => router),
  ]);

  test("handles t/T prefix, strip_after_prefix, case-insensitivity, and subcommands", async () => {
    executed.length = 0;

    expect(await router.handleMessage(makeMessage("hello").msg)).toBe(false);
    expect(
      await router.handleMessage(makeMessage("tping", { bot: true }).msg),
    ).toBe(false);
    expect(await router.handleMessage(makeMessage("tunknown").msg)).toBe(false);

    expect(await router.handleMessage(makeMessage("T   PiNg  arg1").msg)).toBe(
      true,
    );
    expect(await router.handleMessage(makeMessage("t P hello").msg)).toBe(true);
    expect(
      await router.handleMessage(makeMessage("tALARM LiSt extra").msg),
    ).toBe(true);
    expect(await router.handleMessage(makeMessage("talarm 3m drink").msg)).toBe(
      true,
    );

    expect(executed).toEqual([
      { name: "ping", rawArgs: "arg1" },
      { name: "ping", rawArgs: "hello" },
      { name: "alarm list", rawArgs: "extra" },
      { name: "alarm", rawArgs: "3m drink" },
    ]);
  });

  test("formats Vietnamese error replies matching Python bot", async () => {
    const dmJoin = makeMessage("tjoin", { inGuild: false });
    await router.handleMessage(dmJoin.msg);
    expect(dmJoin.replies[0]).toEqual({
      content: "Lệnh này chỉ dùng được trong server.",
      allowedMentions: { repliedUser: false },
    });

    const missingCalc = makeMessage("tcalc");
    await router.handleMessage(missingCalc.msg);
    expect(missingCalc.replies[0]).toEqual({
      content: "Thiếu tham số `expression`. Dùng `thelp calc` để xem cú pháp.",
      allowedMentions: { repliedUser: false },
    });

    const missingChan = makeMessage("tjoin missing-chan", { inGuild: true });
    await router.handleMessage(missingChan.msg);
    expect(missingChan.replies[0]).toEqual({
      content: "Không tìm thấy kênh voice đó.",
      allowedMentions: { repliedUser: false },
    });

    const badArg = makeMessage("tjoin bad", { inGuild: true });
    await router.handleMessage(badArg.msg);
    expect(badArg.replies[0]).toEqual({
      content: "Tham số không hợp lệ. Dùng `thelp join` để xem cú pháp.",
      allowedMentions: { repliedUser: false },
    });
  });

  test("thelp renders category overview and specific command help", async () => {
    const overview = makeMessage("thelp");
    await router.handleMessage(overview.msg);
    const overviewPayload = overview.replies[0] as {
      embeds: Array<{ toJSON(): { title?: string } }>;
    };
    expect(overviewPayload.embeds[0].toJSON().title).toContain(
      "Danh sách lệnh",
    );

    const specific = makeMessage("thelp alarm list");
    await router.handleMessage(specific.msg);
    const specificPayload = specific.replies[0] as {
      embeds: Array<{ toJSON(): { title?: string } }>;
    };
    expect(specificPayload.embeds[0].toJSON().title).toBe(
      "Hướng dẫn: talarm list",
    );
  });
});
