-- ============================================================================
-- Migration 072: Texting on/off per league
-- Date: 2026-12-16
--
--   * league_settings.sms_enabled: 1 when the league may send text messages.
--     Off for every league, existing ones included, until a super admin turns
--     it on. SMS_ENABLED on the server must also be true.
--
-- Run this BEFORE deploying the code that uses it.
-- Idempotent: safe to re-run; a league's saved value is kept.
-- ============================================================================

SET @s = (SELECT IF(COUNT(*) = 0,
  'ALTER TABLE league_settings ADD COLUMN sms_enabled TINYINT(1) NOT NULL DEFAULT 0 COMMENT ''If 1, the league may send text messages. Changed only by a super admin.''',
  'SELECT 1')
  FROM information_schema.COLUMNS
  WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'league_settings' AND COLUMN_NAME = 'sms_enabled');
PREPARE st FROM @s; EXECUTE st; DEALLOCATE PREPARE st;
