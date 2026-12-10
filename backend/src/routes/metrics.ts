import { Router } from "express"
import { getMetrics } from "../controllers/metricsController"
import { exportPaymentReport } from "../controllers/paymentReportController"
import { requireAuth } from "../middleware/auth"

const router = Router()

router.get("/metrics", requireAuth, getMetrics)
router.get("/metrics/payments/export", requireAuth, exportPaymentReport)

export default router
