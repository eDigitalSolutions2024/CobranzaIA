import { api, apiDownload } from "./api"
import type { ReportFilterValue } from "../components/ReportFilters"

function toQueryString(filters?: ReportFilterValue): string {
  const params = new URLSearchParams()
  if (filters) Object.entries(filters).forEach(([key, value]) => value && params.set(key, String(value)))
  const qs = params.toString()
  return qs ? `?${qs}` : ""
}

export const getMetrics = (filters?: ReportFilterValue) => api(`/metrics${toQueryString(filters)}`)

// Excel de promesas de pago por mes, con los filtros activos del Dashboard
export const exportPaymentReport = (filters?: ReportFilterValue) =>
  apiDownload(`/metrics/payments/export${toQueryString(filters)}`, `payment-promises-${new Date().toISOString().slice(0, 10)}.xlsx`)
