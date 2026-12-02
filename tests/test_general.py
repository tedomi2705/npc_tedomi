import unittest
from unittest.mock import AsyncMock, MagicMock, patch

import discord

from cogs.general.calc import calculate_expression
from cogs.general.pick import PICK_ALIASES, PickCommand
from cogs.general.qr import QR_TARGETS, DEFAULT_QR_URL, normalize_qr_query, resolve_qr_url
from cogs.general.roll import RollCommand


class CalcTests(unittest.TestCase):
    def test_valid_expressions(self):
        self.assertEqual(calculate_expression("(2 + 3) * 4"), 20)
        self.assertEqual(calculate_expression("2 ^ 5"), 32)
        self.assertEqual(calculate_expression("sqrt(9)"), 3.0)

    def test_rejects_booleans_and_complex(self):
        with self.assertRaises(ValueError):
            calculate_expression("True + 1")
        with self.assertRaises(ValueError):
            calculate_expression("(-1) ^ 0.5")

    def test_rejects_huge_power_and_deep_nesting(self):
        with self.assertRaises(ValueError):
            calculate_expression("(10 ^ 99) ^ 99")
        deep_expr = " + ".join(["1"] * 35)
        with self.assertRaises(ValueError):
            calculate_expression(deep_expr)

    def test_zero_division(self):
        with self.assertRaises(ZeroDivisionError):
            calculate_expression("10 / 0")


class QrTests(unittest.TestCase):
    def test_normalize_qr_query(self):
        self.assertEqual(normalize_qr_query("  Đương "), "duong")
        self.assertEqual(normalize_qr_query("Ỏn"), "on")
        self.assertEqual(
            normalize_qr_query("<@!466503036316155915>"),
            "<@466503036316155915>",
        )

    def test_resolve_qr_url(self):
        td_url = QR_TARGETS[0][1]
        meo_url = QR_TARGETS[1][1]
        on_url = QR_TARGETS[3][1]

        self.assertEqual(resolve_qr_url(None), DEFAULT_QR_URL)
        self.assertEqual(resolve_qr_url("đương"), td_url)
        self.assertEqual(resolve_qr_url("ỏn"), on_url)
        self.assertEqual(resolve_qr_url("<@!466503036316155915>"), td_url)
        self.assertEqual(resolve_qr_url("cho qr meo"), meo_url)
        self.assertIsNone(resolve_qr_url("khong"))
        self.assertIsNone(resolve_qr_url("minh"))


class RollCommandTests(unittest.IsolatedAsyncioTestCase):
    async def test_roll_supports_spaces_and_validates_bounds(self):
        cog = RollCommand()

        ctx_ok = MagicMock(reply=AsyncMock())
        with patch("cogs.general.roll.random.randint", return_value=42) as mock_rand:
            await cog.roll.callback(cog, ctx_ok, choices="1, 100")
        mock_rand.assert_called_once_with(1, 100)
        ctx_ok.reply.assert_awaited_once_with("Bạn đã lắc được: 42", mention_author=False)

        ctx_bad = MagicMock(reply=AsyncMock())
        await cog.roll.callback(cog, ctx_bad, choices="abc")
        ctx_bad.reply.assert_awaited_once_with(
            "Cú pháp: `troll [số_đầu],[số_cuối]`", mention_author=False
        )

        ctx_range = MagicMock(reply=AsyncMock())
        await cog.roll.callback(cog, ctx_range, choices="10, 5")
        ctx_range.reply.assert_awaited_once_with(
            "Số đầu phải nhỏ hơn số cuối.", mention_author=False
        )


class PickCommandTests(unittest.IsolatedAsyncioTestCase):
    def test_aliases_match_expected_set(self):
        expected = {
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
        }
        self.assertEqual(set(PICK_ALIASES), expected)
        self.assertEqual(len(PICK_ALIASES), len(expected))

    async def test_pick_disables_allowed_mentions(self):
        cog = PickCommand()
        ctx = MagicMock(reply=AsyncMock())

        await cog.pick.callback(cog, ctx, choices="@everyone")

        ctx.reply.assert_awaited_once()
        args, kwargs = ctx.reply.call_args
        self.assertEqual(args[0], "Tôi chọn: @everyone")
        self.assertFalse(kwargs["mention_author"])
        allowed = kwargs["allowed_mentions"]
        self.assertIsInstance(allowed, discord.AllowedMentions)
        self.assertFalse(allowed.everyone)
        self.assertFalse(allowed.users)
        self.assertFalse(allowed.roles)


if __name__ == "__main__":
    unittest.main()
