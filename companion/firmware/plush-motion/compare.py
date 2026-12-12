"""Check the captured display against pixel data in the real packed atlas."""

import array
import csv
import hashlib
import mmap
import re
import zlib
from pathlib import Path
from contextlib import ExitStack
from collections import Counter

root = Path(__file__).resolve().parent
baseline = root / "baseline"
candidate = root / "candidate"
buffers = {}
stack = ExitStack()


def read(p):
    stream = stack.enter_context(p.open("rb"))
    size = p.stat().st_size
    assert size == 379 * 320 * 240 * 2, (p, size)
    return stack.enter_context(mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ))


def region(buf, n, x, y, w, h):
    start = n * 153600 + (y * 320 + x) * 2
    return b"".join(buf[start + 640 * i : start + 640 * i + 2 * w] for i in range(h))


def pixel_deltas(folder):
    stage = folder.name
    actual = read(folder / "frames.rgb565")
    buffers[stage] = actual
    full = read(folder / "full/frames.rgb565")
    repeat = read(folder / "repeat/frames.rgb565")
    assert hashlib.sha256(actual).digest() == hashlib.sha256(repeat).digest()
    discrepancy = {}
    for n in range(379):
        start = n * 153600
        left = actual[start : start + 153600]
        right = full[start : start + 153600]
        if left == right:
            continue
        one = array.array("H", left)
        two = array.array("H", right)
        for i, (a, b) in enumerate(zip(one, two)):
            if a != b:
                y, x = divmod(i, 320)
                assert 354 <= n < 376 and 255 <= x <= 315 and 20 <= y <= 100, (stage, n, x, y)
                discrepancy[n, x, y] = (a, b)
    d = Counter(k[0] for k in discrepancy)
    print(
        f"PASS {stage}: identical repeat and forced redraw outside moving heart. Inside heart: {len(discrepancy)} differing pixels over {len(d)} frames, max {max(d.values(), default=0)} in a frame"
    )
    return discrepancy


a = pixel_deltas(baseline)
b = pixel_deltas(candidate)
assert a == b, "new build changed full vs partial disagreement"
print("PASS identical heart interpolation differences in both versions")
old = buffers["baseline"]
new = buffers["candidate"]
assert (baseline / "plush_frames.h").read_bytes() == (candidate / "plush_frames.h").read_bytes()
assert (baseline / "saoirse_plush.bin").read_bytes() == (candidate / "saoirse_plush.bin").read_bytes()
atlas = zlib.decompress((baseline / "saoirse_plush.bin").read_bytes())
entries = re.findall(
    r"\{(\d+), (\d+), (\d+), (\d+), (\d+), false\},\s*// (\w+)",
    (baseline / "plush_frames.h").read_text(),
)
tiles = {name: tuple(map(int, (x, y, w, h, off))) for x, y, w, h, off, name in entries}


def expected(name, roi):
    x, y, w, h, offset = tiles[name]
    X, Y, W, H = roi
    assert x <= X and y <= Y and x + w >= X + W and y + h >= Y + H
    p = offset + 2 * ((Y - y) * w + X - x)
    return b"".join(atlas[p + i * w * 2 : p + i * w * 2 + W * 2] for i in range(H))


eyes = (102, 86, 49, 30)  # include margins above the cheek and mouth overlays
mouth = (140, 116, 40, 29)  # avoid mic overlap on last row
mic = (104, 145, 48, 30)


def is_tile(buf, n, roi, name):
    for window in [eyes, (172, 86, 49, 30)] if roi == eyes else [roi]:
        got = region(buf, n, *window)
        target = expected(name, window)
        if buf is new and name in {"Blink", "ListeningBlink", "ReplyEyes", "ReplyBlink", "GiggleEyes"}:
            # Only the light fabric is blended. Every ink pixel in either
            # image must match, including any remnant of the raised eyes.
            for i, (a, b) in enumerate(zip(array.array("H", got), array.array("H", target))):
                if min(a, b) >> 11 < 24:
                    assert a == b, ("eye detail", n, window, name, i)
            continue
        assert got == target, (n, window, name, sum(a != b for a, b in zip(got, target)))


def check_blink(reference, frames, centres, radius, bottom=130):
    # Check the full 128-pixel strip, independent of the renderer's crop.
    # Blush moves below y=115 during a giggle. Speech has its own mouth tile.
    strip = (96, 84, 128, bottom - 84)
    base = array.array("H", region(new, reference, *strip))
    for n in frames:
        current = array.array("H", region(new, n, *strip))
        changed = [0, 0]
        for i, (a, b) in enumerate(zip(base, current)):
            if a == b:
                continue
            x, y = 96 + i % 128, 84 + i // 128
            if 140 <= x < 180 and y >= 116:
                continue
            side = int(x >= 160)
            cx, cy = centres[side]
            assert (x - cx) ** 2 + (y - cy) ** 2 < radius**2, ("fabric changed", reference, n, x, y)
            changed[side] += 1
        assert min(changed) > 50, ("missing eye movement", n, changed)


neutral = ((122, 113), (196, 113))
check_blink(45, [46, 47, 48], neutral, 12)
check_blink(176, [172, 173, 174, 177, 178, 179], neutral, 12)
check_blink(268, [269, 270], ((120, 111), (195, 109)), 14)
check_blink(327, [328, 329], ((124, 111), (199, 114)), 12)
check_blink(355, [356, 357, 364, 365, 366], neutral, 12, bottom=116)
print("PASS both eyes move with zero fabric changes outside the lids in 18 blink and giggle frames")


for n, y in [
    (0, 181),
    (10, 181),
    (11, 180),
    (21, 180),
    (22, 179),
    (47, 179),
    (48, 180),
    (62, 180),
    (63, 181),
]:
    for x in (32, 224):
        assert region(new, n, x, 187, 64, 20) == region(old, 0, x, y + 6, 64, 20), (
            "shoulder rows",
            n,
            y,
        )
    assert region(new, n, 96, 187, 128, 20) == region(old, 0, 96, 187, 128, 20), ("chest shifted", n)
for n in [11, 22, 49, 54]:
    assert region(new, n, 0, 0, 320, 187) == region(old, n, 0, 0, 320, 187), (
        "face moved during shoulder motion",
        n,
    )
    assert region(new, n, 0, 207, 320, 33) == region(old, n, 0, 207, 320, 33), ("lower edge moved", n)
print("PASS 1 and 2 px shoulder shift with unchanged upper portrait and lower edge")
# The eye windows must include the high, tilted thinking gaze. A lower
# clipping edge could leave dots above the eyes during speech or a blink.
for n in [303, 311, 315, 328]:
    for x in (102, 174):
        assert region(new, n, x, 84, 44, 3) == region(new, 283, x, 84, 44, 3)
    assert all(
        int.from_bytes(region(new, n, x, y, 1, 1), "little") >> 11 > 12
        for y in range(86, 98)
        for x in range(106, 213)
    ), ("stray brow pixels", n)
for n, tile in [
    (46, "Blink"),
    (47, "Blink"),
    (48, "SoftEyes"),
    (49, "Background"),
    (172, "Blink"),
    (174, "SoftEyes"),
    (175, "Background"),
    (176, "Background"),
    (177, "Blink"),
    (178, "Blink"),
    (179, "SoftEyes"),
    (180, "Background"),
    (63, "GlanceLeft"),
    (73, "GlanceLeft"),
    (74, "Background"),
    (92, "GlanceRight"),
    (103, "Background"),
    (144, "GlanceUp"),
    (155, "Background"),
]:
    is_tile(new, n, eyes, tile)
for n in [48, 174, 177, 178, 179]:
    is_tile(old, n, eyes, "Background")
is_tile(old, 74, eyes, "GlanceLeft")
print("PASS eased reopening, second blink and held-glance release")
for n in range(255, 260):
    # The speaker cue shares the standby gaze. Check both pupils and the
    # tilted fabric across the entire strip, including the old crop edges.
    strip = (96, 84, 128, 46)
    gaze = array.array("H", expected("GlanceLeft", strip))
    base = array.array("H", expected("Background", strip))
    head = array.array("H", expected("ListeningHead", strip))
    actual = array.array("H", region(new, n, *strip))
    for i, pixel in enumerate(actual):
        x, y = 96 + i % 128, 84 + i // 128
        cx, cy = (120, 111) if x < 160 else (195, 109)
        pupil = (x - cx) ** 2 + (y - cy) ** 2 <= 12**2
        target = gaze[i] if pupil or gaze[i] != base[i] else head[i]
        assert pixel == target, ("speaker glance", n, x, y)
    is_tile(old, n, eyes, "ListeningHead")
for n in [260, 261, 267, 268, 271]:
    is_tile(new, n, eyes, "ListeningHead")
for n in [269, 270]:
    is_tile(new, n, eyes, "ListeningBlink")
for n in [328, 329]:
    is_tile(new, n, eyes, "ReplyBlink")
for n in range(283, 301):
    is_tile(new, n, eyes, "ThinkingHead")
for n in range(301, 310):
    is_tile(new, n, eyes, "ReplyEyes")
    is_tile(new, n, mouth, "ClosedMouth")
    is_tile(old, n, eyes, "ThinkingHead")
print("PASS first 330 ms speaker cue, listening blink and thinking pause")


def transitions(buf):
    names = ["ClosedMouth", "SmallMouth", "OpenMouth"]
    ids = {expected(name, mouth): i for i, name in enumerate(names)}
    changes = []
    previous = None
    for n in range(310, 350):
        pose = ids[region(buf, n, *mouth)]
        is_tile(buf, n, mic, ["LowMic", "MediumMic", "BrightMic"][pose])
        if pose != previous:
            changes.append((n, pose))
            previous = pose
    return changes


before = transitions(old)
after = transitions(new)
assert after == [
    (310, 0),
    (311, 1),
    (312, 2),
    (323, 1),
    (325, 0),
    (329, 1),
    (339, 0),
    (342, 1),
    (343, 2),
    (346, 1),
    (347, 0),
], after
print(
    f"PASS matched mouth/mic and quiet pauses. Changes after initial speaking pose {len(before) - 1} -> {len(after) - 1}."
)
for n in range(354, 371):
    is_tile(new, n, eyes, "GiggleEyes" if n in [356, 357, 364, 365, 366] else "HappyEyes")
    is_tile(old, n, eyes, "GiggleEyes" if n in [356, 357] else "HappyEyes")
print("PASS giggle has two distinct eye squeezes")
counts = {}
for folder in [baseline, candidate]:
    with (folder / "frames.csv").open() as f:
        fields = list(csv.DictReader(f))
    assert all(int(x["ms"]) == i * 66 and int(x["frame"]) == i for i, x in enumerate(fields))
    if folder == baseline:
        inputs = [[x[k] for k in ["ms", "state", "weight", "blink", "status"]] for x in fields]
    else:
        assert inputs == [[x[k] for k in ["ms", "state", "weight", "blink", "status"]] for x in fields]
    totals = Counter()
    for row in fields:
        totals[row["state"]] += int(row["flushed_pixels"])
        totals["all"] += int(row["flushed_pixels"])
    counts[folder.name] = totals
for state, value in counts["baseline"].items():
    value2 = counts["candidate"][state]
    print(f"{state}: {value} -> {value2} flushed pixels ({100 * (value2 / value - 1):+.2f}%)")
assert counts["candidate"]["speaking"] < counts["baseline"]["speaking"]
assert counts["candidate"]["all"] <= counts["baseline"]["all"]
stack.close()
