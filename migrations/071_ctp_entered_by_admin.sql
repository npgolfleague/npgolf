-- ============================================================================
-- Migration 071: Remember which CTP winners an admin entered
-- Date: 2026-12-16
--
--   * tournament_ctp_winners.entered_by_admin: 1 when an admin entered the
--     winner, 0 when it came from the scorecards. Completing a tournament keeps
--     the admin's winners and works the others out again.
--   * Existing winners with no matching distance on that player's scorecard are
--     marked as entered by an admin. Prize money isn't changed.
--
-- Idempotent: safe to re-run. Existing rows are only marked the first time.
-- ============================================================================

SET @add_column = (SELECT COUNT(*) = 0
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tournament_ctp_winners' AND COLUMN_NAME = 'entered_by_admin');

SET @s = IF(@add_column,
  'ALTER TABLE tournament_ctp_winners ADD COLUMN entered_by_admin TINYINT(1) NOT NULL DEFAULT 0 AFTER prize_money',
  'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;

SET @s = IF(@add_column,
  'UPDATE tournament_ctp_winners w
   SET w.entered_by_admin = 1
   WHERE NOT EXISTS (
     SELECT 1 FROM scores s
     WHERE s.tournament_id = w.tournament_id AND s.hole_id = w.hole_id AND s.player_id = w.player_id
       AND s.ctp_feet = w.ctp_feet AND s.ctp_inches <=> w.ctp_inches)',
  'SELECT 1');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
