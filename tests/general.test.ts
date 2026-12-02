import { describe, expect, test } from "bun:test";
import {
  createCommandContext,
  MissingRequiredArgumentError,
} from "../src/commands/types.ts";
import {
  calcCommand,
  calculateExpression,
  ZeroDivisionError,
} from "../src/modules/general/calc.ts";
import { dailyCommand } from "../src/modules/general/daily.ts";
import { lietCommand } from "../src/modules/general/liet.ts";
import {
  createPickCommand,
  PICK_ALIASES,
} from "../src/modules/general/pick.ts";
import {
  DEFAULT_QR_URL,
  normalizeQrQuery,
  QR_TARGETS,
  qrCommand,
  resolveQrUrl,
} from "../src/modules/general/qr.ts";
import { randomCommand } from "../src/modules/general/random.ts";
import { createRollCommand } from "../src/modules/general/roll.ts";
import { zypageCommand } from "../src/modules/general/zypage.ts";

function makeFakeMessage(overrides: Record<string, unknown> = {}) {
  const replies: unknown[] = [];
  return {
    replies,
    message: {
      author: {
        id: "123",
        bot: false,
        toString: () => "<@123>",
      },
      channel: { id: "456" },
      guild: null,
      guildId: null,
      member: null,
      inGuild: () => false,
      reply: async (opts: unknown) => {
        replies.push(opts);
        return opts;
      },
      ...overrides,
    },
  };
}

describe("calc", () => {
  test("evaluates valid arithmetic expressions", () => {
    expect(calculateExpression("(2 + 3) * 4")).toBe(20);
    expect(calculateExpression("2 ^ 5")).toBe(32);
    expect(calculateExpression("2 ** 5")).toBe(32);
    expect(calculateExpression("-2 ^ 2")).toBe(-4);
    expect(calculateExpression("2 ^ -2")).toBe(0.25);
    expect(calculateExpression("7 // 2")).toBe(3);
    expect(calculateExpression("-7 % 3")).toBe(2);
    expect(calculateExpression("sqrt(9)")).toBe(3);
  });

  test("rejects booleans, identifiers, and complex results", () => {
    expect(() => calculateExpression("True + 1")).toThrow();
    expect(() => calculateExpression("(-1) ^ 0.5")).toThrow();
    expect(() => calculateExpression("sqrt(-1)")).toThrow();
  });

  test("rejects huge powers, long expressions, and deep nesting", () => {
    expect(() => calculateExpression("(10 ^ 99) ^ 99")).toThrow();
    expect(() => calculateExpression("1".repeat(201))).toThrow();
    const deepExpr = Array.from({ length: 35 }, () => "1").join(" + ");
    expect(() => calculateExpression(deepExpr)).toThrow();
  });

  test("throws ZeroDivisionError on division by zero", () => {
    expect(() => calculateExpression("10 / 0")).toThrow(ZeroDivisionError);
    expect(() => calculateExpression("10 // 0")).toThrow(ZeroDivisionError);
    expect(() => calculateExpression("10 % 0")).toThrow(ZeroDivisionError);
  });

  test("calcCommand handles zero division, syntax errors, and missing args", async () => {
    const { message, replies } = makeFakeMessage();
    await calcCommand.execute(
      createCommandContext(message, calcCommand, "1 / 0"),
    );
    expect(replies[0]).toEqual({
      content: "Không thể chia cho 0.",
      allowedMentions: { repliedUser: false },
    });

    await calcCommand.execute(
      createCommandContext(message, calcCommand, "bad +"),
    );
    expect(replies[1]).toEqual({
      content: "Biểu thức không hợp lệ. Ví dụ: `tcalc (2 + 3) * 4`",
      allowedMentions: { repliedUser: false },
    });

    await expect(
      calcCommand.execute(createCommandContext(message, calcCommand, "")),
    ).rejects.toThrow(MissingRequiredArgumentError);
  });
});

describe("qr", () => {
  test("normalizes Vietnamese diacritics and legacy mention format", () => {
    expect(normalizeQrQuery("  Đương ")).toBe("duong");
    expect(normalizeQrQuery("Ỏn")).toBe("on");
    expect(normalizeQrQuery("<@!466503036316155915>")).toBe(
      "<@466503036316155915>",
    );
  });

  test("resolves default and named targets", () => {
    const tdUrl = QR_TARGETS[0][1];
    const meoUrl = QR_TARGETS[1][1];
    const onUrl = QR_TARGETS[3][1];

    expect(resolveQrUrl(null)).toBe(DEFAULT_QR_URL);
    expect(resolveQrUrl("đương")).toBe(tdUrl);
    expect(resolveQrUrl("ỏn")).toBe(onUrl);
    expect(resolveQrUrl("<@!466503036316155915>")).toBe(tdUrl);
    expect(resolveQrUrl("cho qr meo")).toBe(meoUrl);
    expect(resolveQrUrl("khong")).toBeNull();
    expect(resolveQrUrl("minh")).toBeNull();
  });

  test("qrCommand replies with error message for unsupported target", async () => {
    const { message, replies } = makeFakeMessage();
    await qrCommand.execute(createCommandContext(message, qrCommand, "khong"));
    expect(replies[0]).toEqual({
      content: 'Chỉ hỗ trợ QR của "meo", "mi", "già", "td", hoặc "ỏn".',
      allowedMentions: { repliedUser: false },
    });
  });
});

describe("roll", () => {
  test("supports spaces, validates integers and bounds", async () => {
    const capturedCalls: Array<[number, number]> = [];
    const rollCmd = createRollCommand((min, max) => {
      capturedCalls.push([min, max]);
      return 42;
    });

    const { message, replies } = makeFakeMessage();
    await rollCmd.execute(createCommandContext(message, rollCmd, "1, 100"));
    expect(capturedCalls).toEqual([[1, 100]]);
    expect(replies[0]).toEqual({
      content: "Bạn đã lắc được: 42",
      allowedMentions: { repliedUser: false },
    });

    await rollCmd.execute(createCommandContext(message, rollCmd, "abc"));
    expect(replies[1]).toEqual({
      content: "Cú pháp: `troll [số_đầu],[số_cuối]`",
      allowedMentions: { repliedUser: false },
    });

    await rollCmd.execute(createCommandContext(message, rollCmd, "10, 5"));
    expect(replies[2]).toEqual({
      content: "Số đầu phải nhỏ hơn số cuối.",
      allowedMentions: { repliedUser: false },
    });

    await rollCmd.execute(createCommandContext(message, rollCmd, "1, 2.5"));
    expect(replies[3]).toEqual({
      content: "Cú pháp: `troll [số_đầu],[số_cuối]`",
      allowedMentions: { repliedUser: false },
    });
  });
});

describe("pick", () => {
  test("aliases match expected set", () => {
    const expected = new Set([
      "pick:",
      "wahlen",
      "wahlen:",
      "waehlen",
      "waehlen:",
      "wybierz",
      "wybierz:",
      "choisir",
      "choisir:",
      "elegir",
      "elegir:",
    ]);
    expect(new Set(PICK_ALIASES)).toEqual(expected);
    expect(PICK_ALIASES.length).toBe(expected.size);
  });

  test("disables allowedMentions and replies with selected option", async () => {
    const pickCmd = createPickCommand(() => 0);
    const { message, replies } = makeFakeMessage();
    await pickCmd.execute(createCommandContext(message, pickCmd, "@everyone"));

    expect(replies[0]).toEqual({
      content: "Tôi chọn: @everyone",
      allowedMentions: { parse: [], repliedUser: false },
    });
  });
});

describe("simple general commands", () => {
  test("daily, liet, random, and zypage reply expected messages", async () => {
    const { message, replies } = makeFakeMessage();

    await dailyCommand.execute(createCommandContext(message, dailyCommand, ""));
    await lietCommand.execute(createCommandContext(message, lietCommand, ""));
    await randomCommand.execute(
      createCommandContext(message, randomCommand, ""),
    );
    await zypageCommand.execute(
      createCommandContext(message, zypageCommand, ""),
    );

    expect(replies[0]).toEqual({
      content:
        "<@123>, bạn đã nhận được không gì cả eheheeh\nchơi `odaily` hay `ndaily` kia kìa",
      allowedMentions: { repliedUser: false },
    });
    expect(replies[1]).toEqual({
      content: "<:TLiet:1433781478847807620>",
      allowedMentions: { repliedUser: false },
    });
    expect(replies[2]).toEqual({
      content: "1 bạn ngẫu nhiên: <@208174648657969152>",
      allowedMentions: { repliedUser: false },
    });
    expect(replies[3]).toEqual({
      content: "https://zypage.com/tedomi",
      allowedMentions: { repliedUser: false },
    });
  });
});
