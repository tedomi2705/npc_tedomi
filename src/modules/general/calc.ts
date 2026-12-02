import {
  type CommandContext,
  type CommandDefinition,
  MissingRequiredArgumentError,
} from "../../commands/types.ts";

export const MAX_CALC_POWER = 100;
export const MAX_CALC_ABS_RESULT = 1e100;
export const MAX_CALC_EXPRESSION_LENGTH = 200;
export const MAX_CALC_AST_DEPTH = 30;

export class ZeroDivisionError extends Error {
  constructor() {
    super("Không thể chia cho 0.");
    this.name = "ZeroDivisionError";
  }
}

type Token =
  | { type: "number"; value: number }
  | { type: "ident"; value: string }
  | { type: "op"; value: string }
  | { type: "lparen" }
  | { type: "rparen" }
  | { type: "eof" };

type ExprNode =
  | { kind: "number"; value: number }
  | { kind: "unary"; op: "+" | "-"; operand: ExprNode }
  | {
      kind: "binary";
      op: "+" | "-" | "*" | "/" | "//" | "%" | "**";
      left: ExprNode;
      right: ExprNode;
    }
  | { kind: "call"; fn: string; arg: ExprNode };

const CALC_FUNCTIONS: Record<string, (x: number) => number> = {
  sqrt: Math.sqrt,
};

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    if (ch === "(") {
      tokens.push({ type: "lparen" });
      i += 1;
      continue;
    }
    if (ch === ")") {
      tokens.push({ type: "rparen" });
      i += 1;
      continue;
    }

    const twoChar = input.slice(i, i + 2);
    if (twoChar === "**" || twoChar === "//") {
      tokens.push({ type: "op", value: twoChar });
      i += 2;
      continue;
    }

    if (ch === "^") {
      tokens.push({ type: "op", value: "**" });
      i += 1;
      continue;
    }

    if ("+-*/%".includes(ch)) {
      tokens.push({ type: "op", value: ch });
      i += 1;
      continue;
    }

    if ((ch >= "0" && ch <= "9") || ch === ".") {
      const rest = input.slice(i);
      const numMatch = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/.exec(rest);
      if (!numMatch) {
        throw new Error("Biểu thức không hợp lệ.");
      }
      const raw = numMatch[0];
      const value = Number(raw);
      if (Number.isNaN(value)) {
        throw new Error("Biểu thức không hợp lệ.");
      }
      tokens.push({ type: "number", value });
      i += raw.length;
      continue;
    }

    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      const rest = input.slice(i);
      const identMatch = /^[a-zA-Z_][a-zA-Z0-9_]*/.exec(rest);
      if (!identMatch) {
        throw new Error("Biểu thức không hợp lệ.");
      }
      tokens.push({ type: "ident", value: identMatch[0] });
      i += identMatch[0].length;
      continue;
    }

    throw new Error("Biểu thức không hợp lệ.");
  }

  tokens.push({ type: "eof" });
  return tokens;
}

class Parser {
  private pos = 0;

  constructor(private readonly tokens: Token[]) {}

  private peek(): Token {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    const token = this.tokens[this.pos];
    this.pos += 1;
    return token;
  }

  parse(): ExprNode {
    const node = this.parseAddSub();
    if (this.peek().type !== "eof") {
      throw new Error("Biểu thức không hợp lệ.");
    }
    return node;
  }

  private parseAddSub(): ExprNode {
    let left = this.parseMulDiv();
    while (true) {
      const tok = this.peek();
      if (tok.type === "op" && (tok.value === "+" || tok.value === "-")) {
        this.consume();
        const right = this.parseMulDiv();
        left = { kind: "binary", op: tok.value, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseMulDiv(): ExprNode {
    let left = this.parseUnary();
    while (true) {
      const tok = this.peek();
      if (
        tok.type === "op" &&
        (tok.value === "*" ||
          tok.value === "/" ||
          tok.value === "//" ||
          tok.value === "%")
      ) {
        this.consume();
        const right = this.parseUnary();
        left = { kind: "binary", op: tok.value, left, right };
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(): ExprNode {
    const tok = this.peek();
    if (tok.type === "op" && (tok.value === "+" || tok.value === "-")) {
      this.consume();
      return { kind: "unary", op: tok.value, operand: this.parseUnary() };
    }
    return this.parsePower();
  }

  private parsePower(): ExprNode {
    const base = this.parseAtom();
    const tok = this.peek();
    if (tok.type === "op" && tok.value === "**") {
      this.consume();
      const exponent = this.parseUnary();
      return { kind: "binary", op: "**", left: base, right: exponent };
    }
    return base;
  }

  private parseAtom(): ExprNode {
    const tok = this.peek();
    if (tok.type === "number") {
      this.consume();
      return { kind: "number", value: tok.value };
    }
    if (tok.type === "lparen") {
      this.consume();
      const inner = this.parseAddSub();
      if (this.peek().type !== "rparen") {
        throw new Error("Biểu thức không hợp lệ.");
      }
      this.consume();
      return inner;
    }
    if (tok.type === "ident") {
      this.consume();
      if (!(tok.value in CALC_FUNCTIONS) || this.peek().type !== "lparen") {
        throw new Error("Biểu thức không hợp lệ.");
      }
      this.consume(); // consume '('
      const arg = this.parseAddSub();
      if (this.peek().type !== "rparen") {
        throw new Error("Biểu thức không hợp lệ.");
      }
      this.consume(); // consume ')'
      return { kind: "call", fn: tok.value, arg };
    }
    throw new Error("Biểu thức không hợp lệ.");
  }
}

function ensureValidNumber(value: number): number {
  if (Number.isNaN(value)) {
    throw new Error("Biểu thức không hợp lệ.");
  }
  if (!Number.isFinite(value) || Math.abs(value) > MAX_CALC_ABS_RESULT) {
    throw new Error("Kết quả quá lớn.");
  }
  return Object.is(value, -0) ? 0 : value;
}

function evalNode(node: ExprNode, depth = 1): number {
  if (depth > MAX_CALC_AST_DEPTH) {
    throw new Error("Biểu thức quá phức tạp.");
  }

  switch (node.kind) {
    case "number":
      return ensureValidNumber(node.value);

    case "unary": {
      const val = evalNode(node.operand, depth + 1);
      return ensureValidNumber(node.op === "-" ? -val : +val);
    }

    case "call": {
      const fn = CALC_FUNCTIONS[node.fn];
      if (!fn) {
        throw new Error("Biểu thức không hợp lệ.");
      }
      const arg = evalNode(node.arg, depth + 1);
      return ensureValidNumber(fn(arg));
    }

    case "binary": {
      const left = evalNode(node.left, depth + 1);
      const right = evalNode(node.right, depth + 1);

      switch (node.op) {
        case "+":
          return ensureValidNumber(left + right);
        case "-":
          return ensureValidNumber(left - right);
        case "*":
          return ensureValidNumber(left * right);
        case "/":
          if (right === 0) throw new ZeroDivisionError();
          return ensureValidNumber(left / right);
        case "//":
          if (right === 0) throw new ZeroDivisionError();
          return ensureValidNumber(Math.floor(left / right));
        case "%": {
          if (right === 0) throw new ZeroDivisionError();
          const rem = left % right;
          return ensureValidNumber(rem === 0 ? 0 : (rem + right) % right);
        }
        case "**": {
          if (Math.abs(right) > MAX_CALC_POWER) {
            throw new Error("Số mũ quá lớn.");
          }
          if (
            Math.abs(left) > 1 &&
            right > 0 &&
            right * Math.log10(Math.abs(left)) > 100
          ) {
            throw new Error("Kết quả quá lớn.");
          }
          return ensureValidNumber(left ** right);
        }
      }
    }
  }
}

export function calculateExpression(expression: string): number {
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new Error("Biểu thức không hợp lệ.");
  }
  if (trimmed.length > MAX_CALC_EXPRESSION_LENGTH) {
    throw new Error("Biểu thức quá dài.");
  }

  const tokens = tokenize(trimmed);
  const ast = new Parser(tokens).parse();
  return evalNode(ast, 1);
}

export const calcCommand: CommandDefinition = {
  name: "calc",
  qualifiedName: "calc",
  category: "General",
  description: "Tính giá trị biểu thức toán học.",
  usage: "tcalc <biểu thức>",
  async execute(ctx: CommandContext): Promise<void> {
    if (!ctx.rawArgs) {
      throw new MissingRequiredArgumentError("expression", "calc");
    }

    try {
      const result = calculateExpression(ctx.rawArgs);
      await ctx.reply(`Kết quả: ${result}`);
    } catch (error) {
      if (error instanceof ZeroDivisionError) {
        await ctx.reply("Không thể chia cho 0.");
        return;
      }
      await ctx.reply("Biểu thức không hợp lệ. Ví dụ: `tcalc (2 + 3) * 4`");
    }
  },
};
