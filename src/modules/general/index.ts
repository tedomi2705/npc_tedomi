import type { CommandDefinition } from "../../commands/types.ts";
import { calcCommand } from "./calc.ts";
import { dailyCommand } from "./daily.ts";
import { lietCommand } from "./liet.ts";
import { pickCommand } from "./pick.ts";
import { qrCommand } from "./qr.ts";
import { randomCommand } from "./random.ts";
import { rollCommand } from "./roll.ts";
import { zypageCommand } from "./zypage.ts";

export function createGeneralCommands(): CommandDefinition[] {
  return [
    calcCommand,
    dailyCommand,
    pickCommand,
    qrCommand,
    randomCommand,
    rollCommand,
    zypageCommand,
    lietCommand,
  ];
}
