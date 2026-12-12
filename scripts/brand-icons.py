"""HearthCade's logo files, drawn from the four master pictures in brand/source/ (2048px glossy spheres on #1a1921).

Which colour belongs to which site:
  red    hearthcade.com (Play): the platform's own mark, also the emails, the desktop app and Stripe
  blue   creator.hearthcade.com (Creator)
  yellow admin.hearthcade.com (Admin)
  green  spare, not used yet

Every file is the master scaled down proportionally. Where a picture sits on a tile (app icons, the Home Screen, the
desktop app) it keeps the master's own dark background; where the page shows through (the mark beside the site name,
favicons, the email header) the dark background is cut away along the sphere's edge.

Run after changing a master: python3 scripts/brand-icons.py
Then node scripts/splash.mjs for the iPhone and iPad launch screens and the share images, which draw favicon.svg.
"""
import base64
import io
import pathlib

import numpy as np
from PIL import Image, ImageDraw

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / 'brand' / 'source'
ICONS = ROOT / 'web' / 'public' / 'icons'
PUBLIC = ROOT / 'web' / 'public'
DESKTOP = ROOT / 'desktop' / 'src-tauri' / 'icons'
OUT = ROOT / 'brand'

SITES = {'play': 'red', 'creator': 'blue', 'admin': 'yellow'}
# The sphere in every master: a circle centred on the picture, 1230px across (measured, the same in all four).
CENTER, RADIUS = 1023.5, 614.5


def master(colour):
    return Image.open(SRC / f'{colour}.jpg').convert('RGB')


def cutout(colour):
    """The sphere alone on transparency, cropped to its circle (square, 1230px)."""
    im = master(colour).convert('RGBA')
    n = im.width
    yy, xx = np.mgrid[0:n, 0:n].astype(np.float32) + 0.5
    dist = np.sqrt((xx - CENTER - 0.5) ** 2 + (yy - CENTER - 0.5) ** 2)
    # Pull the edge in by a pixel so no dark fringe of the background is left on the rim; soft over 1.5px.
    alpha = np.clip((RADIUS - 1 - dist) / 1.5 + 0.5, 0, 1)
    a = np.asarray(im).copy()
    a[..., 3] = (alpha * 255).astype(np.uint8)
    out = Image.fromarray(a, 'RGBA')
    lo, hi = int(CENTER - RADIUS), int(CENTER + RADIUS) + 1
    return out.crop((lo, lo, hi, hi))


def scaled(im, size):
    return im.resize((size, size), Image.LANCZOS)


def tile(colour, size, round_corners):
    """The master as an app icon: the whole square scaled down, with corners rounded like the old icons (rx 18/64)."""
    im = scaled(master(colour), size).convert('RGBA')
    if not round_corners:
        return im.convert('RGB')
    k = 4  # draw the corner mask large and shrink it, for smooth corners
    mask = Image.new('L', (size * k, size * k), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size * k - 1, size * k - 1), radius=round(size * k * 18 / 64), fill=255)
    im.putalpha(mask.resize((size, size), Image.LANCZOS))
    return im


def save_png(im, path):
    path.parent.mkdir(parents=True, exist_ok=True)
    im.save(path, optimize=True)


def favicon_svg(sphere):
    """An SVG favicon holding the cut-out sphere (a 96px PNG, sharp up to 3x at 32px), so /favicon.svg keeps working."""
    buf = io.BytesIO()
    scaled(sphere, 96).save(buf, 'PNG', optimize=True)
    b64 = base64.b64encode(buf.getvalue()).decode()
    return ('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">'
            f'<image width="64" height="64" href="data:image/png;base64,{b64}"/></svg>\n')


def main():
    for site, colour in SITES.items():
        sphere = cutout(colour)
        # the mark beside the site name, the splash and the email header (shown at most ~84px, so 256px covers 3x)
        save_png(scaled(sphere, 256), ICONS / f'mark-{site}.png')
        # web app manifest and Home Screen
        save_png(tile(colour, 192, True), ICONS / f'{"icon" if site == "play" else site}-192.png')
        save_png(tile(colour, 512, True), ICONS / f'{"icon" if site == "play" else site}-512.png')
        save_png(tile(colour, 512, False), ICONS / f'{"maskable" if site == "play" else site + "-maskable"}-512.png')
        save_png(tile(colour, 180, False), ICONS / ('apple-touch-icon.png' if site == 'play' else f'{site}-apple-touch.png'))
        # favicons: /favicon.svg and /favicon.ico answer with the site's own (src/index.ts)
        (PUBLIC / f'favicon{"" if site == "play" else "-" + site}.svg').write_text(favicon_svg(sphere))
        scaled(sphere, 256).save(PUBLIC / f'favicon{"" if site == "play" else "-" + site}.ico', sizes=[(16, 16), (32, 32), (48, 48)])

    # desktop app (Tauri): the Play mark on its tile
    for name, size in [('32x32.png', 32), ('128x128.png', 128), ('128x128@2x.png', 256), ('icon.png', 512)]:
        save_png(tile('red', size, True), DESKTOP / name)
    big = tile('red', 1024, True)
    big.save(DESKTOP / 'icon.ico', sizes=[(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)])
    big.save(DESKTOP / 'icon.icns')

    # Stripe branding (Settings > Branding): a square icon and a logo, uploaded once by hand or through the API
    save_png(tile('red', 512, False), OUT / 'stripe' / 'icon-512.png')
    save_png(scaled(cutout('red'), 512), OUT / 'stripe' / 'logo-512.png')
    print('brand files written')


if __name__ == '__main__':
    main()
