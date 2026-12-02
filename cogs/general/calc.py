import ast
import math
import operator

from discord.ext import commands


CALC_OPERATORS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
    ast.USub: operator.neg,
    ast.UAdd: operator.pos,
}

CALC_FUNCTIONS = {
    "sqrt": math.sqrt,
}

MAX_CALC_POWER = 100
MAX_CALC_ABS_RESULT = 10**100
MAX_CALC_EXPRESSION_LENGTH = 200
MAX_CALC_AST_DEPTH = 30


def _ensure_valid_number(value):
    if isinstance(value, complex):
        raise ValueError("Biểu thức không hợp lệ.")
    if isinstance(value, float) and (math.isnan(value) or math.isinf(value)):
        raise ValueError("Kết quả quá lớn.")
    if abs(value) > MAX_CALC_ABS_RESULT:
        raise ValueError("Kết quả quá lớn.")
    return value


def calculate_expression(expression: str):
    expression = expression.strip()
    if len(expression) > MAX_CALC_EXPRESSION_LENGTH:
        raise ValueError("Biểu thức quá dài.")

    expression = expression.replace("^", "**")
    tree = ast.parse(expression, mode="eval")

    def eval_node(node, depth: int = 0):
        if depth > MAX_CALC_AST_DEPTH:
            raise ValueError("Biểu thức quá phức tạp.")

        if isinstance(node, ast.Expression):
            return eval_node(node.body, depth + 1)

        if (
            isinstance(node, ast.Constant)
            and isinstance(node.value, (int, float))
            and not isinstance(node.value, bool)
        ):
            return _ensure_valid_number(node.value)

        if isinstance(node, ast.BinOp) and type(node.op) in CALC_OPERATORS:
            left = eval_node(node.left, depth + 1)
            right = eval_node(node.right, depth + 1)
            if isinstance(node.op, ast.Pow):
                if abs(right) > MAX_CALC_POWER:
                    raise ValueError("Số mũ quá lớn.")
                if (
                    abs(left) > 1
                    and right > 0
                    and right * math.log10(abs(left)) > 100
                ):
                    raise ValueError("Kết quả quá lớn.")

            result = CALC_OPERATORS[type(node.op)](left, right)
            return _ensure_valid_number(result)

        if isinstance(node, ast.UnaryOp) and type(node.op) in CALC_OPERATORS:
            result = CALC_OPERATORS[type(node.op)](eval_node(node.operand, depth + 1))
            return _ensure_valid_number(result)

        if (
            isinstance(node, ast.Call)
            and isinstance(node.func, ast.Name)
            and node.func.id in CALC_FUNCTIONS
            and len(node.args) == 1
            and not node.keywords
        ):
            result = CALC_FUNCTIONS[node.func.id](eval_node(node.args[0], depth + 1))
            return _ensure_valid_number(result)

        raise ValueError("Biểu thức không hợp lệ.")

    return eval_node(tree)


class CalcCommand:
    @commands.command()
    async def calc(
        self,
        ctx,
        *,
        expression: str = commands.parameter(
            description="Biểu thức cần tính, ví dụ: (2 + 3) * 4 hoặc sqrt(9)."
        ),
    ):
        try:
            result = calculate_expression(expression)
        except ZeroDivisionError:
            await ctx.reply("Không thể chia cho 0.", mention_author=False)
            return
        except (
            SyntaxError,
            ValueError,
            TypeError,
            OverflowError,
            RecursionError,
        ):
            await ctx.reply(
                "Biểu thức không hợp lệ. Ví dụ: `tcalc (2 + 3) * 4`",
                mention_author=False,
            )
            return

        await ctx.reply(f"Kết quả: {result}", mention_author=False)
