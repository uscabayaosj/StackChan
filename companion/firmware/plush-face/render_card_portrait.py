#!/usr/bin/env python3
"""Convert the approved companion portrait into the display card's RGB565 header."""

import argparse
from pathlib import Path
import struct

from PIL import Image, ImageColor, ImageOps


WIDTH = 128
HEIGHT = 78
STAGE = "#2B180F"
LEFT_FADE = 41
RIGHT_FADE = 12


def render(source: Path) -> bytes:
    with Image.open(source) as photo:
        portrait = ImageOps.fit(photo.convert("RGB"), (WIDTH, HEIGHT), Image.Resampling.LANCZOS, centering=(0.5, 0.13))
    fade = Image.new("L", (WIDTH, 1))
    ramp = [min(1.0, x / LEFT_FADE, (WIDTH - 1 - x) / RIGHT_FADE) for x in range(WIDTH)]
    fade.putdata([round(255 * (t * t * (3 - 2 * t))) for t in ramp])
    stage = Image.new("RGB", (WIDTH, HEIGHT), ImageColor.getrgb(STAGE))
    stage.paste(portrait, (0, 0), fade.resize(stage.size))
    return b"".join(struct.pack("<H", ((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3)) for r, g, b in stage.getdata())


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    companion = Path(__file__).resolve().parents[2]
    source = companion / "ios/Sources/Assets.xcassets/SaoirsePortrait.imageset/SaoirsePortrait.jpg"
    args.output.write_bytes(render(source))
