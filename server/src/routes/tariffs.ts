import express, { Response, NextFunction } from 'express';
import { requireAuth, type AuthRequest } from '../middleware/auth.js';
import { requirePermission } from '../middleware/permission.js';
import { protectedLimiter, publicLimiter } from '../middleware/rate-limit.js';
import type { ApiResponse } from '../types/api.js';
import type { TariffVersionAdminView, TariffVersionPublicView } from '../billing/tariff.js';
import { TariffService } from '../services/tariff-service.js';
import { logger } from '../utils/logger.js';

/**
 * Tariff routes (issue #98). The Admin publication surface is gated by the
 * `billing:*` permissions — granted to the admin role only, so Member and
 * Operator sessions are rejected server-side, not just hidden in the UI.
 * The public offer read is anonymous and always comes from the same current
 * pointer as the Admin view and the future checkout (#99).
 */
const router = express.Router();

/**
 * GET /api/tariffs (public)
 * The currently published offer for Visitors and Members, or null when no
 * offer exists. No client-supplied version id is accepted: retired versions
 * can never be selected for a new checkout (CA4/CA6, ADR 0011 D11).
 */
router.get('/', publicLimiter, async (req, res: Response, next: NextFunction) => {
  try {
    const service = new TariffService(req.app.get('db'));
    const tariff = await service.current();
    res.json({ success: true, data: tariff } satisfies ApiResponse<TariffVersionPublicView | null>);
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/tariffs/admin (admin only)
 * The currently published tariff with actor/time provenance, or null when no
 * offer exists (never a fallback price).
 */
router.get('/admin', protectedLimiter, requireAuth, requirePermission('billing:read'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const service = new TariffService(req.app.get('db'));
    const tariff = await service.currentWithProvenance();
    res.json({ success: true, data: tariff } satisfies ApiResponse<TariffVersionAdminView | null>);
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/tariffs (admin only)
 * Publish a new monthly price: an immutable version with actor/time
 * provenance. The publication is atomic against the billing provider; a
 * failure leaves the previous version current.
 */
router.post('/', protectedLimiter, requireAuth, requirePermission('billing:publish'), async (req: AuthRequest, res: Response, next: NextFunction) => {
  try {
    const service = new TariffService(req.app.get('db'));
    const published = await service.publish(req.body ?? {}, {
      id: req.user!.id,
      username: req.user!.username,
    });
    logger.info(`Tariff version published by user ${req.user!.username}`, {
      userId: req.user!.id,
      tariffVersionId: published.id,
      amount: published.amount,
      currency: published.currency,
    });
    res.status(201).json({ success: true, data: published } satisfies ApiResponse<TariffVersionAdminView>);
  } catch (error) {
    next(error);
  }
});

export default router;
