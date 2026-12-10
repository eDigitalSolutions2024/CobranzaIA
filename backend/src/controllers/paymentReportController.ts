// Excel de la tarjeta "Payment promises" del Dashboard: resumen por mes y detalle de cada registro
import { Request, Response } from 'express'
import ExcelJS from 'exceljs'
import Client from '../models/Client'
import PaymentPromise from '../models/PaymentPromise'
import { buildClientReportFilter } from '../utils/reportFilters'
import { monthOfMexico, summarizeByMonth } from '../utils/paymentSummary'

const KIND_LABEL: Record<string, string> = { promise: 'Payment promise', in_process: 'Payment in process', received: 'Reported paid' }
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const monthLabel = (month: string) => `${MONTHS[Number(month.slice(5)) - 1]} ${month.slice(0, 4)}`
// Excel muestra las fechas en UTC: se resta el desfase para que salga el día de CDMX
const mexicoDate = (d: Date | null | undefined) => (d ? new Date(new Date(d).getTime() - 6 * 3600_000) : null)
const MONEY = '"$"#,##0.00'

export async function exportPaymentReport(req: Request, res: Response): Promise<void> {
  try {
    // Los mismos filtros del Dashboard (country, collectorId, team, teamLeader, collector)
    const clientFilter = buildClientReportFilter(req.query)
    const ids = Object.keys(clientFilter).length > 0 ? await Client.find(clientFilter).distinct('_id') : null
    const rows: any[] = await PaymentPromise.find({ ...(ids ? { clientId: { $in: ids } } : {}), status: { $ne: 'cancelled' } })
      .populate('clientId', 'name customerId collector team')
      .sort({ createdAt: -1 })
      .lean()

    const workbook = new ExcelJS.Workbook()

    const summary = workbook.addWorksheet('By month')
    summary.columns = [
      { header: 'Month', key: 'month', width: 18 },
      { header: 'Payment promises', key: 'promises', width: 18 },
      { header: 'Amount promised (MXN)', key: 'amount', width: 24, style: { numFmt: MONEY } },
      { header: 'Payments in process', key: 'inProcess', width: 20 },
      { header: 'Reported paid', key: 'received', width: 16 },
      { header: 'Total', key: 'total', width: 10 },
    ]
    const months = summarizeByMonth(rows)
    summary.addRows(months.map((m) => ({ ...m, month: monthLabel(m.month) })))
    const sum = (key: 'promises' | 'amount' | 'inProcess' | 'received' | 'total') => months.reduce((n, m) => n + m[key], 0)
    const totals = summary.addRow({ month: 'TOTAL', promises: sum('promises'), amount: sum('amount'), inProcess: sum('inProcess'), received: sum('received'), total: sum('total') })
    totals.font = { bold: true }
    summary.getRow(1).font = { bold: true }

    const detail = workbook.addWorksheet('Detail')
    detail.columns = [
      { header: 'Month', key: 'month', width: 16 },
      { header: 'Registered', key: 'registered', width: 14, style: { numFmt: 'dd/mm/yyyy' } },
      { header: 'Customer', key: 'customer', width: 44 },
      { header: 'Customer ID', key: 'customerId', width: 14 },
      { header: 'Collector', key: 'collector', width: 24 },
      { header: 'Team', key: 'team', width: 16 },
      { header: 'Type', key: 'type', width: 20 },
      { header: 'Amount (MXN)', key: 'amount', width: 18, style: { numFmt: MONEY } },
      { header: 'Commitment date', key: 'promisedDate', width: 18, style: { numFmt: 'dd/mm/yyyy' } },
    ]
    detail.addRows(
      rows.map((p) => {
        const isPromise = (p.kind ?? 'promise') === 'promise'
        return {
          month: monthLabel(monthOfMexico(new Date(p.createdAt))),
          registered: mexicoDate(p.createdAt),
          customer: p.clientId?.name ?? '—',
          customerId: p.clientId?.customerId ?? '',
          collector: p.clientId?.collector ?? '',
          team: p.clientId?.team ?? '',
          type: KIND_LABEL[p.kind ?? 'promise'],
          amount: isPromise ? p.amount ?? 0 : null,
          promisedDate: isPromise ? mexicoDate(p.promisedDate) : null,
        }
      })
    )
    detail.getRow(1).font = { bold: true }

    const buffer = await workbook.xlsx.writeBuffer()
    const filename = `payment-promises-${new Date(Date.now() - 6 * 3600_000).toISOString().slice(0, 10)}.xlsx`
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    res.send(Buffer.from(buffer))
  } catch (error) {
    console.error('Error exportPaymentReport:', error)
    res.status(500).json({ message: 'Error exportando el reporte de promesas' })
  }
}
