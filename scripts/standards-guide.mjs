// Writes web/public/guides/standards.md from the standards registry. Regenerate its PNG templates with Playwright:
//   node scripts/standards-guide.mjs --image        (in-game safe area)
//   node scripts/standards-guide.mjs --cover-image  (store cover)
// STANDARDS_CHROMIUM_PATH can point to an installed browser.
// tests/standards.mjs fails when the committed guide is not what the registry renders.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { COVER, safeRect } from '../src/cover-spec.js';
import { NUMBERS, renderStandards, safeAreaSvg } from '../src/standards.js';

function coverTemplateSvg() {
  const { width, height } = COVER;
  const { left, top, right, bottom } = safeRect();
  const { aspect, wide_aspect: wideAspect, search_thumb_width: searchWidth } = NUMBERS.card;
  const ratio = (value) => { const [w, h] = value.split(':').map(Number); return w / h; };
  const cardInset = (width - height * ratio(aspect)) / 2;
  const wideInset = (height - width / ratio(wideAspect)) / 2;
  const centre = width / 2;
  const safeCentre = (left + right) / 2;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" font-family="system-ui, sans-serif">
    <rect width="${width}" height="${height}" fill="#171a20"/>
    <text x="${centre}" y="55" text-anchor="middle" fill="#f5f7fa" font-size="34" font-weight="700">HearthCade cover template · ${width} × ${height} (16:9)</text>
    <text x="${centre}" y="94" text-anchor="middle" fill="#b8c1ce" font-size="24">One master image for Play and Creator</text>
    <path d="M${cardInset} 0 V${height} M${width - cardInset} 0 V${height}" fill="none" stroke="#72cdf6" stroke-width="3" stroke-dasharray="18 14"/>
    <path d="M0 ${wideInset} H${width} M0 ${height - wideInset} H${width}" fill="none" stroke="#ffcf70" stroke-width="3" stroke-dasharray="18 14"/>
    <rect x="${left}" y="${top}" width="${right - left}" height="${bottom - top}" fill="#244039" stroke="#6de5a5" stroke-width="4"/>
    <text x="${safeCentre}" y="${top + 60}" text-anchor="middle" fill="#bdfbd8" font-size="33" font-weight="700">Recommended composition area</text>
    <text x="${safeCentre}" y="${top + 104}" text-anchor="middle" fill="#d2e9dd" font-size="24">x ${left}–${right} px · y ${top}–${bottom} px</text>
    <path d="M${centre - 24} ${height / 2} h48 M${centre} ${height / 2 - 24} v48" fill="none" stroke="#6de5a5" stroke-width="3"/>
    <text x="${centre}" y="${height / 2 + 72}" text-anchor="middle" fill="#f5f7fa" font-size="27" font-weight="600">Keep the main subject near the image centre</text>
    <text x="${centre}" y="${height / 2 + 113}" text-anchor="middle" fill="#d2e9dd" font-size="24">Spotlight, game detail and sign-in can crop further.</text>
    <text x="${cardInset + 24}" y="${height - 71}" fill="#72cdf6" font-size="25" font-weight="700">${aspect} cards and thumbnails</text>
    <text x="${width - cardInset - 24}" y="${height - 71}" text-anchor="end" fill="#ffcf70" font-size="25" font-weight="700">${wideAspect} skill detail</text>
    <text x="${centre}" y="${height - 30}" text-anchor="middle" fill="#b8c1ce" font-size="23">Check the subject at ${searchWidth} px wide. Keep essential text in the listing.</text>
  </svg>`;
}

const root = new URL('../', import.meta.url);
writeFileSync(new URL('web/public/guides/standards.md', root), renderStandards(''));
console.log('wrote web/public/guides/standards.md');
const images = [];
if (process.argv.includes('--image')) images.push({
  name: 'safe-area-template.png', svg: safeAreaSvg(), width: 1000, height: 560, scale: 2,
});
if (process.argv.includes('--cover-image')) images.push({
  name: 'cover-template.png', svg: coverTemplateSvg(), width: COVER.width, height: COVER.height, scale: 1,
});
if (images.length) {
  const { createRequire } = await import('node:module');
  const { chromium } = await import('playwright').catch(() => createRequire(import.meta.url)('playwright'));   // a global install via NODE_PATH
  const browser = await chromium.launch({ executablePath: process.env.STANDARDS_CHROMIUM_PATH });
  try {
    for (const { name, svg, width, height, scale } of images) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: scale });
      await page.setContent(`<html><body style="margin:0;background:#fff">${svg}</body></html>`);
      const path = `web/public/guides/${name}`;
      await page.locator('svg').screenshot({ path: fileURLToPath(new URL(path, root)) });
      await page.close();
      console.log(`wrote ${path}`);
    }
  } finally {
    await browser.close();
  }
}
