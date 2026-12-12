// The moving cover: an optional short MP4, WebM or animated GIF that plays over the still cover on the home spotlight
// and the game page, and on a store card while the pointer is over it. The still cover stays the poster, the share image
// and every thumbnail. Plain JS (tests/cover-motion.mjs): what is accepted, read from the file's own bytes, and the rules
// in words for the agent tools. src/cover-motion.ts plays each upload in a browser, reviews frames from it and stores it.

export const MOTION = {
  max_bytes: 8 * 1024 * 1024,
  max_seconds: 30,
  min_seconds: 1,
  min_width: 640, min_height: 360,
  max_width: 2560, max_height: 1440,
  /** extensions by type: what the media route serves them as */
  types: { mp4: 'video/mp4', webm: 'video/webm', gif: 'image/gif' },
  guide: '/guides/game-metadata.md#cover-video',
};

/** The kind of a file from its first bytes: 'mp4' (an ftyp box), 'webm' (an EBML header), 'gif', or '' for anything else. */
export function sniffMotion(buf) {
  const b = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38 && (b[4] === 0x37 || b[4] === 0x39) && b[5] === 0x61) return 'gif';
  if (b.length >= 4 && b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return 'webm';
  if (b.length >= 12 && b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70) {
    // an ftyp box: MP4 and its relatives; QuickTime (qt  ) and HEIF pictures (heic, mif1, avif) are not videos we play
    const brand = String.fromCharCode(b[8], b[9], b[10], b[11]);
    return /^(qt {2}|heic|heix|mif1|msf1|avif|avis)$/.test(brand) ? '' : 'mp4';
  }
  return '';
}

/**
 * A GIF's size, frame count and length in seconds, read from its blocks, or null when it is not a whole GIF. A frame
 * delay of 0 or 1 hundredths plays as 0.1 s in browsers, so it is counted that way.
 */
export function gifInfo(buf) {
  const u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  if (sniffMotion(u) !== 'gif' || u.length < 13) return null;
  const width = u[6] | (u[7] << 8), height = u[8] | (u[9] << 8);
  let p = 13;
  if (u[10] & 0x80) p += 3 * (1 << ((u[10] & 7) + 1));
  let frames = 0, cs = 0, delay = 0;
  const skipSub = () => { while (p < u.length) { const n = u[p++]; if (!n) return true; p += n; } return false; };
  while (p < u.length) {
    const b = u[p++];
    if (b === 0x3b) return { width, height, frames, seconds: cs / 100 };
    if (b === 0x21) {
      const label = u[p++];
      if (label === 0xf9 && u[p] >= 4) delay = u[p + 2] | (u[p + 3] << 8);
      if (!skipSub()) return null;
    } else if (b === 0x2c) {
      if (p + 9 > u.length) return null;
      const packed = u[p + 8];
      p += 9;
      if (packed & 0x80) p += 3 * (1 << ((packed & 7) + 1));
      p++;   // LZW minimum code size
      if (!skipSub()) return null;
      frames++; cs += delay <= 1 ? 10 : delay; delay = 0;
    } else return null;
  }
  // no trailer: a cut-off file
  return null;
}

/**
 * Runs in the review browser, on a page of the platform's own origin (a secure context, so ImageDecoder is there):
 * plays the file at `src` and returns its size, its length and four frames spread across it as JPEG data URLs.
 * Plain JS on purpose: puppeteer sends its source text to the page.
 */
export async function probeInPage(src, gif) {
  const W = 480, H = 270, N = 4;
  const cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const ctx = cv.getContext('2d'), frames = [];
  const snap = (s) => { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); ctx.drawImage(s, 0, 0, W, H); frames.push(cv.toDataURL('image/jpeg', 0.82)); };
  const within = (p, ms) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error('cover-timeout')), ms))]);
  if (gif) {
    const img = new Image(); img.src = src; await within(img.decode(), 20000);
    const Dec = self.ImageDecoder;
    if (!Dec) { snap(img); return { width: img.naturalWidth, height: img.naturalHeight, seconds: NaN, frames }; }
    const dec = new Dec({ data: await (await fetch(src)).arrayBuffer(), type: 'image/gif' });
    await dec.tracks.ready;
    const count = dec.tracks.selectedTrack.frameCount;
    const picks = [...new Set(Array.from({ length: N }, (_, i) => Math.round(i * (count - 1) / (N - 1))))];
    for (const i of picks) { const { image } = await dec.decode({ frameIndex: i }); snap(image); image.close(); }
    return { width: img.naturalWidth, height: img.naturalHeight, seconds: NaN, frames, count };
  }
  const v = document.createElement('video');
  v.muted = true; v.preload = 'auto'; v.playsInline = true; v.src = src;
  await within(new Promise((ok, no) => { v.onloadeddata = ok; v.onerror = () => no(new Error('cover-decode')); }), 20000);
  const d = v.duration;
  for (let i = 0; i < N && Number.isFinite(d); i++) {
    const at = Math.min(Math.max(0, d - 0.05), d * (i + 0.5) / N);
    await within(new Promise((ok) => { v.onseeked = ok; v.currentTime = at; }), 10000);
    snap(v);
  }
  return { width: v.videoWidth, height: v.videoHeight, seconds: d, frames };
}

/** What is wrong with a moving cover's size and length (from the browser that played it, or from a GIF's blocks). */
/** @param {{ kind: string, width: number, height: number, seconds: number, frames?: number | null }} m */
export function checkMotion({ kind, width, height, seconds, frames }) {
  const notes = [];
  if (!(width > 0 && height > 0)) return ['It could not be played. Save it as an MP4 (H.264) or WebM video, or an animated GIF.'];
  const ratio = width / height;
  if (Math.abs(ratio - 16 / 9) > 16 / 9 * 0.03) notes.push(`It is ${width}x${height} (${ratio.toFixed(2)}:1), not 16:9 like the cover it plays over; make it 1920x1080 or 1280x720.`);
  if (width < MOTION.min_width || height < MOTION.min_height) notes.push(`It is ${width}x${height}, smaller than ${MOTION.min_width}x${MOTION.min_height}; make it at least 1280x720.`);
  if (width > MOTION.max_width || height > MOTION.max_height) notes.push(`It is ${width}x${height}, larger than ${MOTION.max_width}x${MOTION.max_height}; 1920x1080 is plenty.`);
  if (kind === 'gif' && frames != null && frames < 2) notes.push('This GIF has a single frame, so it does not move: upload it as the cover image instead.');
  if (Number.isFinite(seconds)) {
    if (seconds > MOTION.max_seconds + 0.5) notes.push(`It is ${Math.round(seconds)} seconds long; a cover video is at most ${MOTION.max_seconds} seconds and loops.`);
    else if (kind !== 'gif' && seconds < MOTION.min_seconds) notes.push(`It is under ${MOTION.min_seconds} second long; make a loop of a few seconds.`);
  } else if (kind !== 'gif') notes.push('Its length could not be read: save it again as a standard MP4 (H.264) or WebM file.');
  return notes;
}

/** The moving cover in a few sentences, for tool descriptions and answers. */
export function motionRules(origin = '') {
  return `Optional: a cover video, an MP4 (H.264) or WebM video or an animated GIF, 16:9 (1920x1080 or 1280x720, at least ${MOTION.min_width}x${MOTION.min_height}), ` +
    `${MOTION.min_seconds} to ${MOTION.max_seconds} seconds, under ${MOTION.max_bytes / 1024 / 1024} MB, set with update_project {cover_video}; null removes it. ` +
    'It plays silently on a loop over the still cover in the home spotlight and on the game page, and on a store card while the pointer is over it; the still cover shows first, while it loads, and stays everywhere else (thumbnails, share previews). ' +
    'Players who ask for reduced motion or data saving only see the still cover, so the still cover must work on its own. Sound is never played. ' +
    'Keep the subject in the middle as on the cover, make the loop seamless, and show real play. It is reviewed like the cover (frames from across it): no sexual content, gambling or anything the content rules refuse. ' +
    `A cover image must be set first. Guide: ${origin}${MOTION.guide}.`;
}
