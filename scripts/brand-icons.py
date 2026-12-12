"""HearthCade's logo files, drawn from the four master pictures in brand/source/: glossy spheres on transparency,
1240px square (the owner's 2048px originals, cropped to the sphere with a few pixels to spare).

Which colour belongs to which site:
  red    hearthcade.com (Play): the platform's own mark, also the emails, the desktop app and Stripe
  blue   creator.hearthcade.com (Creator)
  yellow admin.hearthcade.com (Admin)
  green  spare, not used yet

Every file is the master scaled down proportionally. Where the page shows through (the mark beside the site name,
favicons, the email header) the sphere stands alone on transparency; app icons put it on the dark tile (#1a1921) at
the size the originals had it, 60% of the tile, which also keeps it inside the maskable safe zone.

Run after changing a master: python3 scripts/brand-icons.py
Then node scripts/splash.mjs for the iPhone and iPad launch screens and the share images, which draw favicon.svg.
"""
import base64
import io
import pathlib

from PIL import Image, ImageDraw

ROOT = pathlib.Path(__file__).resolve().parent.parent
SRC = ROOT / 'brand' / 'source'
ICONS = ROOT / 'web' / 'public' / 'icons'
PUBLIC = ROOT / 'web' / 'public'
DESKTOP = ROOT / 'desktop' / 'src-tauri' / 'icons'
OUT = ROOT / 'brand'

SITES = {'play': 'red', 'creator': 'blue', 'admin': 'yellow'}
TILE_BG = (26, 25, 33)   # #1a1921, the background the logos were drawn on
SPHERE_SHARE = 1230 / 2048  # the sphere's width as a share of the tile, as in the originals


def cutout(colour):
    """The sphere alone on transparency, square."""
    return Image.open(SRC / f'{colour}.png').convert('RGBA')


def scaled(im, size):
    return im.resize((size, size), Image.LANCZOS)


def tile(colour, size, round_corners):
    """The sphere as an app icon on the dark tile, with corners rounded like the old icons (rx 18/64) where asked."""
    k = 4  # draw large and shrink, for smooth edges
    big = size * k
    im = Image.new('RGBA', (big, big), TILE_BG + (255,))
    sphere = cutout(colour)
    d = round(big * SPHERE_SHARE * sphere.width / 1230)
    im.alpha_composite(sphere.resize((d, d), Image.LANCZOS), ((big - d) // 2, (big - d) // 2))
    im = im.resize((size, size), Image.LANCZOS)
    if not round_corners:
        return im.convert('RGB')
    mask = Image.new('L', (big, big), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, big - 1, big - 1), radius=round(big * 18 / 64), fill=255)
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

    # Stripe branding (Settings > Branding): the square icon (the logo with the name is drawn by scripts/splash.mjs)
    save_png(tile('red', 512, False), OUT / 'stripe' / 'icon-512.png')
    print('brand files written')


if __name__ == '__main__':
    main()
