import os from 'node:os';

export function createExtension({ db, requireAuth, Router }) {
    const apiRouter = Router();

    apiRouter.get('/api/summary', requireAuth, async (_req, res) => {
        try {
            const [serverRow, nodeRow] = await Promise.all([
                db.queryOne('SELECT COUNT(*) AS cnt FROM servers'),
                db.queryOne('SELECT COUNT(*) AS cnt FROM nodes'),
            ]);
            const totalMem = os.totalmem();
            const freeMem = os.freemem();
            const usedMem = Math.max(0, totalMem - freeMem);
            const load = os.loadavg();

            res.json({
                ok: true,
                cpuCores: os.cpus().length,
                load1m: Number((load[0] || 0).toFixed(2)),
                memoryUsedMb: Math.round(usedMem / (1024 * 1024)),
                memoryTotalMb: Math.round(totalMem / (1024 * 1024)),
                memoryPct: totalMem > 0 ? Math.round((usedMem / totalMem) * 100) : 0,
                uptimeSeconds: Math.round(os.uptime()),
                serversTotal: Number(serverRow?.cnt || 0),
                nodesTotal: Number(nodeRow?.cnt || 1),
            });
        } catch (err) {
            res.status(500).json({ ok: false, error: err.message });
        }
    });

    return { apiRouter };
}

export default createExtension;
