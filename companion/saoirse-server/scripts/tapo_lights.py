#!/usr/bin/env python3
"""Read or control the Tapo L510E bulbs explicitly configured on this Mac."""

import asyncio
import ipaddress
import json
import os
import re
import stat
import sys
from dataclasses import dataclass
from pathlib import Path


_BULB_ID = re.compile(r"light\.saoirse_tapo_[a-z0-9_]{1,67}")
_BULB_MODEL = re.compile(r"L510E?(?:\s*\([A-Z]{2}\))?")
_MAC = re.compile(r"[0-9a-f]{12}")
_PRIVATE_NETWORKS = tuple(
    ipaddress.IPv4Network(network)
    for network in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)
_JSON_LIMIT = 4096


@dataclass(frozen=True)
class Target:
    host: str
    mac: str


def _parse_json(stream):
    source = stream.read(_JSON_LIMIT + 1)
    if len(source) > _JSON_LIMIT:
        raise ValueError("JSON input is too large")
    return json.loads(source)


def _read_private(directory, name):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    with os.fdopen(os.open(directory / name, flags), "rb") as stream:
        info = os.fstat(stream.fileno())
        if (
            info.st_uid != os.getuid()
            or not stat.S_ISREG(info.st_mode)
            or stat.S_IMODE(info.st_mode) not in (0o400, 0o600)
        ):
            raise ValueError("Local Tapo configuration must be owner-only")
        return _parse_json(stream)


def _load_targets(raw):
    if not isinstance(raw, dict) or not 1 <= len(raw) <= 3:
        raise ValueError("Configure one to three Tapo bulbs")
    targets = {}
    for entity_id, target in raw.items():
        if (
            not _BULB_ID.fullmatch(entity_id)
            or not isinstance(target, dict)
            or target.keys() != {"host", "mac"}
            or not isinstance(target["host"], str)
            or not isinstance(target["mac"], str)
            or not _MAC.fullmatch(target["mac"])
        ):
            raise ValueError("Invalid local bulb target")
        ip = ipaddress.IPv4Address(target["host"])
        if not any(ip in network for network in _PRIVATE_NETWORKS):
            raise ValueError("Bulb addresses must be local IPv4 addresses")
        targets[entity_id] = Target(str(ip), target["mac"])
    if len({target.host for target in targets.values()}) != len(targets) or len(
        {target.mac for target in targets.values()}
    ) != len(targets):
        raise ValueError("Bulb addresses and MAC pins must be unique")
    return targets


def _requested_ids(command, targets):
    if not isinstance(command, dict):
        raise ValueError("Invalid bulb command")
    action = command.get("action")
    if action == "list" and command.keys() == {"action", "ids"}:
        ids = command["ids"]
        if (
            isinstance(ids, list)
            and 1 <= len(ids) <= len(targets)
            and all(isinstance(entity_id, str) and entity_id in targets for entity_id in ids)
            and len(set(ids)) == len(ids)
        ):
            return ids
    elif action in ("read", "on", "off", "brightness"):
        entity_id = command.get("id")
        if isinstance(entity_id, str) and entity_id in targets:
            if action != "brightness" and command.keys() == {"action", "id"}:
                return [entity_id]
            brightness = command.get("brightnessPercent")
            if (
                action == "brightness"
                and command.keys() == {"action", "id", "brightnessPercent"}
                and type(brightness) is int
                and 0 <= brightness <= 100
            ):
                return [entity_id]
    raise ValueError("Unsupported or unapproved bulb command")


async def _read_bulb(bulb, entity_id, target):
    # Read the raw payload to avoid requiring unrelated firmware-specific fields.
    info = await bulb.get_device_info_json()
    mac = re.sub(r"[:-]", "", info["mac"]).lower()
    if not _BULB_MODEL.fullmatch(info["model"].strip().upper()) or mac != target.mac:
        raise ValueError("Bulb identity did not match its local configuration")
    if type(info["device_on"]) is not bool:
        raise ValueError("Invalid bulb state")
    if not info["device_on"]:
        return {"id": entity_id, "state": "off"}
    row = {"id": entity_id, "state": "on"}
    brightness = info.get("brightness")
    if type(brightness) is int and 1 <= brightness <= 100:
        row["brightnessPercent"] = brightness
    return row


async def _read_or_write(client, entity_id, target, action, brightness):
    unavailable = {"id": entity_id, "state": "unavailable"}
    read_only = action in ("list", "read")
    try:
        async with asyncio.timeout(3 if read_only else 6.5):
            bulb = await client.l510(target.host)
            measured = await _read_bulb(bulb, entity_id, target)
            if read_only:
                return measured

            expected = "off" if action == "off" or brightness == 0 else "on"
            try:
                if expected == "off":
                    await bulb.off()
                elif action == "brightness":
                    # This driver turns the bulb on while setting brightness in one request.
                    await bulb.set_brightness(brightness)
                else:
                    await bulb.on()
            except Exception:
                # A lost response is ambiguous. Only retry reads, never the write.
                pass

            measured = unavailable
            for delay in (0, 0.2, 0.5, 0.8):
                if delay:
                    await asyncio.sleep(delay)
                measured = await _read_bulb(bulb, entity_id, target)
                if measured["state"] != expected:
                    continue
                if action != "brightness" or expected == "off":
                    break
                actual = measured.get("brightnessPercent")
                if actual is not None and abs(actual - brightness) <= 1:
                    break
            return measured
    except Exception:
        return unavailable


async def _perform(client, command, targets, requested):
    return await asyncio.gather(
        *(
            _read_or_write(client, entity_id, targets[entity_id], command["action"], command.get("brightnessPercent"))
            for entity_id in requested
        )
    )


def main():
    from tapo import ApiClient

    directory = Path(sys.argv[1])
    info = directory.lstat()
    if (
        info.st_uid != os.getuid()
        or not stat.S_ISDIR(info.st_mode)
        or stat.S_IMODE(info.st_mode) != 0o700
    ):
        raise ValueError("Local Tapo directory must be owner-only")
    targets = _load_targets(_read_private(directory, "targets.json"))
    command = _parse_json(sys.stdin.buffer)
    requested = _requested_ids(command, targets)
    login = _read_private(directory, "login.json")
    if (
        not isinstance(login, dict)
        or login.keys() != {"username", "password"}
        or not all(isinstance(field, str) and 1 <= len(field) <= 512 for field in login.values())
    ):
        raise ValueError("Invalid local Tapo login")
    client = ApiClient(login["username"], login["password"], timeout_s=3)
    sys.stdout.write(json.dumps(asyncio.run(_perform(client, command, targets, requested))))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Driver errors can carry private values. Do not forward them to the bridge.
        sys.stderr.write("Local Tapo bulb request failed.\n")
        sys.exit(1)
