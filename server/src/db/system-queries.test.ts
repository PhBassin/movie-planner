import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { DB } from './index.js';
import {
  getAppliedMigrations,
  getPendingMigrations,
  getDatabaseStats,
  type AppliedMigration,
  type PendingMigration,
  type DatabaseStats,
} from './system-queries.js';

describe('System Queries', () => {
  describe('getAppliedMigrations', () => {
    it('should return list of applied migrations from schema_migrations table', async () => {
      const mockDb: DB = {
        query: vi.fn().mockResolvedValue({
          rows: [
            { version: '001_neutralize_references.sql', applied_at: new Date('2026-03-01T10:00:00Z') },
            { version: '002_add_pg_trgm_extension.sql', applied_at: new Date('2026-03-01T10:01:00Z') },
            { version: '003_add_users_table.sql', applied_at: new Date('2026-03-01T10:02:00Z') },
          ],
        }),
      } as unknown as DB;

      const result = await getAppliedMigrations(mockDb);

      expect(result).toHaveLength(3);
      expect(result[0]).toEqual({
        version: '001_neutralize_references.sql',
        appliedAt: new Date('2026-03-01T10:00:00Z'),
        status: 'applied',
      });
      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('FROM schema_migrations'),
        []
      );
    });

    it('should return empty array when no migrations applied', async () => {
      const mockDb: DB = {
        query: vi.fn().mockResolvedValue({ rows: [] }),
      } as unknown as DB;

      const result = await getAppliedMigrations(mockDb);

      expect(result).toEqual([]);
    });

    it('should order migrations by version (query handles ORDER BY)', async () => {
      // Query already includes ORDER BY version ASC, so we expect results to be sorted
      const mockDb: DB = {
        query: vi.fn().mockResolvedValue({
          rows: [
            // Rows returned in sorted order from query
            { version: '001_neutralize_references.sql', applied_at: new Date('2026-03-01T10:00:00Z') },
            { version: '002_add_pg_trgm_extension.sql', applied_at: new Date('2026-03-01T10:01:00Z') },
            { version: '003_add_users_table.sql', applied_at: new Date('2026-03-01T10:02:00Z') },
          ],
        }),
      } as unknown as DB;

      const result = await getAppliedMigrations(mockDb);

      // Verify ORDER BY clause was used in query
      expect(mockDb.query).toHaveBeenCalledWith(
        expect.stringContaining('ORDER BY version'),
        []
      );
      expect(result[0].version).toBe('001_neutralize_references.sql');
      expect(result[1].version).toBe('002_add_pg_trgm_extension.sql');
      expect(result[2].version).toBe('003_add_users_table.sql');
    });
  });

  describe('getPendingMigrations', () => {
    it('should return empty array when all migrations are applied', async () => {
      // Mock with all actual migration files in the migrations/ directory
      const mockDb: DB = {
        query: vi.fn().mockResolvedValue({
          rows: [
            { version: '001_neutralize_references.sql' },
            { version: '002_add_pg_trgm_extension.sql' },
            { version: '003_add_users_table.sql' },
            { version: '004_add_app_settings.sql' },
            { version: '005_add_user_roles.sql' },
            { version: '006_fix_app_settings_schema.sql' },
            { version: '007_seed_default_admin.sql' },
            { version: '008_permission_based_roles.sql' },
            { version: '009_add_roles_permission.sql' },
            { version: '010_remove_phantom_permissions.sql' },
            { version: '011_add_roles_crud_permissions.sql' },
            { version: '012_add_read_permissions.sql' },
            { version: '013_add_theater_source.sql' },
            { version: '014_add_scrape_schedules.sql' },
            { version: '015_add_schedule_permissions.sql' },
            { version: '016_add_admin_permissions.sql' },
            { version: '017_add_rate_limited_status.sql' },
            { version: '018_add_scrape_attempts.sql' },
            { version: '017_add_rate_limit_configs.sql' },
            { version: '018_add_rate_limit_permissions.sql' },
            { version: '019_add_permission_category_labels.sql' },
            { version: '020_add_movie_screenwriters.sql' },
            { version: '021_add_movie_trailer_url.sql' },
            { version: '022_fix_showtime_deduplication.sql' },
            { version: '023_rename_cinema_to_theater_and_film_to_movie.sql' },
            { version: '024_add_refresh_tokens.sql' },
            { version: '025_drop_screen_count.sql' },
            { version: '001_scrape_jobs_queue.sql' },
            { version: '002_auth_email_tokens.sql' },
            { version: '003_verification_rate_limit_arm.sql' },
            { version: '004_password_reset_rate_limit_arms.sql' },
            { version: '005_auth_email_token_uniqueness.sql' },
            { version: '006_member_selections.sql' },
            { version: '007_theater_submissions.sql' },
            { version: '008_member_admin_permissions.sql' },
            { version: '009_scrape_report_claimed_at.sql' },
            { version: '010_selection_entitlement.sql' },
            { version: '011_tariff_versions.sql' },
          ],
        }),
      } as unknown as DB;

      const result = await getPendingMigrations(mockDb);

      expect(result).toEqual([]);
    });

    it('should return the queue migration when historical baseline versions are applied', async () => {
      // Historical baseline versions are not files anymore; the new queue
      // migration is the first file applied after that baseline.
      const mockDb: DB = {
        query: vi.fn().mockResolvedValue({
          rows: [
            { version: '001_neutralize_references.sql' },
            { version: '002_add_pg_trgm_extension.sql' },
          ],
        }),
      } as unknown as DB;

      const result = await getPendingMigrations(mockDb);

      expect(result).toEqual([
        { version: '001_scrape_jobs_queue.sql', status: 'pending' },
        { version: '002_auth_email_tokens.sql', status: 'pending' },
        { version: '003_verification_rate_limit_arm.sql', status: 'pending' },
        { version: '004_password_reset_rate_limit_arms.sql', status: 'pending' },
        { version: '005_auth_email_token_uniqueness.sql', status: 'pending' },
        { version: '006_member_selections.sql', status: 'pending' },
        { version: '007_theater_submissions.sql', status: 'pending' },
        { version: '008_member_admin_permissions.sql', status: 'pending' },
        { version: '009_scrape_report_claimed_at.sql', status: 'pending' },
        { version: '010_selection_entitlement.sql', status: 'pending' },
        { version: '011_tariff_versions.sql', status: 'pending' },
      ]);
    });

    it('should order pending migrations by version', async () => {
      const mockDb: DB = {
        query: vi.fn().mockResolvedValue({
          rows: [{ version: '001_neutralize_references.sql' }],
        }),
      } as unknown as DB;

      const result = await getPendingMigrations(mockDb);

      // Pending migrations should be in numerical order
      if (result.length > 1) {
        for (let i = 1; i < result.length; i++) {
          expect(result[i].version > result[i - 1].version).toBe(true);
        }
      }
    });

    it('should return the queue migration for an empty database', async () => {
      const mockDb: DB = {
        query: vi.fn().mockResolvedValue({ rows: [] }),
      } as unknown as DB;

      const result = await getPendingMigrations(mockDb);

      expect(result).toEqual([
        { version: '001_scrape_jobs_queue.sql', status: 'pending' },
        { version: '002_auth_email_tokens.sql', status: 'pending' },
        { version: '003_verification_rate_limit_arm.sql', status: 'pending' },
        { version: '004_password_reset_rate_limit_arms.sql', status: 'pending' },
        { version: '005_auth_email_token_uniqueness.sql', status: 'pending' },
        { version: '006_member_selections.sql', status: 'pending' },
        { version: '007_theater_submissions.sql', status: 'pending' },
        { version: '008_member_admin_permissions.sql', status: 'pending' },
        { version: '009_scrape_report_claimed_at.sql', status: 'pending' },
        { version: '010_selection_entitlement.sql', status: 'pending' },
        { version: '011_tariff_versions.sql', status: 'pending' },
      ]);
    });
  });

  describe('getDatabaseStats', () => {
    it('should return database statistics', async () => {
      const mockDb: DB = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [{ size: '15 MB' }] }) // Database size
          .mockResolvedValueOnce({ rows: [{ count: '10' }] }) // Table count
          .mockResolvedValueOnce({ rows: [{ count: '5' }] }) // Theaters
          .mockResolvedValueOnce({ rows: [{ count: '100' }] }) // Movies
          .mockResolvedValueOnce({ rows: [{ count: '500' }] }), // Seances
      } as unknown as DB;

      const result = await getDatabaseStats(mockDb);

      expect(result).toEqual({
        size: '15 MB',
        tables: 10,
        theaters: 5,
        movies: 100,
        showtimes: 500,
      });
    });

    it('should handle zero counts gracefully', async () => {
      const mockDb: DB = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [{ size: '8192 bytes' }] })
          .mockResolvedValueOnce({ rows: [{ count: '0' }] })
          .mockResolvedValueOnce({ rows: [{ count: '0' }] })
          .mockResolvedValueOnce({ rows: [{ count: '0' }] })
          .mockResolvedValueOnce({ rows: [{ count: '0' }] }),
      } as unknown as DB;

      const result = await getDatabaseStats(mockDb);

      expect(result).toEqual({
        size: '8192 bytes',
        tables: 0,
        theaters: 0,
        movies: 0,
        showtimes: 0,
      });
    });

    it('should format large numbers correctly', async () => {
      const mockDb: DB = {
        query: vi.fn()
          .mockResolvedValueOnce({ rows: [{ size: '2500 MB' }] })
          .mockResolvedValueOnce({ rows: [{ count: '25' }] })
          .mockResolvedValueOnce({ rows: [{ count: '150' }] })
          .mockResolvedValueOnce({ rows: [{ count: '5000' }] })
          .mockResolvedValueOnce({ rows: [{ count: '50000' }] }),
      } as unknown as DB;

      const result = await getDatabaseStats(mockDb);

      expect(result.tables).toBe(25);
      expect(result.theaters).toBe(150);
      expect(result.movies).toBe(5000);
      expect(result.showtimes).toBe(50000);
    });

    it('should handle database query errors', async () => {
      const mockDb: DB = {
        query: vi.fn().mockRejectedValue(new Error('Connection failed')),
      } as unknown as DB;

      await expect(getDatabaseStats(mockDb)).rejects.toThrow('Connection failed');
    });
  });

  describe('Edge Cases', () => {
    it('getAppliedMigrations should handle database errors', async () => {
      const mockDb: DB = {
        query: vi.fn().mockRejectedValue(new Error('Database error')),
      } as unknown as DB;

      await expect(getAppliedMigrations(mockDb)).rejects.toThrow('Database error');
    });

    it('getPendingMigrations should handle database errors', async () => {
      const mockDb: DB = {
        query: vi.fn().mockRejectedValue(new Error('Database error')),
      } as unknown as DB;

      await expect(getPendingMigrations(mockDb)).rejects.toThrow('Database error');
    });
  });
});
