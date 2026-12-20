-- Build-skill copy marks moved from the settings table to rate_limits, which expire (review 2026-12-20 F3).
DELETE FROM settings WHERE key LIKE '\_skill\_copy:%' ESCAPE '\';
