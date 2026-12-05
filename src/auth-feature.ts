import { listingLangs } from './listing';

const FEATURE_KEY = '_auth_feature';
const HOUR_MS = 3_600_000;
// In production D1's clock timestamps each tally when it runs, even if the request was queued.
const CLOCK = "COALESCE(?2, CAST(strftime('%s', 'now') AS INTEGER) * 1000 + CAST(substr(strftime('%f', 'now'), 4) AS INTEGER))";
const PUBLIC_GAME = "p.status = 'live' AND p.live_version IS NOT NULL AND p.hidden_at IS NULL";
const DISPLAYABLE = `${PUBLIC_GAME} AND p.cover_key != '' AND COALESCE(p.age, 0) < 18 AND COALESCE(p.mature, '') = ''`;

interface FeatureRow {
  fresh: number;
  games: number;
  slug: string | null;
  title: string | null;
  cover_key: string | null;
  portrait_key: string | null;
  listing_lang: string | null;
  listing_i18n: string | null;
}

// A project can be hidden, taken offline, or mature-rated before the next tally. Stop showing its cover immediately.
function readFeature(db: D1Database, at: number | null) {
  return db.prepare(`SELECT s.updated_at > ${CLOCK} - ?3 AS fresh, json_extract(s.value, '$.games') AS games,
      p.slug, p.title, p.cover_key, p.portrait_key, p.listing_lang, p.listing_i18n
    FROM settings s
    LEFT JOIN projects p ON p.id = json_extract(s.value, '$.project_id') AND ${DISPLAYABLE}
    WHERE s.key = ?1`).bind(FEATURE_KEY, at, HOUR_MS).first<FeatureRow>();
}

/** One shared choice for the sign-in and sign-up pages, regardless of site or device. */
export async function authFeature(db: D1Database, media: (key: string) => string | null, at: number | null = null) {
  let feature = await readFeature(db, at);
  if (!feature?.fresh) {
    // The write checks freshness before running either tally. Requests that read the same stale row do not each rank games.
    await db.prepare(`INSERT INTO settings (key, value, updated_at)
      SELECT ?1, json_object(
        'project_id', (
          SELECT p.id FROM projects p JOIN reviews r ON r.project_id = p.id AND r.hidden = 0 AND r.rating >= 4
          WHERE ${DISPLAYABLE}
          GROUP BY p.id
          ORDER BY COUNT(*) DESC, p.id = (SELECT json_extract(value, '$.project_id') FROM settings WHERE key = ?1) DESC, p.id
          LIMIT 1
        ),
        'games', (SELECT COUNT(*) FROM projects p WHERE ${PUBLIC_GAME})
      ), ${CLOCK}
      WHERE NOT EXISTS (SELECT 1 FROM settings WHERE key = ?1 AND updated_at > ${CLOCK} - ?3)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    ).bind(FEATURE_KEY, at, HOUR_MS).run();
    feature = await readFeature(db, at);
  }
  const game = feature?.slug && feature.cover_key ? {
    slug: feature.slug,
    title: feature.title ?? '',
    cover: media(feature.cover_key),
    portrait: feature.portrait_key ? media(feature.portrait_key) : null,
    ...listingLangs(feature, ['title'], media),
  } : null;
  return { game, games: feature?.games ?? 0 };
}
