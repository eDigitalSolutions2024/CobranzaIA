import { useEffect, useState } from "react"
import { getClientsPage, deleteClient, type ClientSort } from "../services/clients"
import { api } from "../services/api"
import { getAutomationSettings } from "../services/settings"
import NewClientModal from "../components/NewClientModal"
import ClientDetailModal from "../components/ClientDetailModal"
import ImportInvoicesModal from "../components/ImportInvoicesModal"
import ImportClientsModal from "../components/ImportClientsModal"
import ExportClientsModal from "../components/ExportClientsModal"
import AutoCallToggle from "../components/AutoCallToggle"
import AutoCallEngineToggle from "../components/AutoCallEngineToggle"
import ManualCallFlowSelect from "../components/ManualCallFlowSelect"
import PaymentBadge from "../components/PaymentBadge"
import { hasRegisteredPayment } from "../components/paymentStatus"
import { ArrowDown, ArrowUp, ArrowUpDown, ChevronDown, ChevronUp } from "lucide-react";
import { Switch } from "@mui/material"

const DOCUMENT_LABEL: Record<string, string> = {
  factura: "Invoice",
  contrato: "Contract",
  estado_de_cuenta: "Account statement",
}

// Tooltip de Needs admin: qué documentos pidió y a dónde enviarlos
function needsAdminSummary(client: any): string {
  const docs = (client.needsAdminDocuments ?? []).map((d: string) => DOCUMENT_LABEL[d] || d).join(", ")
  return [docs, client.needsAdminDetail].filter(Boolean).join(" — ")
}

const STATUS_LABEL: Record<string, string> = {
  pending: "Pending",
  contacted: "Contacted",
  negotiating: "Negotiating",
  promised: "Promise",
  paid: "Paid",
  no_response: "No response",
}

/*const STATUS_COLOR: Record<string, string> = {
  pending: "bg-blue-500/10 text-blue-400",
  contacted: "bg-purple-500/10 text-purple-400",
  negotiating: "bg-orange-500/10 text-orange-400",
  promised: "bg-yellow-500/10 text-yellow-400",
  paid: "bg-green-500/10 text-green-400",
  no_response: "bg-zinc-500/10 text-zinc-400",
}*/

const RISK_LABEL: Record<string, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
}

const RISK_COLOR: Record<string, string> = {
  low: "bg-green-500/10 text-green-400",
  medium: "bg-yellow-500/10 text-yellow-400",
  high: "bg-red-500/10 text-red-400",
}

const testingGroup:string [] = [
  'Ever', 'Alberto', 'Laura', 'Ana', 'Lourdes','Esteban','Gerardo','Leslie' 
]

// Clientes por página de la tabla de Customer
const PAGE_SIZE = 50

// Números de página a mostrar con puntos suspensivos: 1 … 4 5 [6] 7 8 … 20
function pageNumbers(current: number, last: number): (number | "…")[] {
  const wanted = new Set([1, last, current - 1, current, current + 1])
  const sorted = [...wanted].filter((n) => n >= 1 && n <= last).sort((a, b) => a - b)
  const out: (number | "…")[] = []
  sorted.forEach((n, i) => {
    if (i > 0 && n - sorted[i - 1] > 1) out.push("…")
    out.push(n)
  })
  return out
}

// Encabezado de columna que ordena la tabla al hacer clic (el orden se aplica en el servidor,
// así abarca a todos los clientes y no solo a los de la página cargada). Solo la columna
// activa muestra flecha de dirección; las demás un ícono neutro. El primer clic ordena en
// la dirección natural de la columna (nombre A→Z, deuda mayor→menor) y los siguientes alternan.
function SortHeader({
  label, asc, desc, descFirst, sort, setSort, hintAsc, hintDesc,
}: {
  label: string
  asc: ClientSort
  desc: ClientSort
  descFirst: boolean
  sort: ClientSort
  setSort: (value: ClientSort) => void
  hintAsc: string
  hintDesc: string
}) {
  const active = sort === asc || sort === desc
  const next: ClientSort = !active ? (descFirst ? desc : asc) : sort === asc ? desc : asc
  return (
    <button
      onClick={() => setSort(next)}
      title={`Sort by ${label.toLowerCase()}: ${next === asc ? hintAsc : hintDesc}`}
      className={`flex items-center gap-1 cursor-pointer hover:text-white ${active ? "text-white" : "text-zinc-500"}`}
    >
      {label}
      {!active ? <ArrowUpDown size={13} /> : sort === asc ? <ArrowUp size={14} /> : <ArrowDown size={14} />}
    </button>
  )
}

export default function ClientsPage() {
  const [clients, setClients] = useState<any[]>([])
  // Un solo orden activo a la vez (por deuda o por nombre); por defecto, mayor deuda primero
  const [sort, setSort] = useState<ClientSort>("debt_desc")
  // Paginación: el servidor entrega PAGE_SIZE clientes por página y el total
  const [page, setPage] = useState(1)
  const [pages, setPages] = useState(1)
  const [total, setTotal] = useState(0)
  // Pestaña activa: todos los clientes o solo los de pago domiciliado
  const [tab, setTab] = useState<"all" | "directDebit">("all")
  const [directDebitTotal, setDirectDebitTotal] = useState(0)
  // Pasos del ciclo automático (AUTO_CYCLE_STEPS del backend) — Auto Outreach se muestra "x/N"
  const [autoCycleSteps, setAutoCycleSteps] = useState(4)
  useEffect(() => {
    getAutomationSettings()
      .then((d) => setAutoCycleSteps(d.autoCycleSteps ?? 4))
      .catch(() => {})
  }, [])
  const [openModal, setOpenModal] = useState(false)
  const [importInvoicesOpen, setImportInvoicesOpen] = useState(false)
  const [monthMasterOpen, setMonthMasterOpen] = useState(false)
  const [exportModalOpen, setExportModalOpen] = useState(false)
  const [callingId, setCallingId] = useState<string | null>(null)
  const [callingPilotId, setCallingPilotId] = useState<string | null>(null)
  const [notifyingId, setNotifyingId] = useState<string | null>(null)
  const [markingSentId, setMarkingSentId] = useState<string | null>(null)
  const [notifyResult, setNotifyResult] = useState<Record<string, { label: string; tone: "success" | "warning" | "error" }>>({})
  const [detailId, setDetailId] = useState<string | null>(null)
  const [expandedClientId, setExpandedClientId] = useState<string | null>(null)
  const [deletingId, setDeletingId] = useState<string | null>(null)
  const [editingClient, setEditingClient] = useState<any | null>(null)
  const [checkedClientId, setCheckedClientId] = useState<string | null>(null);

  async function handleCall(clientId: string) {
    setCallingId(clientId)
    try {
      await api("/voice/outbound", {
        method: "POST",
        body: JSON.stringify({ clientId }),
      })
    } catch {
      alert("Error starting the call")
    } finally {
      setCallingId(null)
    }
  }

  // Piloto Deepgram + Claude + ElevenLabs (voiceStreamCartesia.controller.ts) — camino
  // aislado de producción, solo para pruebas puntuales. No hay botón en la UI para esto
  // hasta ahora, así que hasta ahora la única forma de probarlo era curl/Postman.
  async function handleCallPilot(clientId: string) {
    setCallingPilotId(clientId)
    try {
      await api("/voice/outbound-cartesia", {
        method: "POST",
        body: JSON.stringify({ clientId }),
      })
    } catch {
      alert("Error starting the pilot call")
    } finally {
      setCallingPilotId(null)
    }
  }

  function showNotifyResult(clientId: string, result: { label: string; tone: "success" | "warning" | "error" }) {
    setNotifyResult((prev) => ({ ...prev, [clientId]: result }))
    setTimeout(() => {
      setNotifyResult((prev) => {
        const next = { ...prev }
        delete next[clientId]
        return next
      })
    }, 8000)
  }

  function describeCallOutcome(data: { status: string; answeredBy: string | null }): { label: string; tone: "success" | "warning" | "error" } {
    if (data.status === "no-answer") return { label: "No contestó", tone: "error" }
    if (data.status === "busy") return { label: "Línea ocupada", tone: "error" }
    if (data.status === "failed" || data.status === "canceled") return { label: "No se pudo conectar", tone: "error" }
    if (data.answeredBy === "human") return { label: "Contestó el agente", tone: "success" }
    if (data.answeredBy && data.answeredBy.startsWith("machine")) return { label: "Cayó a buzón de voz", tone: "warning" }
    return { label: "Llamada completada", tone: "warning" }
  }

  async function pollNotifyStatus(clientId: string, callSid: string, attempt = 0) {
    if (attempt > 12) {
      showNotifyResult(clientId, { label: "No se pudo confirmar", tone: "warning" })
      return
    }
    try {
      const data = await api(`/voice/notify-human-status/${callSid}`)
      const finished = ["completed", "busy", "no-answer", "failed", "canceled"].includes(data.status)
      if (!finished) {
        setTimeout(() => pollNotifyStatus(clientId, callSid, attempt + 1), 3000)
        return
      }
      showNotifyResult(clientId, describeCallOutcome(data))
    } catch {
      setTimeout(() => pollNotifyStatus(clientId, callSid, attempt + 1), 3000)
    }
  }

  // "Mark sent": el administrador ya envió los documentos pedidos — quita Needs Admin
  // (independiente de Needs agent / requiresHuman)
  async function handleMarkSent(clientId: string) {
    setMarkingSentId(clientId)
    try {
      await api(`/clients/${clientId}/needs-admin/sent`, { method: "POST" })
      setClients((prev) =>
        prev.map((c) => (c._id === clientId ? { ...c, needsAdmin: false, needsAdminDocuments: [], needsAdminDetail: null } : c))
      )
    } catch {
      alert("Error marking the documents as sent")
    } finally {
      setMarkingSentId(null)
    }
  }

  async function handleNotifyHuman(clientId: string) {
    setNotifyingId(clientId)
    try {
      const { callSid } = await api("/voice/notify-human", {
        method: "POST",
        body: JSON.stringify({ clientId }),
      })
      setClients((prev) => prev.map((c) => (c._id === clientId ? { ...c, requiresHuman: false } : c)))
      setNotifyingId(null)
      if (callSid) pollNotifyStatus(clientId, callSid)
    } catch {
      alert("Error notifying the human agent")
      setNotifyingId(null)
    }
  }

  async function onClickAccordion(id: string) {
    setExpandedClientId((prev) => (prev === id ? null : id))
  }

  async function handleDelete(clientId: string, clientName: string) {
    if (!confirm(`Delete client "${clientName}"? This cannot be undone.`)) return
    setDeletingId(clientId)
    try {
      await deleteClient(clientId)
      // Se recarga la página (no solo se quita la fila) para que el total y el relleno de
      // la página con el siguiente cliente queden bien
      await loadClients()
    } catch (error) {
      console.log(error)
      alert("Error deleting client")
    } finally {
      setDeletingId(null)
    }
  }

  useEffect(() => {
    loadClients()
  }, [sort, page, tab])

  async function loadClients() {
    try {
      const data = await getClientsPage(sort, page, PAGE_SIZE, undefined, tab === "directDebit")
      setDirectDebitTotal(data.directDebitTotal ?? 0)
      setTotal(data.total)
      setPages(data.pages)
      // La página actual ya no existe (ej. se borró el último cliente de la última
      // página): se regresa a la última que sí tiene clientes, lo que recarga solo.
      if (data.pages > 0 && page > data.pages) {
        setPage(data.pages)
        return
      }
      setClients(data.clients)
    } catch (error) {
      console.log(error)
    }
  }

  function changeTab(next: "all" | "directDebit") {
    if (next === tab) return
    setClients([])
    setTotal(0)
    setPage(1)
    setTab(next)
  }

  // Cambiar el orden regresa a la primera página (la página 3 de otro orden no tiene relación)
  function changeSort(value: ClientSort) {
    setSort(value)
    setPage(1)
  }
  async function onHandleHideBtns(id: string) {
    setCheckedClientId((prev) => prev === id ? null : id);
  }

  return (
    <>
      <div className="space-y-6">

        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-4xl font-bold">Customer</h1>
            <p className="mt-2 text-zinc-400">Smart collection management</p>
          </div>
          <div className="flex items-center gap-3">
            <AutoCallToggle />
            <AutoCallEngineToggle />
            <ManualCallFlowSelect />
            <button
              onClick={() => setImportInvoicesOpen(true)}
              className="rounded-xl bg-zinc-800 px-5 py-3 font-medium hover:bg-zinc-700 cursor-pointer"
            >
              Import Invoices
            </button>
            {/* Oculto: los clientes nuevos ya llegan por Import Invoices
            <button
              onClick={() => setMonthMasterOpen(true)}
              className="rounded-xl bg-zinc-800 px-5 py-3 font-medium hover:bg-zinc-700 cursor-pointer"
            >
              New Client Month Master
            </button>*/}
            <button
              onClick={() => setExportModalOpen(true)}
              className="rounded-xl bg-zinc-800 px-5 py-3 font-medium hover:bg-zinc-700 cursor-pointer"
            >
              Export Clients
            </button>
            <button
              onClick={() => { setEditingClient(null); setOpenModal(true) }}
              className="rounded-xl bg-brand px-5 py-3 font-medium hover:bg-brand-light cursor-pointer"
            >
              New client
            </button>
          </div>
        </div>

        <div className="rounded-2xl border border-[var(--border)] bg-[var(--bg-main)] p-6">
          <div className="mb-4 flex gap-1 border-b border-zinc-800">
            {([["all", "All customers"], ["directDebit", "Direct debit"]] as const).map(([key, label]) => (
              <button
                key={key}
                onClick={() => changeTab(key)}
                className={`px-4 py-2.5 text-sm font-medium transition-colors cursor-pointer ${
                  tab === key ? "border-b-2 border-blue-500 text-white" : "text-zinc-500 hover:text-zinc-300"
                }`}
              >
                {label}
                {key === "directDebit" && <span className="ml-1.5 text-xs text-zinc-500">{directDebitTotal}</span>}
              </button>
            ))}
          </div>
          <div className="overflow-x-auto">
            <table className="w-full">
              <thead>
                <tr className="border-b border-zinc-800 text-left">
                  <th className="pb-4 text-sm text-zinc-500">
                    <SortHeader label="Customer Name" asc="name_asc" desc="name_desc" descFirst={false} sort={sort} setSort={changeSort} hintAsc="A to Z" hintDesc="Z to A" />
                  </th>
                  <th className="pb-4 text-sm text-zinc-500">Phone</th>
                  <th className="pb-4 text-sm text-zinc-500">
                    <SortHeader label="USD Amount" asc="debt_asc" desc="debt_desc" descFirst sort={sort} setSort={changeSort} hintAsc="lowest first" hintDesc="highest first" />
                  </th>
                  <th className="pb-4 text-sm text-zinc-500">Risk</th>
                  <th className="pb-4 text-sm text-zinc-500">Last contact</th>
                  <th className="pb-4 text-sm text-zinc-500">Payment Promise</th>
                  <th className="pb-4 text-sm text-zinc-500">Auto Outreach</th>
                  <th className="pb-4 text-sm text-zinc-500">Classification</th>
                </tr>
              </thead>
              <tbody>
                {clients.map((client) => {
                  const expanded = expandedClientId === client._id;
                  const checked = checkedClientId === client._id; 
                  return (
                  <>
                  <tr
                    key={client._id}
                    className={`border-b transition-colors ${
                      client.requiresHuman
                        ? "border-red-900/60 bg-red-500/10 hover:bg-red-500/20"
                        : hasRegisteredPayment(client)
                          ? "border-green-900/60 bg-green-500/10 hover:bg-green-500/20"
                          : client.needsAdmin
                          ? "border-yellow-900/60 bg-yellow-500/10 hover:bg-yellow-500/20"
                          : "border-zinc-800 hover:bg-zinc-800/40"
                    }`}
                  >

                    <td onClick={() => setDetailId(client._id)} className="py-4 font-medium cursor-pointer">
                      <div className="flex items-center gap-2">
                        {client.name}

                        {testingGroup.map((name) => {
                          return(
                                client.name.trim().split(' ')[0] === name &&  ( 
                                <span className="rounded-full bg-green-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-green-400">
                                  Test Group Calls
                                </span>
                              )
                          )
                        })
                        }
                        {client.requiresHuman && (
                          <span className="rounded-full bg-red-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-red-400">
                            Needs agent
                          </span>
                        )}
                        {client.needsAdmin && (
                          <span
                            title={needsAdminSummary(client)}
                            className="rounded-full bg-yellow-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-yellow-400"
                          >
                            Needs admin
                          </span>
                        )}
                        {hasRegisteredPayment(client) && <PaymentBadge client={client} />}
                        {client.directDebit && (
                          <span className="rounded-full bg-cyan-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-cyan-400 whitespace-nowrap">
                            Direct debit
                          </span>
                        )}
                      </div>
                    </td>
                    <td className="py-4 text-zinc-400">{client.phone}</td>
                    <td className="py-4 text-zinc-300">
                      {client.debt != null
                        ? `$${Number(client.debt).toLocaleString("en-US")}`
                        : "—"}
                    </td>
                    <td className="py-4">
                      <span
                        className={`rounded-full px-3 py-1 text-sm ${
                          RISK_COLOR[client.risk] || "bg-zinc-500/10 text-zinc-400"
                        }`}
                      >
                        {RISK_LABEL[client.risk] || client.risk}
                      </span>
                    </td>
                    <td className="py-4 text-zinc-500">
                      {client.lastContactAt
                        ? new Date(client.lastContactAt).toLocaleDateString("en-US")
                        : "—"}
                    </td>
                    <td className="py-4 text-zinc-300">
                      {client.paymentPromiseAmount != null
                        ? `$${Number(client.paymentPromiseAmount).toLocaleString("en-US")}`
                        : "—"}
                    </td>
                    <td className="py-4">
                      <span className="text-zinc-300">{client.autoCallAttempt ?? 0}/{autoCycleSteps}</span>
                      {client.autoCycleExhausted && (
                        <span
                          title={`Se completaron los ${autoCycleSteps} paso(s) del ciclo automático sin respuesta`}
                          className="ml-2 rounded-full bg-yellow-500/20 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-yellow-400"
                        >
                          No response
                        </span>
                      )}
                      {client.collectionExcludedUntil && new Date(client.collectionExcludedUntil) > new Date() && (
                        <span
                          title={`${client.collectionExclusionReason ?? "Excluido"} — pausado hasta el ${new Date(
                            client.collectionExcludedUntil
                          ).toLocaleDateString("en-US")}`}
                          className={`ml-2 rounded-full px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide ${
                            hasRegisteredPayment(client) ? "bg-green-500/20 text-green-400" : "bg-blue-500/20 text-blue-400"
                          }`}
                        >
                          Excluded
                        </span>
                      )}
                    </td>
                    <td className="py-4">
                      {/* Resultado de la última llamada; si nunca se le ha llamado, la
                          última intención detectada por WhatsApp */}
                      {client.lastCallDisposition ? (
                        <span
                          title={client.lastCallAt ? `Última llamada: ${new Date(client.lastCallAt).toLocaleString("en-US")}` : undefined}
                          className="rounded-full bg-zinc-800 px-2 py-1 text-xs text-zinc-300"
                        >
                          {client.lastCallDisposition}
                        </span>
                      ) : (
                        client.lastIntent && client.lastIntent !== "general" && (
                          <span className="rounded-full bg-zinc-800 px-2 py-1 text-xs text-zinc-300">
                            {client.lastIntent}
                          </span>
                        )
                      )}
                    </td>
                       <td>
                    </td>
                    <td>
                      <button
                      onClick={() => onClickAccordion(client._id)}
                      className="text-blue-400 hover:text-blue-300 flex items center align-center justify-center gap-2 cursor-pointer"
                    >
                      {expanded ? (
                      <>
                        <p>Hide</p>
                        <ChevronDown size={24} />
                      </>
                    ) : (
                      <>
                        <p>Show</p>
                        <ChevronUp size={24} />
                      </>
                    )}
                    </button>
                    </td>
                  </tr>
                 {expanded && (
                  <tr className="bg-zinc-950/50">
                    <td colSpan={10} className="p-5">
                      <div className="rounded-xl border border-[var(--border)] bg-[var(--bg-main)] overflow-hidden">
                        <table className="w-full">
                          <thead>
                            <tr className="border-b border-zinc-800">
                              {/*<th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Country
                              </th>*/}
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Customer ID
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Team
                              </th>
                              {/*<th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Team Leader
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Collector
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Invoice #
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Create Date
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Due Date
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Aging Bucket
                              </th> 
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Loan / Lease
                              </th>*/}
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Debt
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Status
                              </th>
                              {/*<th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Channel
                              </th>*/}
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Contact
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Next Action
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Payment Promise
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Date Promise
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Intent
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Excluded until
                              </th>
                              <th className="px-4 py-3 text-left text-xs font-medium text-zinc-500">
                                Conclusion Call
                              </th>
                            </tr>
                          </thead>

                          <tbody>
                            <tr className="border-b border-zinc-800">
                              {/*<td className="px-4 py-3">{client.country || "—"}</td>*/}

                              <td className="px-4 py-3">{client.customerId || "—"}</td>

                              <td className="px-4 py-3">{client.team || "—"}</td>

                              {/*<td className="px-4 py-3">{client.teamLeader || "—"}</td>

                              <td className="px-4 py-3">{client.collector || "—"}</td>*/}

                              {/* Celdas de las columnas ocultas arriba (Invoice #, Create Date, Due Date,
                                  Aging Bucket, Loan / Lease) — deben comentarse/descomentarse JUNTO con sus
                                  <th>, si no el cuerpo queda desfasado respecto al encabezado.
                              <td className="px-4 py-3">{client.invoiceNumber || "—"}</td>

                              <td className="px-4 py-3">
                                {client.createDate
                                  ? new Date(client.createDate).toLocaleDateString("en-US")
                                  : "—"}
                              </td>

                              <td className="px-4 py-3">
                                {client.dueDate
                                  ? new Date(client.dueDate).toLocaleDateString("en-US")
                                  : "—"}
                              </td>

                              <td className="px-4 py-3">{client.agingTarget || "—"}</td>

                              <td className="px-4 py-3">{client.loanLease || "—"}</td>
                              */}

                              <td className="px-4 py-3">
                                {client.debt != null
                                  ? `$${Number(client.debt).toLocaleString("en-US")}`
                                  : "—"}
                              </td>

                              <td className="px-4 py-3">
                                {STATUS_LABEL[client.status] || client.status || "—"}
                              </td>

                              {/*<td className="px-4 py-3">{client.channel || "—"}</td>*/}

                              <td className="px-4 py-3">{client.contact || "—"}</td>

                              <td className="px-4 py-3">{client.nextAction || "—"}</td>

                              <td className="px-4 py-3">
                                {client.paymentPromiseAmount != null
                                  ? `$${Number(client.paymentPromiseAmount).toLocaleString(
                                      "en-US"
                                    )}`
                                  : "—"}
                              </td>

                              <td className="px-4 py-3">
                                {client.datePromise
                                  ? new Date(client.datePromise).toLocaleDateString("en-US")
                                  : "—"}
                              </td>

                              <td className="px-4 py-3">
                                {client.lastIntent || "—"}
                              </td>

                              <td className="px-4 py-3">
                                {client.collectionExcludedUntil && new Date(client.collectionExcludedUntil) > new Date() ? (
                                  new Date(client.collectionExcludedUntil).toLocaleDateString("en-US")
                                ) : (
                                  "—"
                                )}
                              </td>

                              <td className="px-4 py-3 text-white">
                                {/* Conclusión de la última llamada; para clientes cuya última
                                    llamada es anterior a este campo, el motivo de exclusión vigente */}
                                {client.lastCallConclusion ||
                                  (client.collectionExcludedUntil && new Date(client.collectionExcludedUntil) > new Date()
                                    ? client.collectionExclusionReason
                                    : null) ||
                                  "—"}
                              </td>
                            </tr>
                          </tbody>
                        </table>
                      </div>
                    </td>

                    <td className="py-4">
                      <div className="ml-4">
                        <Switch checked={checked} onChange={() => onHandleHideBtns(client._id)}
                                sx={{
                                  "& .MuiSwitch-track": {
                                  backgroundColor: "var(--bg-white)"
                                  },
                                  "& .MuiSwitch-switchBase.Mui-checked": {
                                    color: "#e53855",
                                  },
                                  '& .MuiSwitch-switchBase.Mui-checked + .MuiSwitch-track': {
                                    backgroundColor: "var(--brand-main)"
                                  },
                                }} />
                        {checked  ?
                        (<h1 className="m-1">Close Actions</h1>) 
                        :     
                        (<h1 className="m-1">Open Actions</h1>)     
                        }
                      </div>        
                          
                      {checked && expanded && (
                        <div className="flex items-center gap-2 mx-3 my-3">
                           <h1>{expanded}</h1>
                          <button
                            onClick={(e) => { e.stopPropagation(); handleCall(client._id) }}
                            disabled={callingId === client._id}
                            className="flex items-center gap-1.5 rounded-lg bg-emerald-600/20 px-3 py-1.5 text-xs font-medium text-emerald-400 hover:bg-emerald-600/40 disabled:cursor-not-allowed disabled:opacity-50 transition-colors cursor-pointer"
                          >
                            {callingId === client._id ? (
                              <>
                                <svg className="h-3 w-3 animate-spin" viewBox="0 0 24 24" fill="none">
                                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                                </svg>
                                Calling...
                              </>
                            ) : (
                              <>
                                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="currentColor">
                                  <path d="M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1-9.4 0-17-7.6-17-17 0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1L6.6 10.8z"/>
                                </svg>
                                Call
                              </>
                            )}
                          </button>

                          <button
                            onClick={(e) => { e.stopPropagation(); handleCallPilot(client._id) }}
                            disabled={callingPilotId === client._id}
                            title="Piloto Deepgram + Claude + ElevenLabs — camino aislado de producción"
                            className="flex items-center gap-1.5 rounded-lg bg-purple-600/20 px-3 py-1.5 text-xs font-medium text-purple-400 hover:bg-purple-600/40 disabled:cursor-not-allowed disabled:opacity-50 transition-colors cursor-pointer"
                          >
                            {callingPilotId === client._id ? (
                              <>
                                <svg className="h-3 w-3 animate-spin" viewBox="0 0 24 24" fill="none">
                                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                                </svg>
                                Calling...
                              </>
                            ) : (
                              <>
                                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="currentColor">
                                  <path d="M6.6 10.8c1.4 2.8 3.8 5.1 6.6 6.6l2.2-2.2c.3-.3.7-.4 1-.2 1.1.4 2.3.6 3.6.6.6 0 1 .4 1 1V20c0 .6-.4 1-1 1-9.4 0-17-7.6-17-17 0-.6.4-1 1-1h3.5c.6 0 1 .4 1 1 0 1.3.2 2.5.6 3.6.1.3 0 .7-.2 1L6.6 10.8z"/>
                                </svg>
                                Test ElevenLabs
                              </>
                            )}
                          </button>

                          <button
                            onClick={(e) => { e.stopPropagation(); handleNotifyHuman(client._id) }}
                            disabled={notifyingId === client._id}
                            className="flex items-center gap-1.5 rounded-lg bg-red-600/20 px-3 py-1.5 text-xs font-medium text-red-400 hover:bg-red-600/40 disabled:cursor-not-allowed disabled:opacity-50 transition-colors cursor-pointer"
                          >
                            {notifyingId === client._id ? (
                              <>
                                <svg className="h-3 w-3 animate-spin" viewBox="0 0 24 24" fill="none">
                                  <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                                  <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                                </svg>
                                Notifying...
                              </>
                            ) : (
                              <>
                                <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                  <path strokeLinecap="round" strokeLinejoin="round" d="M12 9v3.75m9-.75a9 9 0 11-18 0 9 9 0 0118 0zm-8.25 3h.008v.008h-.008V15z" />
                                </svg>
                                Notify agent
                              </>
                            )}
                          </button>

                          {client.needsAdmin && (
                            <button
                              onClick={(e) => { e.stopPropagation(); handleMarkSent(client._id) }}
                              disabled={markingSentId === client._id}
                              title={needsAdminSummary(client)}
                              className="flex items-center gap-1.5 rounded-lg bg-yellow-500/20 px-3 py-1.5 text-xs font-medium text-yellow-400 hover:bg-yellow-500/40 disabled:cursor-not-allowed disabled:opacity-50 transition-colors cursor-pointer"
                            >
                              {markingSentId === client._id ? "Saving..." : "Mark sent"}
                            </button>
                          )}

                          {notifyResult[client._id] && (
                            <span
                              className={`rounded-full px-2.5 py-1 text-[11px] font-medium whitespace-nowrap ${
                                notifyResult[client._id].tone === "success"
                                  ? "bg-emerald-500/15 text-emerald-400"
                                  : notifyResult[client._id].tone === "warning"
                                    ? "bg-amber-500/15 text-amber-400"
                                    : "bg-red-500/15 text-red-400"
                              }`}
                            >
                              {notifyResult[client._id].label}
                            </span>
                          )}

                          <button
                            onClick={(e) => { e.stopPropagation(); setEditingClient(client); setOpenModal(true) }}
                            className="flex items-center gap-1.5 rounded-lg bg-blue-600/20 px-3 py-1.5 text-xs font-medium text-blue-400 hover:bg-blue-600/40 transition-colors cursor-pointer"
                          >
                            <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                              <path strokeLinecap="round" strokeLinejoin="round" d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7" />
                              <path strokeLinecap="round" strokeLinejoin="round" d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z" />
                            </svg>
                            Edit
                          </button>

                          <button
                            onClick={(e) => { e.stopPropagation(); handleDelete(client._id, client.name) }}
                            disabled={deletingId === client._id}
                            className="flex items-center gap-1.5 rounded-lg bg-red-600/20 px-3 py-1.5 text-xs font-medium text-red-400 hover:bg-red-600/40 disabled:cursor-not-allowed disabled:opacity-50 transition-colors cursor-pointer"
                          >
                            {deletingId === client._id ? (
                              <svg className="h-3 w-3 animate-spin" viewBox="0 0 24 24" fill="none">
                                <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                                <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8v8z" />
                              </svg>
                            ) : (
                              <svg className="h-3 w-3" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                                <path strokeLinecap="round" strokeLinejoin="round" d="M6 7h12M9 7V5a1 1 0 011-1h4a1 1 0 011 1v2m2 0-1 12a2 2 0 01-2 2H8a2 2 0 01-2-2L5 7h14z" />
                              </svg>
                            )}
                            Delete
                          </button>
                        </div>
                        )} 
                    </td>
                  </tr>
                )}
                  </>
                  )
                })}

                {clients.length === 0 && (
                  <tr>
                    <td colSpan={24} className="py-8 text-center text-zinc-500">
                      {tab === "directDebit" ? "No customers with direct debit yet" : "No clients registered"}
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {/* Paginación — la tabla carga PAGE_SIZE clientes por vez, el servidor entrega el total */}
          {total > 0 && (
            <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-zinc-800 pt-4">
              <p className="text-sm text-zinc-400">
                Showing {(page - 1) * PAGE_SIZE + 1}–{Math.min(page * PAGE_SIZE, total)} of {total.toLocaleString("en-US")} customers
              </p>
              {pages > 1 && (
                <div className="flex items-center gap-1">
                  <button
                    onClick={() => setPage(page - 1)}
                    disabled={page <= 1}
                    className="rounded-lg px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                  >
                    Previous
                  </button>
                  {pageNumbers(page, pages).map((n, i) =>
                    n === "…" ? (
                      <span key={`gap-${i}`} className="px-2 text-zinc-500">…</span>
                    ) : (
                      <button
                        key={n}
                        onClick={() => setPage(n)}
                        className={`min-w-9 rounded-lg px-3 py-1.5 text-sm cursor-pointer ${
                          n === page ? "bg-blue-600 text-white" : "text-zinc-300 hover:bg-zinc-800"
                        }`}
                      >
                        {n}
                      </button>
                    )
                  )}
                  <button
                    onClick={() => setPage(page + 1)}
                    disabled={page >= pages}
                    className="rounded-lg px-3 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800 disabled:cursor-not-allowed disabled:opacity-40 cursor-pointer"
                  >
                    Next
                  </button>
                </div>
              )}
            </div>
          )}
        </div>

      </div>

      <NewClientModal
        isOpen={openModal}
        client={editingClient}
        onClose={() => { setOpenModal(false); setEditingClient(null) }}
        onSave={async () => {
          await loadClients()
          setOpenModal(false)
          setEditingClient(null)
        }}
      />

      <ClientDetailModal
        clientId={detailId}
        onClose={() => {
          setDetailId(null)
          loadClients()
        }}
      />

      <ImportInvoicesModal
        isOpen={importInvoicesOpen}
        onClose={() => setImportInvoicesOpen(false)}
        onImported={loadClients}
      />

      {/* Import mensual del "maestro de clientes" — solo altas de clientes nuevos, sin
          facturas. Carga desactivada hasta tener la plantilla del reporte: cuando llegue,
          pasar aquí `onUpload` (import propio con el mapeo de columnas del maestro) y
          quitar `uploadDisabledReason` y `showTemplateLink={false}` según corresponda. */}
      <ImportClientsModal
        isOpen={monthMasterOpen}
        onClose={() => setMonthMasterOpen(false)}
        onImported={loadClients}
        title="New Client Month Master"
        description="Monthly client master report: adds only NEW clients (existing ones are skipped) and never touches invoices."
        showTemplateLink={false}
        uploadDisabledReason="Coming soon — waiting for the report template to set up the column mapping."
      />

      <ExportClientsModal
        isOpen={exportModalOpen}
        onClose={() => setExportModalOpen(false)}
      />
    </>
  )
}
