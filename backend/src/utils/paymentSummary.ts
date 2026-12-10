// Cuentas del registro de pagos (colección paymentpromises), compartidas por el Dashboard y su reporte de Excel para
// que los dos muestren los mismos números.

// Mes 'AAAA-MM' en hora de CDMX (UTC-6, sin horario de verano desde 2022)
export function monthOfMexico(date: Date): string {
  return new Date(date.getTime() - 6 * 3600_000).toISOString().slice(0, 7)
}

// Un plan de pagos en cuotas guarda varios registros de la misma llamada: para contar, valen como uno
export function distinctPayments<T extends { _id?: any; callId?: any }>(rows: T[]): T[] {
  return [...new Map(rows.map((p) => [String(p.callId ?? p._id), p])).values()]
}

export interface MonthSummary {
  month: string
  promises: number
  amount: number // pesos prometidos
  inProcess: number
  received: number
  total: number
}

// Resumen por mes (el mes en que se registró), del más reciente al más antiguo. La misma promesa repetida en dos
// llamadas (mismo cliente, fecha y monto) suma su dinero una sola vez.
export function summarizeByMonth(rows: any[]): MonthSummary[] {
  const months = new Map<string, MonthSummary>()
  const get = (month: string) => {
    let summary = months.get(month)
    if (!summary) months.set(month, (summary = { month, promises: 0, amount: 0, inProcess: 0, received: 0, total: 0 }))
    return summary
  }

  for (const p of distinctPayments(rows)) {
    const summary = get(monthOfMexico(new Date(p.createdAt)))
    if (p.kind === 'in_process') summary.inProcess++
    else if (p.kind === 'received') summary.received++
    else summary.promises++
    summary.total++
  }

  const counted = new Set<string>()
  for (const p of rows) {
    if ((p.kind ?? 'promise') !== 'promise') continue
    const month = monthOfMexico(new Date(p.createdAt))
    const day = p.promisedDate ? new Date(p.promisedDate).toISOString().slice(0, 10) : ''
    const key = `${month}|${p.clientId?._id ?? p.clientId}|${day}|${p.amount}`
    if (counted.has(key)) continue
    counted.add(key)
    get(month).amount += p.amount || 0
  }

  return [...months.values()].sort((a, b) => b.month.localeCompare(a.month))
}
