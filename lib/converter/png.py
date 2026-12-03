from pathlib import Path

from PIL import Image

SCALE = 2

temp_dir = Path(__file__).resolve().parents[2] / "temp"
im = Image.open(temp_dir / "w.webp").convert("RGBA")
if SCALE > 1:
    im = im.resize((im.width * SCALE, im.height * SCALE),
                   resample=Image.LANCZOS)
im.save(temp_dir / "w.png", "PNG")
