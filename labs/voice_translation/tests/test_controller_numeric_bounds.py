"""Controller numeric validation must never leak integer conversion errors."""
import unittest
from types import SimpleNamespace

from labs.voice_translation.endpoint_control import ControlError, EndpointController


class ControllerNumericBounds(unittest.TestCase):
    def test_lifetime_rejects_huge_integer_as_value_error(self):
        with self.assertRaises(ValueError):
            EndpointController(SimpleNamespace(routes={"incoming": None}),
                               view_lifetime_s=10**1000)

    def test_clock_huge_integer_is_fixed_control_error(self):
        controller = EndpointController(SimpleNamespace(routes={"incoming": None}),
                                        clock=lambda: 10**1000)
        with self.assertRaisesRegex(ControlError, "^control_clock_unavailable$"):
            controller.view()

    def test_seconds_rejects_unrepresentable_values_and_keeps_boundaries(self):
        for value in (10**1000, -10**1000, float("inf"), float("nan"), True, -1, 16):
            with self.subTest(value=type(value)):
                self.assertIsNone(EndpointController._seconds(value))
        for value in (0, 0.5, 15):
            self.assertEqual(EndpointController._seconds(value), float(value))
