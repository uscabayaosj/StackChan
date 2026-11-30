import os
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from tapo_lights import Target, _load_targets, _perform, _read_private, _requested_ids


ENTITY = "light.saoirse_tapo_test"
TARGET = Target("192.168.1.2", "001122334455")
OFF = {"model": "L510E(EU)", "mac": "00-11-22-33-44-55", "device_on": False}
ON = {**OFF, "device_on": True, "brightness": 42}


class Bulb:
    def __init__(self, samples, lose_ack=False):
        self.samples = iter(samples)
        self.writes = []
        self.lose_ack = lose_ack

    async def get_device_info_json(self):
        return next(self.samples)

    async def on(self):
        self.writes.append("on")
        if self.lose_ack:
            raise OSError("Reply lost")

    async def off(self):
        self.writes.append("off")

    async def set_brightness(self, value):
        self.writes.append(value)


class LocalClient:
    def __init__(self, bulb):
        self.bulb = bulb

    async def l510(self, address):
        assert address == TARGET.host
        return self.bulb


class TapoLightsTest(unittest.IsolatedAsyncioTestCase):
    async def run_command(self, bulb, **command):
        targets = {ENTITY: TARGET}
        requested = _requested_ids(command, targets)
        return (await _perform(LocalClient(bulb), command, targets, requested))[0]

    async def test_fresh_read_uses_measured_state_and_brightness(self):
        bulb = Bulb([{**ON, "model": "L510"}])
        result = await self.run_command(bulb, action="list", ids=[ENTITY])
        self.assertEqual(result, {"id": ENTITY, "state": "on", "brightnessPercent": 42})
        self.assertEqual(bulb.writes, [])

    async def test_lost_acknowledgement_only_repeats_the_reads(self):
        bulb = Bulb([OFF, OFF, ON], lose_ack=True)
        result = await self.run_command(bulb, action="on", id=ENTITY)
        self.assertEqual(result, {"id": ENTITY, "state": "on", "brightnessPercent": 42})
        self.assertEqual(bulb.writes, ["on"])

    async def test_model_and_mac_must_match_before_any_write(self):
        for changed in ({"model": "L530E"}, {"model": "L510A"}, {"mac": "FF-11-22-33-44-55"}):
            with self.subTest(changed=changed):
                bulb = Bulb([{**OFF, **changed}])
                result = await self.run_command(bulb, action="on", id=ENTITY)
                self.assertEqual(result, {"id": ENTITY, "state": "unavailable"})
                self.assertEqual(bulb.writes, [])

    async def test_zero_brightness_is_one_off_request(self):
        bulb = Bulb([ON, OFF])
        result = await self.run_command(bulb, action="brightness", id=ENTITY, brightnessPercent=0)
        self.assertEqual(result, {"id": ENTITY, "state": "off"})
        self.assertEqual(bulb.writes, ["off"])

    def test_only_pinned_private_ip_and_configured_actions(self):
        for host in ("example.com", "127.0.0.1", "169.254.1.1", "2001:db8::1", "8.8.8.8"):
            with self.subTest(host=host), self.assertRaises(ValueError):
                _load_targets({ENTITY: {"host": host, "mac": TARGET.mac}})
        with self.assertRaises(ValueError):
            _requested_ids({"action": "off", "id": "light.other"}, {ENTITY: TARGET})
        with self.assertRaises(ValueError):
            _requested_ids({"action": "brightness", "id": ENTITY, "brightnessPercent": True}, {ENTITY: TARGET})

    def test_private_file_is_owner_owned_and_never_follows_links(self):
        with tempfile.TemporaryDirectory() as directory:
            target = Path(directory) / "login.json"
            target.write_text("{}")
            os.chmod(target, 0o600)
            self.assertEqual(_read_private(target.parent, target.name), {})
            alias = target.parent / "linked.json"
            alias.symlink_to(target)
            with self.assertRaises(OSError):
                _read_private(alias.parent, alias.name)
            os.chmod(target, 0o644)
            with self.assertRaises(ValueError):
                _read_private(target.parent, target.name)


if __name__ == "__main__":
    unittest.main()
