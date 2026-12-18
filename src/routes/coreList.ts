/**
 * The session user's place on the core list (owner, 18 Dec 2026).
 *
 *   GET  /api/core-list   whether the user is on it, and since when
 *   POST /api/core-list   join or leave
 *
 * The user always comes from the session. The owner's list is GET /api/admin/core-list.
 */
import { Router } from 'express';
import { SetCoreMembershipRequestSchema } from '../contracts/coreList';
import { requireAuth } from '../middleware/auth';
import { readCoreMembership, setCoreMembership } from '../services/coreList';

export const coreListRouter = Router();
coreListRouter.use(requireAuth);

coreListRouter.get('/', async (req, res, next) => {
  try {
    res.json(await readCoreMembership(req.auth!.user.id));
  } catch (error) {
    next(error);
  }
});

coreListRouter.post('/', async (req, res, next) => {
  try {
    const { member } = SetCoreMembershipRequestSchema.parse(req.body);
    res.json(await setCoreMembership(req.auth!.user.id, member));
  } catch (error) {
    next(error);
  }
});
