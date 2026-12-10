import { useEffect, useRef, useState } from "react"
import { getClientDetail, createInvoice, updateInvoice, deleteInvoice, updateClient } from "../services/clients"
import { getExchangeRates } from "../services/settings"
import ExchangeRateModal from "./ExchangeRateModal"
import {
  CALL_STATUS_COLOR,
  CALL_STATUS_LABEL,
  CallRecordingPlayer,
  CallTimelineView,
  dispositionLabel,
} from "./CallTimeline"
import FollowUpBadges from "./FollowUpBadges"
import { hasRegisteredPayment } from "./paymentStatus"

const STATUS_LABEL: Record<string, string> = {
  pending: "Pending", contacted: "Contacted", negotiating: "Negotiating",
  promised: "Promise", paid: "Paid", no_response: "No response",
}

const STATUS_COLOR: Record<string, string> = {
  pending: "bg-blue-500/10 text-blue-400",
  contacted: "bg-purple-500/10 text-purple-400",
  negotiating: "bg-orange-500/10 text-orange-400",
  promised: "bg-yellow-500/10 text-yellow-400",
  paid: "bg-green-500/10 text-green-400",
  no_response: "bg-zinc-500/10 text-zinc-400",
}

const RISK_LABEL: Record<string, string> = { low: "Low risk", medium: "Medium risk", high: "High risk" }

const RISK_COLOR: Record<string, string> = {
  low: "bg-green-500/10 text-green-400",
  medium: "bg-yellow-500/10 text-yellow-400",
  high: "bg-red-500/10 text-red-400",
}

const PROMISE_STATUS_LABEL: Record<string, string> = {
  pending: "Pending", completed: "Fulfilled", broken: "Broken", cancelled: "Cancelled",
}

const PROMISE_STATUS_COLOR: Record<string, string> = {
  pending: "bg-yellow-500/10 text-yellow-400",
  completed: "bg-green-500/10 text-green-400",
  broken: "bg-red-500/10 text-red-400",
  cancelled: "bg-zinc-500/10 text-zinc-400",
}

const INVOICE_STATUS_LABEL: Record<string, string> = {
  pending: "Pending", paid: "Paid", overdue: "Overdue", cancelled: "Cancelled",
}

const INVOICE_STATUS_COLOR: Record<string, string> = {
  pending: "bg-yellow-500/10 text-yellow-400",
  paid: "bg-green-500/10 text-green-400",
  overdue: "bg-red-500/10 text-red-400",
  cancelled: "bg-zinc-500/10 text-zinc-400",
}

function formatDate(value: any): string {
  if (!value) return "—"
  // Las fechas de factura son "solo día" (sin hora) — se formatean en UTC para
  // que no se corran un día al convertir a la zona horaria local del navegador.
  return new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).format(
    new Date(value)
  )
}

const MONTHS_EN = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
]

function DateSelect({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  // Estado propio: si solo derivara de `value`, en cuanto el padre recibe un
  // string vacío (fecha aún incompleta) este componente "olvidaría" lo que el
  // usuario ya había elegido y el select volvería al placeholder.
  const initial = value ? value.split("-") : ["", "", ""]
  const [y, setY] = useState(initial[0] ?? "")
  const [m, setM] = useState(initial[1] ?? "")
  const [d, setD] = useState(initial[2] ?? "")
  const currentYear = new Date().getFullYear()
  const years = Array.from({ length: 7 }, (_, i) => String(currentYear - 2 + i))

  function update(part: "d" | "m" | "y", next: string) {
    const nd = part === "d" ? next : d
    const nm = part === "m" ? next : m
    const ny = part === "y" ? next : y
    if (part === "d") setD(next)
    if (part === "m") setM(next)
    if (part === "y") setY(next)
    onChange(nd && nm && ny ? `${ny}-${nm}-${nd}` : "")
  }

  const selectClass = "rounded-lg bg-zinc-900 border border-zinc-700 px-2 py-2 text-sm text-white"

  return (
    <div className="flex gap-1.5">
      <select value={d} onChange={(e) => update("d", e.target.value)} className={selectClass}>
        <option value="">Día</option>
        {Array.from({ length: 31 }, (_, i) => String(i + 1).padStart(2, "0")).map((dd) => (
          <option key={dd} value={dd}>{dd}</option>
        ))}
      </select>
      <select value={m} onChange={(e) => update("m", e.target.value)} className={selectClass}>
        <option value="">Mes</option>
        {MONTHS_EN.map((label, i) => (
          <option key={label} value={String(i + 1).padStart(2, "0")}>{label}</option>
        ))}
      </select>
      <select value={y} onChange={(e) => update("y", e.target.value)} className={selectClass}>
        <option value="">Año</option>
        {years.map((yy) => (
          <option key={yy} value={yy}>{yy}</option>
        ))}
      </select>
    </div>
  )
}

// Convierte una fecha ISO (guardada en UTC) al string "YYYY-MM-DD" que usa
// DateSelect, sin pasar por la zona horaria local.
function toDateInputValue(value: any): string {
  if (!value) return ""
  const d = new Date(value)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, "0")
  const day = String(d.getUTCDate()).padStart(2, "0")
  return `${y}-${m}-${day}`
}

type InvoiceForm = {
  invoiceNumber: string
  amount: string
  currencyCode: string
  issueDate: string
  dueDate: string
  status: string
  notes: string
}

// Monedas conocidas de antemano (además de las que ya tengan tasa configurada en
// Settings, que se agregan dinámicamente vía knownCurrencies) — el datalist permite
// tanto elegir una de la lista como escribir una nueva.
const BASE_CURRENCIES = ["MXN", "USD", "PEN", "COP", "CLP"]

function InvoiceFormFields({
  form, onChange, onCancel, onSubmit, saving, submitLabel, knownCurrencies,
}: {
  form: InvoiceForm
  onChange: (form: InvoiceForm) => void
  onCancel: () => void
  onSubmit: (e: React.FormEvent) => void
  saving: boolean
  submitLabel: string
  knownCurrencies: string[]
}) {
  const currencyOptions = [...new Set([...BASE_CURRENCIES, ...knownCurrencies])]
  return (
    <form onSubmit={onSubmit} className="rounded-xl border border-zinc-800 bg-[var(--bg-primary)] p-4 grid grid-cols-2 gap-3">
      <input
        required
        placeholder="Invoice #"
        value={form.invoiceNumber}
        onChange={(e) => onChange({ ...form, invoiceNumber: e.target.value })}
        className="col-span-2 rounded-lg bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-white"
      />
      <input
        type="number"
        placeholder="Amount"
        value={form.amount}
        onChange={(e) => onChange({ ...form, amount: e.target.value })}
        className="rounded-lg bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-white"
      />
      <div>
        <input
          list="invoice-currency-options"
          placeholder="Currency (MXN)"
          value={form.currencyCode}
          onChange={(e) => onChange({ ...form, currencyCode: e.target.value.toUpperCase() })}
          maxLength={3}
          className="w-full rounded-lg bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-white uppercase"
        />
        <datalist id="invoice-currency-options">
          {currencyOptions.map((c) => (
            <option key={c} value={c} />
          ))}
        </datalist>
      </div>
      <select
        value={form.status}
        onChange={(e) => onChange({ ...form, status: e.target.value })}
        className="rounded-lg bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-white"
      >
        {Object.entries(INVOICE_STATUS_LABEL).map(([value, label]) => (
          <option key={value} value={value}>{label}</option>
        ))}
      </select>
      <div>
        <label className="text-xs text-zinc-500">Issue date</label>
        <div className="mt-1">
          <DateSelect value={form.issueDate} onChange={(v) => onChange({ ...form, issueDate: v })} />
        </div>
      </div>
      <div>
        <label className="text-xs text-zinc-500">Due date</label>
        <div className="mt-1">
          <DateSelect value={form.dueDate} onChange={(v) => onChange({ ...form, dueDate: v })} />
        </div>
      </div>
      <textarea
        placeholder="Notes (optional)"
        value={form.notes}
        onChange={(e) => onChange({ ...form, notes: e.target.value })}
        className="col-span-2 rounded-lg bg-zinc-900 border border-zinc-700 px-3 py-2 text-sm text-white resize-none"
        rows={2}
      />
      <div className="col-span-2 flex justify-end gap-2">
        <button
          type="button"
          onClick={onCancel}
          className="rounded-lg px-3 py-1.5 text-xs text-zinc-400 hover:text-white transition-colors"
        >
          Cancel
        </button>
        <button
          type="submit"
          disabled={saving}
          className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 transition-colors disabled:opacity-50"
        >
          {saving ? "Saving..." : submitLabel}
        </button>
      </div>
    </form>
  )
}

// Traduce cada tool de voz (ver VOICE_TOOLS en voiceConversation.service.ts) a una nota
// corta para el resumen — se omiten las que son solo pasos de flujo (confirmar_identidad,
// verificar_rfc, finalizar_llamada), ya que no aportan nada al resumen de negocio.
const CALLED_FUNCTION_NOTE: Record<string, string> = {
  registrar_promesa_pago: "Payment promise registered",
  marcar_saldo_pagado: "Reported balance as already paid",
  marcar_pago_domiciliado: "Reported automatic/domiciled payment",
  marcar_pago_en_proceso: "Reported payment in process (internal approval)",
  marcar_negativa_pago: "Explicitly refused to pay — Blacklist candidate",
  marcar_factura_no_recibida: "Reported invoice not received",
  solicitar_contrato: "Requested a copy of the contract",
  solicitar_estado_cuenta: "Requested account statement",
  marcar_ticket_aclaracion: "Did not recognize the debt — clarification ticket opened",
  requerir_humano: "Escalated to a human agent",
  marcar_extension: "Reached a switchboard — extension marked",
  marcar_digito: "Reached an automatic menu — pressed a key to reach a person",
  esperar_en_linea: "Reached an automatic menu or reception — waited on the line",
  programar_llamada: "Customer asked to be called back — call scheduled",
  actualizar_contacto: "Another person handles the account — contact updated",
  solicitar_documentos: "Requested documents (invoice, contract or account statement)",
  marcar_numero_equivocado: "Wrong number",
  solo_contacto_correo: "Asked to be contacted by email only",
  marcar_facturas_recibidas: "Confirmed the invoices were received",
}

// Si el backend ya generó un resumen con Claude (ver analyzeCallTranscript en
// voice.controller.ts — solo corre cuando hubo al menos 2 turnos reales), se usa ese
// texto. Si no, la mejor aproximación disponible es la última frase que dijo el agente
// (su despedida), que en la práctica ya resume el desenlace de la llamada — ver los
// ejemplos de scripts de conclusión que motivaron este tab.
function summarizeCall(call: any): { text: string; source: "ai" | "closing" | "none"; tags: string[] } {
  const tags = ((call.calledFunctions ?? []) as string[])
    .filter((fn) => CALLED_FUNCTION_NOTE[fn])
    .map((fn) => CALLED_FUNCTION_NOTE[fn])

  if (call.summary) return { text: call.summary, source: "ai", tags }

  const lastAgentTurn = [...(call.transcript ?? [])].reverse().find((t: any) => t.role === "assistant")
  if (lastAgentTurn?.content) return { text: lastAgentTurn.content, source: "closing", tags }

  return { text: "No conversation recorded for this call.", source: "none", tags }
}

function formatMoney(value: any): string {
  if (value === null || value === undefined) return "—"
  return `$${Number(value).toLocaleString("en-US")}`
}

function StatTile({ label, value, sub }: { label: string; value: React.ReactNode; sub?: React.ReactNode }) {
  return (
    <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-main)] p-4">
      <p className="text-xs text-zinc-500">{label}</p>
      <p className="text-lg font-semibold text-white mt-1">{value}</p>
      {sub && <p className="text-xs text-zinc-500 mt-0.5">{sub}</p>}
    </div>
  )
}

function Field({ label, value }: { label: string; value: React.ReactNode }) {
  if (value === null || value === undefined || value === "") return null
  return (
    <div>
      <p className="text-xs text-zinc-500">{label}</p>
      <p className="text-sm text-zinc-200 mt-0.5">{value}</p>
    </div>
  )
}

interface Props {
  clientId: string | null
  onClose: () => void
  // true: solo el panel, sin fondo oscuro propio, para ponerlo al lado de otro modal (ver CallDetailModal)
  embedded?: boolean
}

const EMPTY_INVOICE_FORM = { invoiceNumber: "", amount: "", currencyCode: "MXN", issueDate: "", dueDate: "", status: "pending", notes: "" }

const SWITCHBOARD_OUTCOME: Record<string, { label: string; color: string }> = {
  contact: { label: "Reached the contact", color: "bg-green-500/10 text-green-400" },
  person: { label: "Reached a person (reception)", color: "bg-yellow-500/10 text-yellow-400" },
  none: { label: "Reached no one", color: "bg-red-500/10 text-red-400" },
}

// Lo que el agente aprendió del conmutador de este cliente (ver Client.switchboard en el
// backend): qué contestó, qué tecla funcionó y si llegó a la persona.
function SwitchboardMemory({ switchboard, extension }: { switchboard?: any; extension?: string | null }) {
  if (!switchboard?.kind && !extension) {
    return (
      <p className="text-zinc-500 text-sm text-center py-6">
        Nothing learned yet. After the agent reaches an automatic menu on a call, what worked is saved here.
      </p>
    )
  }

  const path: string = switchboard?.path ?? ""
  const action = path.startsWith("press:") ? `Pressed key ${path.slice(6)}` : path === "wait" ? "Waited on the line (no key)" : "—"
  const outcome = SWITCHBOARD_OUTCOME[switchboard?.outcome ?? ""]

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
        <Field label="Type" value={switchboard?.kind === "ivr" ? "Automatic menu (IVR)" : "—"} />
        <Field label="What worked" value={action} />
        <Field label="Extension" value={extension || "—"} />
        <Field label="Last seen" value={switchboard?.lastSeenAt ? new Date(switchboard.lastSeenAt).toLocaleString("en-US") : "—"} />
      </div>

      <div className="flex flex-wrap items-center gap-3">
        {outcome && (
          <span className={`rounded-full px-3 py-1 text-xs font-medium ${outcome.color}`}>{outcome.label}</span>
        )}
        <span className="text-xs text-zinc-500">
          Seen {switchboard?.hits ?? 0} time(s) · {switchboard?.failures ?? 0} failed attempt(s) since
        </span>
      </div>

      {switchboard?.menuText && (
        <div className="rounded-xl border border-zinc-800 bg-[var(--bg-primary)] p-4">
          <p className="text-xs uppercase tracking-wide text-zinc-500">Menu heard</p>
          <p className="mt-2 text-sm leading-relaxed text-zinc-300">"{switchboard.menuText}"</p>
        </div>
      )}
    </div>
  )
}

export default function ClientDetailModal({ clientId, onClose, embedded = false }: Props) {
  const [data, setData] = useState<any>(null)
  const [tab, setTab] = useState<"promises" | "calls" | "invoices" | "summaries" | "switchboard">("promises")
  const [expandedCall, setExpandedCall] = useState<string | null>(null)
  const [transcriptModalCallId, setTranscriptModalCallId] = useState<string | null>(null)
  const transcriptEndRef = useRef<HTMLDivElement>(null)
  const [expandedInvoiceId, setExpandedInvoiceId] = useState<string | null>(null)
  const [invoiceForm, setInvoiceForm] = useState<InvoiceForm>(EMPTY_INVOICE_FORM)
  const [showInvoiceForm, setShowInvoiceForm] = useState(false)
  const [editingInvoiceId, setEditingInvoiceId] = useState<string | null>(null)
  const [savingInvoice, setSavingInvoice] = useState(false)
  const [knownCurrencies, setKnownCurrencies] = useState<string[]>([])
  const [rateModalOpen, setRateModalOpen] = useState(false)

  useEffect(() => {
    if (!clientId) return
    setData(null)
    setTab("promises")
    setExpandedCall(null)
    setTranscriptModalCallId(null)
    setShowInvoiceForm(false)
    setEditingInvoiceId(null)
    setInvoiceForm(EMPTY_INVOICE_FORM)
    getClientDetail(clientId).then(setData).catch(() => {})
    getExchangeRates()
      .then((rates) => setKnownCurrencies(rates.map((r) => r.currencyCode)))
      .catch(() => {})
  }, [clientId])

  // Marca o desmarca el pago domiciliado a mano (el importador lo vuelve a escribir si el reporte trae la columna)
  async function toggleDirectDebit(value: boolean) {
    if (!clientId) return
    try {
      await updateClient(clientId, { directDebit: value })
      await refresh()
    } catch {
      alert("Error updating direct debit")
    }
  }

  async function refresh() {
    if (!clientId) return
    getClientDetail(clientId).then(setData).catch(() => {})
  }

  // Mientras una llamada sigue en curso, su transcript va creciendo del lado
  // del backend en vivo — sin esto había que cerrar y volver a abrir el modal
  // (o recargar la página) para ver los turnos nuevos.
  const hasCallInProgress = data?.calls?.some((c: any) => c.status === "in_progress")
  useEffect(() => {
    if (!hasCallInProgress) return
    const interval = setInterval(refresh, 3000)
    return () => clearInterval(interval)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasCallInProgress, clientId])

  const transcriptModalTurnCount = data?.calls?.find((c: any) => c._id === transcriptModalCallId)?.transcript?.length
  useEffect(() => {
    if (!transcriptModalCallId) return
    transcriptEndRef.current?.scrollIntoView({ behavior: "smooth" })
  }, [transcriptModalCallId, transcriptModalTurnCount])

  async function handleAddInvoice(e: React.FormEvent) {
    e.preventDefault()
    if (!clientId || !invoiceForm.invoiceNumber.trim()) return
    setSavingInvoice(true)
    try {
      await createInvoice(clientId, {
        ...invoiceForm,
        amount: invoiceForm.amount === "" ? 0 : Number(invoiceForm.amount),
        issueDate: invoiceForm.issueDate || null,
        dueDate: invoiceForm.dueDate || null,
      })
      setInvoiceForm(EMPTY_INVOICE_FORM)
      setShowInvoiceForm(false)
      await refresh()
    } catch {
      // noop — el usuario puede reintentar
    } finally {
      setSavingInvoice(false)
    }
  }

  function startEditInvoice(inv: any) {
    setShowInvoiceForm(false)
    setEditingInvoiceId(inv._id)
    setInvoiceForm({
      invoiceNumber: inv.invoiceNumber ?? "",
      amount: inv.amount != null ? String(inv.amount) : "",
      currencyCode: inv.currencyCode ?? "MXN",
      issueDate: toDateInputValue(inv.issueDate),
      dueDate: toDateInputValue(inv.dueDate),
      status: inv.status ?? "pending",
      notes: inv.notes ?? "",
    })
  }

  function cancelEditInvoice() {
    setEditingInvoiceId(null)
    setInvoiceForm(EMPTY_INVOICE_FORM)
  }

  async function handleUpdateInvoice(e: React.FormEvent) {
    e.preventDefault()
    if (!editingInvoiceId || !invoiceForm.invoiceNumber.trim()) return
    setSavingInvoice(true)
    try {
      await updateInvoice(editingInvoiceId, {
        ...invoiceForm,
        amount: invoiceForm.amount === "" ? 0 : Number(invoiceForm.amount),
        issueDate: invoiceForm.issueDate || null,
        dueDate: invoiceForm.dueDate || null,
      })
      cancelEditInvoice()
      await refresh()
    } catch {
      // noop — el usuario puede reintentar
    } finally {
      setSavingInvoice(false)
    }
  }

  async function handleDeleteInvoice(invoiceId: string) {
    await deleteInvoice(invoiceId)
    await refresh()
  }

  if (!clientId) return null

  const client = data?.client
  const transcriptModalCall = data?.calls?.find((c: any) => c._id === transcriptModalCallId)
  // data.promises viene ordenado por promisedDate (fecha del compromiso), no por cuándo
  // se registró — para "la última registrada" se necesita ordenar por createdAt.
  const onlyPromises = (data?.promises ?? []).filter((p: any) => (p.kind ?? "promise") === "promise")
  const latestPromise = onlyPromises.length
    ? [...onlyPromises].sort(
        (a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
      )[0]
    : null

  return (
    <>
    <div className={embedded ? "flex h-full w-full" : "fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4"}>
      <div className={`w-full ${embedded ? "h-full" : "max-w-3xl max-h-[90vh]"} overflow-hidden rounded-2xl border border-[var(--border)] bg-[var(--bg-main)] flex flex-col`}>

        {!data && <div className="p-16 text-center text-zinc-500">Loading...</div>}

        {client && (
          <>
            {/* Header */}
            <div className="flex items-start justify-between gap-4 border-b border-zinc-800 p-6">
              <div className="flex items-center gap-4 min-w-0">
                <div className="flex h-14 w-14 shrink-0 items-center justify-center rounded-full bg-blue-600/20 text-xl font-bold text-blue-400">
                  {client.name?.charAt(0).toUpperCase() ?? "?"}
                </div>
                <div className="min-w-0">
                  <h2 className="text-xl font-bold text-white truncate">{client.name}</h2>
                  <p className="text-sm text-zinc-400 mt-0.5 truncate">
                    {client.phone}
                    {client.rfc && ` · RFC ${client.rfc}`}
                    {client.country && ` · ${client.country}`}
                    {client.customerId != null && ` · ID ${client.customerId}`}
                  </p>
                  <div className="flex flex-wrap gap-2 mt-3">
                    <span className={`rounded-full px-3 py-1 text-xs font-medium ${STATUS_COLOR[client.status] || "bg-blue-500/10 text-blue-400"}`}>
                      {STATUS_LABEL[client.status] ?? client.status}
                    </span>
                    {client.risk && (
                      <span className={`rounded-full px-3 py-1 text-xs font-medium ${RISK_COLOR[client.risk] || "bg-zinc-500/10 text-zinc-400"}`}>
                        {RISK_LABEL[client.risk] ?? client.risk}
                      </span>
                    )}
                    {client.collectionExcludedUntil && new Date(client.collectionExcludedUntil) > new Date() && (
                      <span
                        title={`Pausado del ciclo automático hasta el ${formatDate(client.collectionExcludedUntil)}`}
                        className={`rounded-full px-3 py-1 text-xs font-medium ${
                          hasRegisteredPayment(client) ? "bg-green-500/10 text-green-400" : "bg-blue-500/10 text-blue-400"
                        }`}
                      >
                        {hasRegisteredPayment(client) ? "Payment registered · excluded" : "Excluded"} until{" "}
                        {formatDate(client.collectionExcludedUntil)} — {client.collectionExclusionReason}
                      </span>
                    )}
                  </div>
                </div>
              </div>
              <button onClick={onClose} className="shrink-0 text-zinc-500 hover:text-white transition-colors text-xl leading-none">
                ✕
              </button>
            </div>

            {/* Scrollable body */}
            <div className="overflow-y-auto flex-1">

              {/* Financial summary */}
              <div className="grid grid-cols-2 md:grid-cols-3 gap-4 p-6 border-b border-zinc-800">
                <StatTile label="Debt (MXN)" value={formatMoney(client.debt)} />
                <StatTile label="USD Amount" value={client.usdAmount != null ? formatMoney(client.usdAmount) : "—"} />
                <StatTile
                  label="Payment promise"
                  value={latestPromise ? `${formatMoney(latestPromise.amount)} MXN` : "—"}
                  sub={latestPromise ? `Due ${formatDate(latestPromise.promisedDate)}` : undefined}
                />
              </div>

              {/* Details */}
              <div className="grid grid-cols-2 md:grid-cols-3 gap-x-6 gap-y-5 p-6 border-b border-zinc-800">
                <Field label="Channel" value={client.channel} />
                <Field
                  label="Direct debit"
                  value={
                    <label className="inline-flex items-center gap-2 cursor-pointer">
                      <input type="checkbox" checked={Boolean(client.directDebit)} onChange={(e) => toggleDirectDebit(e.target.checked)} />
                      {client.directDebit ? "Yes" : "No"}
                    </label>
                  }
                />
                <Field label="Contact" value={client.contact} />
                <Field label="Switchboard extension" value={client.knownExtension} />
                <Field label="Team" value={client.team} />
                <Field label="Team Leader" value={client.teamLeader} />
                <Field label="Collector" value={client.collector} />
                <Field label="Invoice #" value={client.invoiceNumber} />
                <Field label="Loan / Lease" value={client.loanLease} />
                <Field label="Aging Days" value={client.agingDays} />
                <Field label="Create Date" value={client.createDate ? formatDate(client.createDate) : null} />
                <Field label="Due Date" value={client.dueDate ? formatDate(client.dueDate) : null} />
                <Field label="Next Action" value={client.nextAction} />
                <Field label="Last Intent" value={client.lastIntent && client.lastIntent !== "general" ? client.lastIntent : null} />
                {client.notes && (
                  <div className="col-span-2 md:col-span-3">
                    <p className="text-xs text-zinc-500">Notes</p>
                    <p className="text-sm text-zinc-200 mt-0.5 whitespace-pre-wrap">{client.notes}</p>
                  </div>
                )}
              </div>

              {/* Tabs */}
              {/* Con el panel angosto (junto a una llamada) las pestañas se desplazan en horizontal */}
              <div className="flex overflow-x-auto whitespace-nowrap border-b border-zinc-800 px-6">
                <button
                  onClick={() => setTab("promises")}
                  className={`px-4 py-3 text-sm font-medium transition-colors ${
                    tab === "promises" ? "border-b-2 border-blue-500 text-white" : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  Payment promises ({data.promises?.length ?? 0})
                </button>
                <button
                  onClick={() => setTab("calls")}
                  className={`px-4 py-3 text-sm font-medium transition-colors ${
                    tab === "calls" ? "border-b-2 border-blue-500 text-white" : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  Calls ({data.calls?.length ?? 0})
                </button>
                <button
                  onClick={() => setTab("invoices")}
                  className={`px-4 py-3 text-sm font-medium transition-colors ${
                    tab === "invoices" ? "border-b-2 border-blue-500 text-white" : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  Invoices ({data.invoices?.length ?? 0})
                </button>
                <button
                  onClick={() => setTab("summaries")}
                  className={`px-4 py-3 text-sm font-medium transition-colors ${
                    tab === "summaries" ? "border-b-2 border-blue-500 text-white" : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  Summary Calls ({data.calls?.length ?? 0})
                </button>
                <button
                  onClick={() => setTab("switchboard")}
                  className={`px-4 py-3 text-sm font-medium transition-colors ${
                    tab === "switchboard" ? "border-b-2 border-blue-500 text-white" : "text-zinc-500 hover:text-zinc-300"
                  }`}
                >
                  Switchboard
                </button>
              </div>

              {/* Tab content */}
              <div className="p-6">
                {tab === "promises" && (
                  <div className="space-y-3">
                    {data.promises.length === 0 && (
                      <p className="text-zinc-500 text-sm text-center py-6">No promises registered</p>
                    )}
                    {data.promises.map((p: any) => (
                      <div key={p._id} className="rounded-xl border border-zinc-800 bg-[var(--bg-primary)] p-4">
                        <div className="flex items-center justify-between">
                          <div>
                            <p className="text-lg font-semibold text-white">
                              {p.kind === "in_process" ? "Payment in process" : p.kind === "received" ? "Payment reported" : `${formatMoney(p.amount)} MXN`}
                            </p>
                            <p className="text-sm text-zinc-400 mt-0.5">
                              {p.kind && p.kind !== "promise" ? "Reported on" : "Commitment date"}: <span className="text-zinc-200">{formatDate(p.promisedDate)}</span>
                            </p>
                            {p.notes && <p className="text-xs text-zinc-600 mt-1">{p.notes}</p>}
                          </div>
                          <div className="text-right space-y-1">
                            <span className={`rounded-full px-3 py-1 text-xs font-medium ${PROMISE_STATUS_COLOR[p.status]}`}>
                              {PROMISE_STATUS_LABEL[p.status] ?? p.status}
                            </span>
                            {p.detectedByAI && <p className="text-xs text-zinc-600">Detected by AI</p>}
                          </div>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {tab === "calls" && (
                  <div className="space-y-3">
                    {data.calls.length === 0 && (
                      <p className="text-zinc-500 text-sm text-center py-6">No calls registered</p>
                    )}
                    {data.calls.map((call: any) => (
                      <div key={call._id} className="rounded-xl border border-zinc-800 bg-[var(--bg-primary)]">
                        <div className="flex items-center justify-between p-4">
                          <div>
                            <p className="text-sm text-zinc-300">
                              {new Date(call.createdAt).toLocaleString("en-US")}
                            </p>
                            {call.promiseDate && (
                              <p className="text-sm mt-1">
                                <span className="text-emerald-400 font-medium">{formatMoney(call.amount)} MXN</span>
                                <span className="text-zinc-500 ml-2">— {formatDate(call.promiseDate)}</span>
                              </p>
                            )}
                            {/* Resultado de la llamada y, si es parte de un seguimiento, qué intento fue */}
                            <div className="mt-1 flex flex-wrap items-center gap-2">
                              {call.disposition && <span className="text-xs text-zinc-400">{dispositionLabel(call.disposition)}</span>}
                              <FollowUpBadges call={call} />
                            </div>
                          </div>
                          <div className="flex items-center gap-3">
                            <span className={`rounded-full px-3 py-1 text-xs ${CALL_STATUS_COLOR[call.status]}`}>
                              {CALL_STATUS_LABEL[call.status] ?? call.status}
                            </span>
                            <button
                              onClick={() => setExpandedCall(expandedCall === call._id ? null : call._id)}
                              className="rounded-lg bg-zinc-800 px-3 py-1.5 text-xs text-zinc-400 hover:bg-zinc-700 transition-colors"
                            >
                              {expandedCall === call._id ? "Hide" : `Transcript (${call.transcript?.length ?? 0})`}
                            </button>
                          </div>
                        </div>

                        {expandedCall === call._id && (
                          <div
                            onClick={() => setTranscriptModalCallId(call._id)}
                            title="Click to view full conversation"
                            className="border-t border-zinc-800 p-4 space-y-3 max-h-64 overflow-y-auto cursor-pointer hover:bg-zinc-900/50 transition-colors"
                          >
                            <CallTimelineView call={call} compact />
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                )}

                {tab === "invoices" && (
                  <div className="space-y-3">
                    <div className="flex items-center justify-between">
                      {!showInvoiceForm && !editingInvoiceId ? (
                        <button
                          onClick={() => { setShowInvoiceForm(true); setInvoiceForm(EMPTY_INVOICE_FORM) }}
                          className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 transition-colors"
                        >
                          + Add invoice
                        </button>
                      ) : <span />}
                      <button
                        onClick={() => setRateModalOpen(true)}
                        className="text-xs text-zinc-500 hover:text-blue-400 transition-colors"
                      >
                        Exchange rates
                      </button>
                    </div>

                    {showInvoiceForm && (
                      <InvoiceFormFields
                        form={invoiceForm}
                        onChange={setInvoiceForm}
                        onCancel={() => { setShowInvoiceForm(false); setInvoiceForm(EMPTY_INVOICE_FORM) }}
                        onSubmit={handleAddInvoice}
                        saving={savingInvoice}
                        submitLabel="Save invoice"
                        knownCurrencies={knownCurrencies}
                      />
                    )}

                    {data.invoices.length === 0 && !showInvoiceForm && (
                      <p className="text-zinc-500 text-sm text-center py-6">No invoices registered</p>
                    )}

                    {data.invoices.map((inv: any) =>
                      editingInvoiceId === inv._id ? (
                        <InvoiceFormFields
                          key={inv._id}
                          form={invoiceForm}
                          onChange={setInvoiceForm}
                          onCancel={cancelEditInvoice}
                          onSubmit={handleUpdateInvoice}
                          saving={savingInvoice}
                          submitLabel="Update invoice"
                          knownCurrencies={knownCurrencies}
                        />
                      ) : (
                        <div
                          key={inv._id}
                          onClick={() => setExpandedInvoiceId(expandedInvoiceId === inv._id ? null : inv._id)}
                          className="rounded-xl border border-zinc-800 bg-[var(--bg-primary)] p-4 cursor-pointer"
                        >
                          <div className="flex items-center justify-between">
                            <div>
                              <p className="text-sm font-semibold text-white">{inv.invoiceNumber}</p>
                              <p className="text-sm text-zinc-400 mt-0.5">
                                {formatMoney(inv.amount)} {inv.currencyCode || "MXN"}
                                {inv.currencyCode && inv.currencyCode !== "MXN" && (
                                  inv.amountMxn != null
                                    ? ` (≈ ${formatMoney(inv.amountMxn)} MXN)`
                                    : " (no exchange rate set)"
                                )}
                                {inv.remainingAmount != null && (
                                  <>
                                    {" · Remaining "}
                                    {formatMoney(inv.remainingAmount)} USD
                                    {inv.remainingAmountMxn != null
                                      ? ` (≈ ${formatMoney(inv.remainingAmountMxn)} MXN)`
                                      : " (no exchange rate set)"}
                                  </>
                                )}
                              </p>
                              <p className="text-xs text-zinc-600 mt-1">
                                {inv.issueDate ? `Issued ${formatDate(inv.issueDate)}` : ""}
                                {inv.dueDate ? ` · Due ${formatDate(inv.dueDate)}` : ""}
                              </p>
                              {(inv.invoiceType || inv.contractNumber) && (
                                <p className="text-xs text-zinc-600 mt-1">
                                  {inv.invoiceType}
                                  {inv.invoiceType && inv.contractNumber && " · "}
                                  {inv.contractNumber && `Contract ${inv.contractNumber}`}
                                </p>
                              )}
                              {inv.notes && <p className="text-xs text-zinc-600 mt-1">{inv.notes}</p>}
                            </div>
                            <div className="flex items-center gap-3">
                              {inv.agingTarget && (
                                <span className="rounded-full px-3 py-1 text-xs font-medium bg-zinc-500/10 text-zinc-400">
                                  {inv.agingTarget}
                                </span>
                              )}
                              <span className={`rounded-full px-3 py-1 text-xs font-medium ${INVOICE_STATUS_COLOR[inv.status] || "bg-zinc-500/10 text-zinc-400"}`}>
                                {INVOICE_STATUS_LABEL[inv.status] ?? inv.status}
                              </span>
                              <button
                                onClick={(e) => { e.stopPropagation(); startEditInvoice(inv) }}
                                className="text-xs text-zinc-500 hover:text-blue-400 transition-colors"
                              >
                                Edit
                              </button>
                              <button
                                onClick={(e) => { e.stopPropagation(); handleDeleteInvoice(inv._id) }}
                                className="text-xs text-zinc-500 hover:text-red-400 transition-colors"
                              >
                                Delete
                              </button>
                            </div>
                          </div>

                          {expandedInvoiceId === inv._id && (
                            <div className="mt-4 pt-4 border-t border-zinc-800 grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-3">
                              <Field label="Hptf Invoice #" value={inv.hptfInvoiceNumber} />
                              <Field label="Contract Number" value={inv.contractNumber} />
                              <Field label="Invoice Type" value={inv.invoiceType} />
                              <Field label="Collector" value={inv.collector} />
                              <Field label="Team Leader" value={inv.teamLeader} />
                              <Field label="Currency" value={inv.currencyCode} />
                              <Field label="Customer Country" value={inv.customerCountry} />
                              <Field label="Aging Target" value={inv.agingTarget} />
                              <Field
                                label="Remaining Amount"
                                value={inv.remainingAmount != null ? formatMoney(inv.remainingAmount) : null}
                              />
                            </div>
                          )}
                        </div>
                      )
                    )}
                  </div>
                )}
                {tab === "summaries" && (
                  <div className="space-y-3">
                    {(!data.calls || data.calls.length === 0) && (
                      <p className="text-zinc-500 text-sm text-center py-6">No calls registered</p>
                    )}
                    {data.calls?.map((call: any) => {
                      const { text, source, tags } = summarizeCall(call)
                      return (
                        <div key={call._id} className="rounded-xl border border-zinc-800 bg-[var(--bg-primary)] p-4">
                          <div className="flex items-center justify-between gap-3 flex-wrap">
                            <p className="text-sm text-zinc-300">
                              {new Date(call.createdAt).toLocaleString("en-US")}
                            </p>
                            <div className="flex items-center gap-2">
                              <FollowUpBadges call={call} />
                              {call.disposition && (
                                <span className="rounded-full px-3 py-1 text-xs font-medium bg-zinc-800 text-zinc-300">
                                  {dispositionLabel(call.disposition)}
                                </span>
                              )}
                              <span className={`rounded-full px-3 py-1 text-xs ${CALL_STATUS_COLOR[call.status]}`}>
                                {CALL_STATUS_LABEL[call.status] ?? call.status}
                              </span>
                            </div>
                          </div>

                          <p className={`mt-3 text-sm leading-relaxed ${source === "none" ? "text-zinc-500 italic" : "text-zinc-200"}`}>
                            {source === "closing" ? `"${text}"` : text}
                          </p>

                          {tags.length > 0 && (
                            <div className="mt-3 flex flex-wrap gap-2">
                              {tags.map((tag, i) => (
                                <span key={i} className="rounded-full bg-blue-500/10 px-2.5 py-1 text-[11px] font-medium text-blue-400">
                                  {tag}
                                </span>
                              ))}
                            </div>
                          )}

                          {(call.transcript?.length ?? 0) > 0 && (
                            <button
                              onClick={() => setTranscriptModalCallId(call._id)}
                              className="mt-3 text-xs text-zinc-500 hover:text-blue-400 transition-colors"
                            >
                              View full call →
                            </button>
                          )}
                        </div>
                      )
                    })}
                  </div>
                )}

                {tab === "switchboard" && (
                  <SwitchboardMemory switchboard={client.switchboard} extension={client.knownExtension} />
                )}
              </div>

            </div>
          </>
        )}

      </div>
    </div>

    {transcriptModalCall && (
      <div
        onClick={() => setTranscriptModalCallId(null)}
        className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 p-4"
      >
        <div
          onClick={(e) => e.stopPropagation()}
          className="w-full max-w-2xl max-h-[85vh] rounded-2xl border border-[var(--border)] bg-[var(--bg-main)] flex flex-col overflow-hidden"
        >
          <div className="flex items-center justify-between gap-4 border-b border-zinc-800 p-5">
            <div>
              <h2 className="text-lg font-semibold text-white">
                Call — {new Date(transcriptModalCall.createdAt).toLocaleString("en-US")}
              </h2>
              <div className="mt-1 flex items-center gap-2">
                <span className={`rounded-full px-3 py-1 text-xs ${CALL_STATUS_COLOR[transcriptModalCall.status]}`}>
                  {CALL_STATUS_LABEL[transcriptModalCall.status] ?? transcriptModalCall.status}
                </span>
                {transcriptModalCall.status === "in_progress" && (
                  <span className="text-xs text-emerald-400 animate-pulse">● Live</span>
                )}
              </div>
            </div>
            <button
              onClick={() => setTranscriptModalCallId(null)}
              className="rounded-lg bg-zinc-800 px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-700 transition-colors"
            >
              Close
            </button>
          </div>

          {transcriptModalCall.recordingSid && <CallRecordingPlayer callId={transcriptModalCall._id} />}

          <div className="flex-1 overflow-y-auto p-6 space-y-4">
            <CallTimelineView call={transcriptModalCall} />
            <div ref={transcriptEndRef} />
          </div>
        </div>
      </div>
    )}

    <ExchangeRateModal
      isOpen={rateModalOpen}
      onClose={() => setRateModalOpen(false)}
      onUpdated={(rates) => setKnownCurrencies(rates.map((r) => r.currencyCode))}
    />
    </>
  )
}
