import { Router } from 'express';

export default function registerExtension(ctx) {
    const { requireAdmin } = ctx;
    const router = Router();
    router.get('/admin/extensions/public-registration', requireAdmin, (_req, res) => {
        res.redirect('/admin/settings#public-registration');
    });
    return router;
}
