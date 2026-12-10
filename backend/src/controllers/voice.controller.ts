import { Request, Response } from 'express'
import mongoose from 'mongoose'
import twilio from 'twilio'
import axios from 'axios'
import ExcelJS from 'exceljs'
import Call from '../models/Call'
import Client from '../models/Client'
import { findClientByPhone } from '../services/customerLookup.service'
import { analyzeCallTranscript, ClientInfo } from '../services/claudeVoice.service'
import { DispositionStatus, nextActionFor } from '../config/disposition'
import { runAction } from '../services/flowActions.service'
import { applyFollowUpRules } from '../services/followUpEscalation.service'
import { excludeForPayment, paymentExclusionReason } from '../services/paymentExclusion.service'
import { recordPaymentFromCall } from '../services/paymentRecord.service'
import { CLIENT_REPORT_FIELDS, buildClientReportFilter, splitFilterValues } from '../utils/reportFilters'
import { CALL_EXPORT_COLUMNS, CLIENT_EXPORT_COLUMNS, toCallExportRow, toClientExportRow } from '../utils/clientExport'
import AutomationSettings, { DEFAULT_RECORDING_RETENTION, type RecordingRetentionConfig, type VoiceEngine } from '../models/AutomationSettings'
import { AUTO_CYCLE_STEPS, VOICE_MAX_CALL_SECONDS, PREDIAL_EXTENSION } from '../config/autoCall'


// Traduce lo que ya pasó en la llamada (qué function tool disparó el agente, o si
// nunca hubo conversación real) a un Status del catálogo fijo — no se le pregunta
// a una IA, se deriva de decisiones que la IA ya tomó en vivo durante la llamada
// (ver voiceStream.controller.ts, calledFunctions).
//
// Definiciones del negocio de cada estado (las usa esta función):
//  - Extension required: es necesaria una extensión (menú automático / no se llegó a la persona).
//  - Follow up: llamada agendada o nuevo responsable de la cuenta sin teléfono. Tiene un segundo intento del
//    agente y, si no se resuelve, pasa a Collector Assistance (ver followUpEscalation.service.ts).
//  - Prefers CAS support (se muestra como Collector Assistance): el cliente pide un asesor o cobrador, hay una
//    disputa con ticket, o un Follow up no se resolvió en el segundo intento. NO es un número equivocado.
//  - Wrong number: número equivocado.  Phone number updated: se obtuvo un teléfono nuevo.
//  - Email contact only: el cliente pide ser contactado solo por correo.
//  - Invoices received: el cliente confirmó que recibió sus facturas (sin un resultado mayor).
export function computeVoiceDisposition(calledFunctions: string[], relevantTurnCount: number): DispositionStatus {
  const called = (fn: string) => calledFunctions.includes(fn)
  if (called('marcar_extension')) return 'Extension required'
  if (called('marcar_negativa_pago')) return 'Payment refused'
  if (called('marcar_pago_en_proceso')) return 'Payment in process'
  // Domiciliado = pago programado con fecha (ver crm.mark_domiciliado)
  if (called('registrar_promesa_pago') || called('marcar_pago_domiciliado')) return 'Payment scheduled'
  if (called('marcar_saldo_pagado')) return 'Payment received'
  if (called('marcar_numero_equivocado')) return 'Wrong number'
  if (called('solo_contacto_correo')) return 'Email contact only'
  if (called('solicitar_documentos') || called('marcar_factura_no_recibida')) {
    return 'Invoice, statement or contract required'
  }
  if (called('telefono_actualizado')) return 'Phone number updated'
  // Una disputa va directo a Collector Assistance (sin segundo intento del agente, que no la resuelve). Gana sobre
  // programar_llamada/actualizar_contacto si en la misma llamada hubo las dos.
  if (called('marcar_ticket_aclaracion')) return 'Prefers CAS support'
  if (called('programar_llamada') || called('actualizar_contacto')) {
    return 'Follow up'
  }
  if (called('requerir_humano')) return 'Prefers CAS support'
  // Esperó en línea (menú automático / recepción) y nunca confirmó a la persona: no hubo
  // contacto con quien se buscaba — es el mismo caso que 'Extension required'.
  if ((called('esperar_en_linea') || called('marcar_digito')) && !called('confirmar_identidad')) {
    return 'Extension required'
  }
  if (called('marcar_facturas_recibidas')) return 'Invoices received'
  if (relevantTurnCount < 2) return 'Customer hung up'
  return 'Contact made - No resolution'
}

// Status del cliente (enum de Client.status) según el resultado de su última llamada.
// null = no tocarlo: 'Payment received' lo decide crm.mark_payment_reported según si el
// proveedor de pagos confirma el pago (no basta con que el cliente diga que ya pagó).
const CLIENT_STATUS_BY_DISPOSITION: Partial<Record<DispositionStatus, string | null>> = {
  'No answer': 'no_response',
  'Voice mail': 'no_response',
  'Customer hung up': 'no_response',
  'Payment scheduled': 'promised',
  'Payment in process': 'negotiating',
  // Llegar a un menú o recepción NO es negociar: el status del cliente no se toca (antes
  // quedaba en 'negotiating' y la tabla mostraba Negotiating para clientes que nunca hablaron)
  'Extension required': null,
  'Wrong number': null,
  'Payment received': null,
}

async function applyDisposition(
  callId: mongoose.Types.ObjectId,
  clientId: mongoose.Types.ObjectId | undefined | null,
  status: DispositionStatus
): Promise<void> {
  const nextAction = nextActionFor(status)
  await Call.findByIdAndUpdate(callId, { disposition: status, nextAction })
  if (clientId) {
    // Cualquier otra disposition implica que sí contestó una persona → 'contacted'
    const clientStatus = status in CLIENT_STATUS_BY_DISPOSITION ? CLIENT_STATUS_BY_DISPOSITION[status] : 'contacted'
    await Client.findByIdAndUpdate(clientId, {
      nextAction,
      lastCallDisposition: status,
      lastCallAt: new Date(),
      // Se limpia aquí para no dejar la conclusión de una llamada anterior; si hubo
      // conversación, processCallStatusUpdate la vuelve a llenar tras el análisis.
      lastCallConclusion: null,
      ...(clientStatus ? { status: clientStatus } : {}),
    })
    // Registró algo de pago: fuera de las llamadas automáticas hasta fin de mes (ver paymentExclusion.service.ts)
    const paymentReason = paymentExclusionReason(status)
    if (paymentReason) await excludeForPayment(clientId, paymentReason)
    // El pago queda guardado con el cliente, aparte de la llamada (ver paymentRecord.service.ts)
    if (paymentReason || status === 'Payment refused') {
      const call = await Call.findById(callId).select('clientId callSid amount promiseDate createdAt').lean()
      if (call) await recordPaymentFromCall(call as any, status)
    }
  }
}

// Con AUTO_CALL_TEST_MODE=true (mismo env var que autoCallScheduler.service.ts) los gaps
// se acortan a minutos, para poder ver el ciclo completo en una sola sesión de prueba en
// vez de esperar días reales.
const AUTO_CALL_TEST_MODE = process.env.AUTO_CALL_TEST_MODE === 'true'

// Cuánto esperar antes del siguiente paso del ciclo tras una llamada sin respuesta —
// entre las dos LLAMADAS (pasos 1->2) se da más margen que entre los MENSAJES que
// siguen (pasos 2->3->4, ver autoCallScheduler.service.ts para el resto del ciclo:
// arranca cada paso; esta función solo reacciona al RESULTADO de una llamada ya hecha).
const AUTO_CALL_RETRY_GAP_DAYS = 2
const AUTO_MESSAGE_GAP_MS = AUTO_CALL_TEST_MODE ? 30 * 1000 : 1 * 24 * 60 * 60 * 1000

// Cuándo toca la segunda llamada: desde el INICIO (00:00 CDMX, UTC-6) del día que cae AUTO_CALL_RETRY_GAP_DAYS
// después, no 48 horas exactas — así entra en cualquier lote de ese día (con horas exactas, una llamada de las
// 18:10 del miércoles quedaba lista el viernes a las 18:10, después del último lote, y se perdía la semana).
function nextCallRetryAt(now: Date = new Date()): Date {
  if (AUTO_CALL_TEST_MODE) return new Date(now.getTime() + 30 * 1000)
  const wall = new Date(now.getTime() - 6 * 3600_000)
  return new Date(Date.UTC(wall.getUTCFullYear(), wall.getUTCMonth(), wall.getUTCDate() + AUTO_CALL_RETRY_GAP_DAYS, 6))
}

// El usuario decidió qué cuenta como "no hubo respuesta" para reintentar: no contestó/
// ocupado/falló la conexión (disposition 'No answer', puesta directo en handleStatus) Y
// buzón de voz — que aquí se detecta indirectamente vía 'Customer hung up' (menos de 2
// turnos reales de conversación es la misma señal que usa computeVoiceDisposition, sin
// necesitar activar detección de máquina de Twilio y meterle latencia a la llamada real).
// Cualquier OTRA disposition significa que sí hubo una persona real en la línea — ahí se
// detiene el ciclo automático de la semana, ya hubo contacto.
// 'Extension required' = solo se llegó a un menú automático o recepción, nunca a la persona.
const AUTO_CALL_NO_RESPONSE_DISPOSITIONS = new Set<DispositionStatus>(['No answer', 'Customer hung up', 'Voice mail', 'Extension required'])

async function advanceAutoCallCycle(
  clientId: mongoose.Types.ObjectId | undefined | null,
  disposition: DispositionStatus
): Promise<void> {
  if (!clientId) return
  const client = await Client.findById(clientId)
  if (!client) return

  if (!AUTO_CALL_NO_RESPONSE_DISPOSITIONS.has(disposition)) {
    // Contestó una persona real — se detiene el ciclo automático de esta semana.
    client.autoCallNextAttemptAt = null
    await client.save()
    return
  }

  // Ya se hizo el último paso configurado (AUTO_CYCLE_STEPS, ej. 1 en la semana de prueba):
  // no hay siguiente paso — el cliente queda como ciclo terminado sin respuesta hasta que
  // arranque el ciclo de la semana siguiente.
  if ((client.autoCallAttempt as number) >= AUTO_CYCLE_STEPS) {
    client.autoCallNextAttemptAt = null
    client.autoCycleExhausted = true
    await client.save()
    return
  }

  // Sin respuesta — programa el siguiente paso. Qué TIPO de paso es (llamada o mensaje)
  // lo decide el scheduler según el número de intento cuando le toque correr, aquí solo
  // se define CUÁNDO.
  client.autoCallNextAttemptAt =
    (client.autoCallAttempt as number) >= 2 ? new Date(Date.now() + AUTO_MESSAGE_GAP_MS) : nextCallRetryAt()
  await client.save()
}

const { VoiceResponse } = twilio.twiml
const VOICE = 'Polly.Mia-Neural' as const
const LANGUAGE = 'es-MX' as const

// Sanitiza texto antes de mandarlo a hablar (a Polly como fallback, o como instrucción
// a la Realtime API de OpenAI en voiceStream.controller.ts).
export function cleanText(text: string): string {
  return text
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/\*([^*]+)\*/g, '$1')
    .replace(/[^\p{L}\p{N}\p{P}\p{Z}\n]/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function getBaseUrl(req: Request): string {
  const host = req.headers['x-forwarded-host'] ?? req.get('host') ?? 'localhost:3003'
  const proto = req.headers['x-forwarded-proto'] ?? req.protocol ?? 'https'
  return `${proto}://${host}`
}

// Grabar tiene un costo recurrente de Twilio (grabación + almacenamiento, aparte del
// minuto de voz normal) — apagado por defecto para no pagarlo en todas las llamadas.
// Prender solo puntualmente (ej. para diagnosticar un caso de transcripción rara) con
// VOICE_CALL_RECORDING_ENABLED=true en .env, sin necesidad de tocar código.
function isRecordingEnabled(): boolean {
  return process.env.VOICE_CALL_RECORDING_ENABLED === 'true'
}

// 'dual' guarda al cliente y al agente en canales separados del mismo archivo, para
// poder aislar la voz real del cliente y compararla contra lo que transcribió
// gpt-4o-transcribe (ver getCallRecording más abajo).
function recordingParams(publicUrl: string): Record<string, unknown> {
  if (!isRecordingEnabled()) return {}
  return {
    record: true,
    recordingChannels: 'dual',
    recordingStatusCallback: `${publicUrl}/api/voice/recording-status`,
    recordingStatusCallbackEvent: ['completed'],
    recordingStatusCallbackMethod: 'POST',
  }
}

function speakSegments(say: ReturnType<InstanceType<typeof VoiceResponse>['say']>, message: string): void {
  const sentences = cleanText(message)
    .split(/(?<=[.!?…])\s+/)
    .map((s) => s.trim())
    .filter(Boolean)

  if (sentences.length === 0) return

  sentences.forEach((sentence, i) => {
    say.s(sentence)
    if (i === 0 && sentences.length > 1) {
      say.break({ time: '200ms' })
    }
  })
}

// Fallback: solo se usa si no se pudo ni siquiera arrancar el puente hacia OpenAI
// Realtime (ej. falta OPENAI_API_KEY, o la llamada falla antes de conectar el stream).
// Número fijo del agente humano al que se avisa cuando un caso queda marcado
// REQUIERE_HUMANO — configurable por .env sin necesitar redeploy.
const HUMAN_AGENT_PHONE = process.env.HUMAN_AGENT_PHONE || '3319242792'

export function sayAndHangup(message: string): string {
  const twiml = new VoiceResponse()
  speakSegments(twiml.say({ voice: VOICE, language: LANGUAGE }, ''), message)
  twiml.hangup()
  return twiml.toString()
}

function errorResponse(): string {
  return sayAndHangup('Lo sentimos, tenemos un problema técnico. Por favor intente más tarde.')
}

// Entrega el control de la llamada al WebSocket de audio en tiempo real
// (voiceStream.controller.ts), que puentea Twilio <-> OpenAI Realtime API.
// El callSid no se manda por query string (Twilio no lo conserva de forma confiable
// ahí) — voiceStream.controller.ts lo obtiene del propio evento "start" del stream.
function connectStream(baseUrl: string): string {
  const twiml = new VoiceResponse()
  const wsUrl = baseUrl.replace(/^http/, 'ws')
  twiml.connect().stream({ url: `${wsUrl}/api/voice/stream` })
  return twiml.toString()
}

const CALL_STATUSES = ['in_progress', 'completed', 'requires_human', 'failed'] as const

// Filtros propios de la llamada (no del cliente), para la vista Calls y su exportación:
//   disposition: resultado exacto (catálogo de config/disposition.ts)
//   promise:     'yes' = quedó una promesa de pago, 'no' = no quedó ninguna
//   type:        'auto' (ciclo automático) o 'manual' (botón Call del dashboard)
//   from / to:   rango de fechas (AAAA-MM-DD) en hora de CDMX, ambos extremos incluidos
function buildCallExtraFilter(query: Record<string, any>): Record<string, any> {
  const filter: Record<string, any> = {}
  const dispositions = splitFilterValues(query.disposition)
  if (dispositions.length > 0) filter.disposition = { $in: dispositions }
  if (query.promise === 'yes') filter.promiseDate = { $ne: null }
  if (query.promise === 'no') filter.promiseDate = null
  if (query.type === 'auto' || query.type === 'manual' || query.type === 'followup') filter.triggeredBy = query.type
  const from = String(query.from ?? '')
  const to = String(query.to ?? '')
  const isDay = (s: string) => /^\d{4}-\d{2}-\d{2}$/.test(s)
  if (isDay(from) || isDay(to)) {
    filter.createdAt = {
      ...(isDay(from) ? { $gte: new Date(`${from}T00:00:00-06:00`) } : {}),
      ...(isDay(to) ? { $lte: new Date(`${to}T23:59:59.999-06:00`) } : {}),
    }
  }
  return filter
}

// Filtro de Mongo para la vista Calls: los 5 filtros de Reporte (país/collector/team...) y
// el buscador por nombre o teléfono — los mismos que aplica la tabla en pantalla. El
// estado se maneja aparte (lo piden la tabla y los contadores por separado).
async function buildCallsViewFilter(query: Record<string, any>): Promise<Record<string, any>> {
  const conditions: Record<string, any>[] = []

  const clientFilter = buildClientReportFilter(query)
  // Solo restringe por cliente si de verdad se mandó algún filtro — evita un $in: []
  // (que traería 0 resultados) cuando no hay ningún filtro de Country/Team/etc activo.
  if (Object.keys(clientFilter).length > 0) {
    const matchingClients = await Client.find(clientFilter).select('_id').lean()
    conditions.push({ clientId: { $in: matchingClients.map((c) => c._id) } })
  }

  const search = String(query.search ?? '').trim()
  if (search) {
    const regex = new RegExp(search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i')
    const byName = await Client.find({ name: regex }).select('_id').lean()
    conditions.push({ $or: [{ clientId: { $in: byName.map((c) => c._id) } }, { phone: regex }] })
  }

  const extra = buildCallExtraFilter(query)
  if (Object.keys(extra).length > 0) conditions.push(extra)

  return conditions.length > 0 ? { $and: conditions } : {}
}

// Contadores de la vista Calls (tarjeta "Agregar contador de llamadas en vista Calls"):
// cuántas llamadas hay por estado, respetando los filtros activos y el buscador pero SIN
// el estado seleccionado — así cada botón (All / In progress / Completed / Requires agent /
// Failed) muestra cuántas llamadas traería al elegirlo. Se calcula en el servidor sobre
// todas las llamadas; la tabla solo carga las últimas 100.
export async function getCallCounts(req: Request, res: Response): Promise<void> {
  try {
    const filter = await buildCallsViewFilter(req.query)
    const grouped = await Call.aggregate([{ $match: filter }, { $group: { _id: '$status', count: { $sum: 1 } } }])
    const counts: Record<string, number> = { all: 0, in_progress: 0, completed: 0, requires_human: 0, failed: 0 }
    for (const g of grouped) {
      counts.all += g.count
      if ((CALL_STATUSES as readonly string[]).includes(g._id)) counts[g._id] = g.count
    }
    res.json(counts)
  } catch (err) {
    console.error('[Voice] getCallCounts error:', err)
    res.status(500).json({ error: 'Error al contar llamadas' })
  }
}

export async function getCalls(req: Request, res: Response): Promise<void> {
  try {
    const clientFilter = buildClientReportFilter(req.query)
    const callFilter: Record<string, any> = {}
    // Solo restringe por cliente si de verdad se mandó algún filtro — evita un $in: []
    // (que traería 0 resultados) cuando no hay ningún filtro de Country/Team/etc activo.
    if (Object.keys(clientFilter).length > 0) {
      const matchingClients = await Client.find(clientFilter).select('_id').lean()
      callFilter.clientId = { $in: matchingClients.map((c) => c._id) }
    }
    // Estado pedido por la tabla (All = sin filtro): se filtra aquí y no en pantalla para
    // que "Failed (25)" muestre esas 25 y no solo las que caen en las últimas 100 llamadas.
    const status = String(req.query.status ?? '')
    if ((CALL_STATUSES as readonly string[]).includes(status)) callFilter.status = status
    Object.assign(callFilter, buildCallExtraFilter(req.query))

    // Páginas de 100 (la tabla trae una a la vez): con filtros activos pueden coincidir más
    // llamadas de las que caben en una sola carga
    const page = Math.max(1, Number(req.query.page) || 1)
    const calls = await Call.find(callFilter)
      .populate('clientId', `debt status ${CLIENT_REPORT_FIELDS}`)
      .sort({ createdAt: -1 })
      .skip((page - 1) * 100)
      .limit(100)
      .lean()
    res.json(calls)
  } catch (err) {
    console.error('[Voice] getCalls error:', err)
    res.status(500).json({ error: 'Error al obtener llamadas' })
  }
}

// Descarga en Excel de las llamadas, filtradas por los mismos 5 campos de Client que
// pide la tarjeta "Reporte Filters" (Country/Collector ID/Team/Team Leader/Collector) —
// compartidos con GET /calls y con los filtros del Dashboard (ver ReportFilters.tsx en
// el frontend). A diferencia de GET /calls (limit 100, para la tabla en vivo), aquí no
// hay límite — es un reporte, tiene que traer todo lo que matchee el filtro.
export async function exportCalls(req: Request, res: Response): Promise<void> {
  try {
    const clientFilter = buildClientReportFilter(req.query)
    const callFilter: Record<string, any> = {}
    if (Object.keys(clientFilter).length > 0) {
      const matchingClients = await Client.find(clientFilter).select('_id').lean()
      callFilter.clientId = { $in: matchingClients.map((c) => c._id) }
    }
    const status = String(req.query.status ?? '')
    if (status && status !== 'all') callFilter.status = status
    Object.assign(callFilter, buildCallExtraFilter(req.query))

    // Cliente completo (no solo los campos de filtro): cada fila del reporte lleva toda la
    // información del cliente, igual que la hoja "Clientes" de GET /clients/export.
    let calls = await Call.find(callFilter)
      .populate('clientId')
      .sort({ createdAt: -1 })
      .lean()

    // 'search' (nombre/teléfono) no se traduce a Mongo porque el nombre vive en el
    // cliente relacionado, no en Call — más simple filtrarlo aquí ya con todo populado,
    // igual que el buscador de la tabla en el frontend.
    const search = String(req.query.search ?? '').trim().toLowerCase()
    if (search) {
      calls = calls.filter((call: any) => {
        const name = String(call.clientId?.name ?? '').toLowerCase()
        const phone = String(call.phone ?? '').toLowerCase()
        return name.includes(search) || phone.includes(search)
      })
    }

    const workbook = new ExcelJS.Workbook()
    const sheet = workbook.addWorksheet('Calls')
    // Primero TODAS las columnas del cliente (las mismas de la hoja "Customers" de Export
    // Clients) y después las de la llamada — ambas definidas en utils/clientExport.ts.
    sheet.columns = [...CLIENT_EXPORT_COLUMNS, ...CALL_EXPORT_COLUMNS]
    sheet.addRows(
      calls.map((call: any) => {
        const client = call.clientId
        return {
          // Llamada de un número sin cliente registrado: columnas del cliente vacías,
          // salvo el nombre, que queda como "—".
          ...(client ? toClientExportRow(client) : { name: '—' }),
          ...toCallExportRow(call, client),
        }
      })
    )
    sheet.getRow(1).font = { bold: true }

    const buffer = await workbook.xlsx.writeBuffer()
    // Fecha en hora de CDMX (UTC-6): en UTC, una exportación en la noche salía con la fecha de mañana
    const filename = `cobranzaia-calls-${new Date(Date.now() - 6 * 3600_000).toISOString().slice(0, 10)}.xlsx`
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`)
    res.send(Buffer.from(buffer))
  } catch (err) {
    console.error('[Voice] exportCalls error:', err)
    res.status(500).json({ error: 'Error exportando llamadas a Excel' })
  }
}

// Compartido entre el botón "Call" del dashboard (handleOutbound), el scheduler de
// llamadas automáticas (autoCallScheduler.service.ts) y el botón "Test ElevenLabs"
// (handleOutboundCartesia). `engine` solo cambia a QUÉ webhook de Twilio se conecta el
// audio: todo lo demás (extensión de conmutador, grabación, límite de tiempo, creación
// del Call, disposición y avance del ciclo automático en handleStatus) es idéntico para
// los dos motores — así ElevenLabs se comporta igual que OpenAI en el ciclo automático.
export async function placeOutboundCall(
  clientId: string,
  publicUrl: string,
  triggeredBy: 'manual' | 'auto' | 'followup' = 'manual',
  engine: VoiceEngine = 'openai',
  // Solo para 'followup': la llamada que dejó al cliente en Follow up
  followUpOfCallId: mongoose.Types.ObjectId | null = null
): Promise<{ callSid: string; status: string }> {
  const client = await Client.findById(clientId).lean()
  if (!client) throw new Error('Cliente no encontrado')

  const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!)
  const rawPhone = client.phone as string
  const basePhone = rawPhone.startsWith('+') ? rawPhone : `+52${rawPhone.replace(/\D/g, '')}`

  // Si ya sabemos (de una llamada anterior, ver marcar_extension en
  // voiceStream.controller.ts) que este cliente tiene conmutador, marcamos directo con
  // la extensión incluida. La extensión va en `sendDigits` (teclas que Twilio presiona al
  // contestar), NO pegada al número en `to`: la API de Twilio no entiende "número,,,,ext#" ahí
  // y marcaba el número con la extensión concatenada ("…7332" + "2" = número inexistente,
  // error 32016 "Carrier PDD timeout") — por eso TODA llamada a un cliente con extensión
  // fallaba. Cada "w" es 0.5 s de pausa (16 = 8 s) para dejar terminar el saludo del
  // conmutador antes de presionar; el "#" cierra la marcación donde se requiere.
  const extension = PREDIAL_EXTENSION ? String(client.knownExtension ?? '').replace(/[^0-9*#]/g, '') : ''
  const toPhone = basePhone

  const call = await twilioClient.calls.create({
    to: toPhone,
    ...(extension ? { sendDigits: `${'w'.repeat(16)}${extension}#` } : {}),
    from: process.env.TWILIO_PHONE_NUMBER!,
    url: `${publicUrl}/api/voice/${engine === 'elevenlabs' ? 'incoming-cartesia' : 'incoming'}?clientId=${clientId}`,
    statusCallback: `${publicUrl}/api/voice/status`,
    statusCallbackMethod: 'POST',
    // Respaldo duro independiente de nuestra propia lógica de colgado: si el modelo
    // dice una frase de cierre nueva que looksLikeHangupIntent() todavía no cubre (ya
    // pasó en producción — se quedó una llamada conectada indefinidamente porque dijo
    // "le devolvemos la llamada" sin llamar a finalizar_llamada), Twilio corta solo a
    // el límite de VOICE_MAX_CALL_SECONDS (config/autoCall.ts, 6 min por defecto).
    timeLimit: VOICE_MAX_CALL_SECONDS,
    ...recordingParams(publicUrl),
  })

  // Se crea el Call AQUÍ, no cuando Twilio conteste — Twilio solo pide /incoming si
  // alguien LEVANTA el teléfono; si nadie contesta (no-answer/busy/failed), Twilio manda
  // directo el statusCallback final SIN pasar nunca por /incoming, y handleStatus se
  // quedaba buscando un Call que nunca se había creado (confirmado en pruebas del
  // ciclo automático: llamadas sin respuesta se quedaban con el ciclo congelado para
  // siempre porque advanceAutoCallCycle nunca se llegaba a ejecutar).
  await Call.create({
    phone: basePhone,
    clientId: client._id,
    callSid: call.sid,
    transcript: [],
    status: 'in_progress',
    requiresHuman: false,
    triggeredBy,
    voiceEngine: engine,
    ...(followUpOfCallId ? { followUpOfCallId } : {}),
    ...(triggeredBy === 'followup' ? { followUpAttempt: 2 } : {}),
  })

  return { callSid: call.sid, status: call.status }
}

export async function handleOutbound(req: Request, res: Response): Promise<void> {
  const { clientId } = req.body as { clientId: string }

  try {
    const publicUrl = (process.env.PUBLIC_URL ?? getBaseUrl(req)).replace(/\/$/, '')
    const result = await placeOutboundCall(clientId, publicUrl, 'manual')
    res.json(result)
  } catch (err: any) {
    console.error('[Voice] handleOutbound error:', err)
    if (err.message === 'Cliente no encontrado') {
      res.status(404).json({ error: 'Cliente no encontrado' })
      return
    }
    res.status(500).json({ error: 'Error al iniciar llamada' })
  }
}

// Llamada informativa (no bridging en vivo) al agente humano fijo — se dispara solo con
// el botón del dashboard, nunca automático. Lee los datos del caso con TTS y cuelga; el
// agente humano marca al cliente por su cuenta después de escuchar el aviso.
export async function handleNotifyHuman(req: Request, res: Response): Promise<void> {
  const { clientId } = req.body as { clientId: string }

  try {
    const client = await Client.findById(clientId)
    if (!client) {
      res.status(404).json({ error: 'Cliente no encontrado' })
      return
    }

    const reason = client.requiresHumanReason as string | null
    const reasonText = reason ? ` Motivo: ${reason}.` : ''
    const message = `Aviso del sistema de cobranza. El cliente ${client.name}, teléfono ${client.phone}, requiere atención de un agente humano.${reasonText}`

    const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!)
    const toPhone = HUMAN_AGENT_PHONE.startsWith('+') ? HUMAN_AGENT_PHONE : `+52${HUMAN_AGENT_PHONE.replace(/\D/g, '')}`
    const publicUrl = (process.env.PUBLIC_URL ?? getBaseUrl(req)).replace(/\/$/, '')

    const call = await twilioClient.calls.create({
      to: toPhone,
      from: process.env.TWILIO_PHONE_NUMBER!,
      twiml: sayAndHangup(message),
      // Detecta si contestó una persona o un buzón de voz — no cambia lo que se dice,
      // solo nos deja ver en logs si el aviso realmente llegó a alguien en vivo.
      machineDetection: 'Enable',
      statusCallback: `${publicUrl}/api/voice/notify-human-status`,
      statusCallbackEvent: ['completed'],
      statusCallbackMethod: 'POST',
    })

    client.requiresHuman = false
    await client.save()

    res.json({ callSid: call.sid, status: call.status })
  } catch (err) {
    console.error('[Voice] handleNotifyHuman error:', err)
    res.status(500).json({ error: 'Error al notificar al agente' })
  }
}

// Solo se conservan las grabaciones de llamadas de más de 30 segundos que terminaron en
// negativa de pago, seguimiento, promesa de pago agendada o pago en proceso (ver tarjeta "[STORY] Transcript
// habilitar dicha funcionalidad"). Twilio graba la llamada completa porque al iniciarla no
// se sabe cómo va a terminar; al terminar se decide y, si no califica, se borra de Twilio.
// Los valores salen de AutomationSettings.recordingRetention (botón "Recording settings" de
// Calls); sin configurar se usan los de DEFAULT_RECORDING_RETENTION.
export async function loadRecordingRetention(): Promise<RecordingRetentionConfig> {
  const settings = await AutomationSettings.findById('global').select('recordingRetention').lean()
  return settings?.recordingRetention ?? DEFAULT_RECORDING_RETENTION
}

async function deleteRecording(callId: mongoose.Types.ObjectId, recordingSid: string): Promise<void> {
  try {
    const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!)
    await twilioClient.recordings(recordingSid).remove()
  } catch (err: any) {
    // 404 = ya no existe en Twilio, igual se limpia la referencia
    if (err?.status !== 404) {
      console.error(`[Voice] Error borrando grabación ${recordingSid}:`, err)
      return
    }
  }
  await Call.findByIdAndUpdate(callId, { recordingSid: null })
}

// La decisión y el webhook de la grabación (handleRecordingStatus) pueden llegar en
// cualquier orden: cada uno hace su update atómico y revisa lo que dejó el otro, así la
// grabación se borra venga primero cual venga.
async function applyRecordingRetention(callId: mongoose.Types.ObjectId, keep: boolean): Promise<void> {
  const call = await Call.findByIdAndUpdate(callId, { recordingRetained: keep }, { new: true })
  if (!keep && call?.recordingSid) await deleteRecording(callId, call.recordingSid)
}

// Webhook público de Twilio: la grabación (si VOICE_CALL_RECORDING_ENABLED=true) ya
// terminó y quedó lista para descargar — se guarda solo el SID, el audio se sirve bajo
// demanda vía getCallRecording (nunca se guarda la URL/credenciales de Twilio en el
// frontend).
export async function handleRecordingStatus(req: Request, res: Response): Promise<void> {
  const { CallSid, RecordingSid, RecordingStatus } = req.body as Record<string, string>
  try {
    if (RecordingStatus === 'completed' && CallSid && RecordingSid) {
      const call = await Call.findOneAndUpdate({ callSid: CallSid }, { recordingSid: RecordingSid }, { new: true })
      // Si la llamada ya se evaluó y no califica, la grabación llegó tarde — se borra ya.
      if (call?.recordingRetained === false) await deleteRecording(call._id as mongoose.Types.ObjectId, RecordingSid)
    }
    res.sendStatus(200)
  } catch (err) {
    console.error('[Voice] handleRecordingStatus error:', err)
    res.sendStatus(500)
  }
}

// Sirve el audio de la grabación de una llamada al frontend (requireAuth) — hace de
// proxy autenticado hacia la API de Twilio, que exige Basic Auth con el Account SID y
// Auth Token; esas credenciales nunca deben llegar al navegador.
export async function getCallRecording(req: Request, res: Response): Promise<void> {
  try {
    const call = await Call.findById(req.params.id).lean()
    if (!call?.recordingSid) {
      res.status(404).json({ error: 'Esta llamada no tiene grabación' })
      return
    }

    const accountSid = process.env.TWILIO_ACCOUNT_SID!
    const authToken = process.env.TWILIO_AUTH_TOKEN!
    const twilioUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${call.recordingSid}.mp3`

    const upstream = await axios.get(twilioUrl, {
      auth: { username: accountSid, password: authToken },
      responseType: 'stream',
    })

    res.setHeader('Content-Type', 'audio/mpeg')
    upstream.data.pipe(res)
  } catch (err) {
    console.error('[Voice] getCallRecording error:', err)
    res.status(500).json({ error: 'Error al obtener la grabación' })
  }
}

// Webhook público de Twilio (statusCallback de handleNotifyHuman) — deja rastro en logs.
export async function handleNotifyHumanStatus(req: Request, res: Response): Promise<void> {
  const { CallSid, CallStatus, CallDuration, AnsweredBy } = req.body as Record<string, string>
  console.log(
    `[Voice] Aviso a agente humano CallSid=${CallSid} status=${CallStatus} duración=${CallDuration}s contestó=${AnsweredBy ?? 'desconocido'}`
  )
  res.sendStatus(200)
}

// El dashboard hace polling de esto tras lanzar el aviso, para mostrar en vivo si contestó
// el agente o cayó a buzón — se consulta directo a Twilio, no depende de que el webhook de
// arriba ya haya llegado.
export async function getNotifyHumanStatus(req: Request, res: Response): Promise<void> {
  const callSid = String(req.params.callSid)

  try {
    const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!)
    const call = await twilioClient.calls(callSid).fetch()
    res.json({ status: call.status, answeredBy: call.answeredBy, duration: call.duration })
  } catch (err) {
    console.error('[Voice] getNotifyHumanStatus error:', err)
    res.status(500).json({ error: 'Error al consultar el estado de la llamada' })
  }
}

export async function handleIncoming(req: Request, res: Response): Promise<void> {
  const receivedAt = Date.now()
  const { CallSid, From, To } = req.body as { CallSid: string; From: string; To: string }
  const clientIdParam = req.query.clientId as string | undefined

  try {
    let clientId: mongoose.Types.ObjectId | undefined
    let callerPhone: string

    if (clientIdParam) {
      // Llamada OUTBOUND (manual o automática) — el Call ya se creó en
      // placeOutboundCall al disparar la llamada, ANTES de que Twilio la conteste (ver
      // comentario ahí: si nadie contesta, este webhook /incoming nunca llega, así que
      // no podíamos esperar hasta aquí para crearlo). No se vuelve a crear — el callSid
      // es único, intentarlo de nuevo tronaría con un error de duplicado.
      callerPhone = To
      const client = await Client.findById(clientIdParam).lean()
      if (client) clientId = client._id as mongoose.Types.ObjectId
    } else {
      // Llamada INBOUND real (alguien marcó al número de Twilio) — esta sí es la
      // primera vez que sabemos de ella, se registra aquí.
      callerPhone = From
      const found = await findClientByPhone(From)
      clientId = found?._id

      await Call.create({
        phone: callerPhone,
        clientId,
        callSid: CallSid,
        transcript: [],
        status: 'in_progress',
        requiresHuman: false,
        triggeredBy: 'manual',
        voiceEngine: 'openai',
      })
    }

    // Las llamadas OUTBOUND ya piden grabación al crearse (handleOutbound, record:true) —
    // aquí solo hace falta pedirla por REST para llamadas INBOUND reales (clientIdParam
    // ausente), que nunca pasaron por calls.create() de nuestro lado.
    if (!clientIdParam && isRecordingEnabled()) {
      const twilioClient = twilio(process.env.TWILIO_ACCOUNT_SID!, process.env.TWILIO_AUTH_TOKEN!)
      const publicUrl = (process.env.PUBLIC_URL ?? getBaseUrl(req)).replace(/\/$/, '')
      twilioClient
        .calls(CallSid)
        .recordings.create({
          recordingChannels: 'dual',
          recordingStatusCallback: `${publicUrl}/api/voice/recording-status`,
          recordingStatusCallbackEvent: ['completed'],
          recordingStatusCallbackMethod: 'POST',
        })
        .catch((err) => console.error('[Voice] Error iniciando grabación inbound:', err))
    }

    console.log(`[Voice][latency] callSid=${CallSid} turn=start totalMs=${Date.now() - receivedAt}`)
    res.type('text/xml').send(connectStream(getBaseUrl(req)))
  } catch (err) {
    console.error('[Voice] handleIncoming error:', err)
    res.type('text/xml').send(errorResponse())
  }
}

// Lógica pura (sin req/res) para que la pueda usar tanto el webhook real de Twilio
// (handleStatus) como el job de reconciliación (callReconciliation.service.ts) que
// arregla llamadas que se quedaron 'in_progress' para siempre porque este webhook nunca
// llegó (ej. el backend se reinició justo cuando Twilio intentó avisar).
export async function processCallStatusUpdate(
  callSid: string,
  callStatus: string,
  durationSeconds: number | null
): Promise<void> {
  if (['busy', 'failed', 'no-answer', 'canceled'].includes(callStatus)) {
    const call = await Call.findOneAndUpdate(
      { callSid, status: 'in_progress' },
      { status: 'failed', ...(durationSeconds !== null ? { durationSeconds } : {}) }
    )
    // El cliente nunca contestó — no hay conversación que analizar, el status se
    // sabe directo del propio evento de Twilio, sin necesidad de IA.
    if (call) {
      await applyDisposition(call._id as mongoose.Types.ObjectId, call.clientId, 'No answer')
      if (call.triggeredBy === 'auto') await advanceAutoCallCycle(call.clientId, 'No answer')
      await applyFollowUpRules(call, 'No answer')
      await applyRecordingRetention(call._id as mongoose.Types.ObjectId, false)
    }
  } else if (callStatus === 'completed') {
    // Marca como completadas las llamadas que se cortaron a media conversación
    await Call.findOneAndUpdate(
      { callSid, status: 'in_progress' },
      { status: 'completed', ...(durationSeconds !== null ? { durationSeconds } : {}) }
    )
    if (durationSeconds !== null) {
      await Call.findOneAndUpdate({ callSid, status: { $ne: 'in_progress' } }, { durationSeconds })
    }

    // Resumen legible para el CRM. Ya no crea promesas de pago aquí: eso lo hace
    // voiceStream.controller.ts en vivo, en cuanto el agente marca PROMESA_PAGO.
    const call = await Call.findOne({ callSid, summary: null })
    if (!call) return

    const relevantTurns = call.transcript.filter((t) => !t.content.startsWith('['))
    // detectedVoicemail manda ANTES que el conteo de turnos — el saludo grabado del
    // buzón se transcribe como "user" y por conteo de turnos parecía una conversación
    // real (>= 2 renglones), clasificando como 'Contact made - No resolution' en vez de
    // 'Voice mail'. Eso detenía el ciclo automático como si hubiera contestado una
    // persona, en vez de programar el reintento.
    const disposition = call.detectedVoicemail
      ? 'Voice mail'
      : computeVoiceDisposition(call.calledFunctions ?? [], relevantTurns.length)
    await applyDisposition(call._id as mongoose.Types.ObjectId, call.clientId, disposition)
    if (call.triggeredBy === 'auto') await advanceAutoCallCycle(call.clientId, disposition)

    if (relevantTurns.length < 2) {
      await applyFollowUpRules(call, disposition)
      await applyRecordingRetention(call._id as mongoose.Types.ObjectId, false)
      return
    }

    const populated = call.clientId ? await Client.findById(call.clientId).lean() : null
    const clientInfo: ClientInfo | null = populated
      ? {
          _id: populated._id as mongoose.Types.ObjectId,
          name: populated.name as string,
          debt: (populated.debt as number) ?? 0,
          status: populated.status as string,
          phone: populated.phone as string,
        }
      : null

    // Si el análisis falla (sin saldo en Anthropic, red, límite de tasa) la llamada no debe
    // quedarse a medias: la disposición y el ciclo ya se guardaron arriba, y sin esto el error
    // cortaba aquí el resumen, la conclusión y la política de grabación, y devolvía 500.
    const analysis = await analyzeCallTranscript(call.transcript, clientInfo).catch((err) => {
      console.error(`[Voice] No se pudo analizar la llamada ${callSid} (se guarda sin resumen):`, err?.message ?? err)
      return { hasAgreement: false, promises: [], summary: 'Summary unavailable (AI analysis failed)', usage: { inputTokens: 0, outputTokens: 0 }, paymentRefusal: false, refusalReason: '' }
    })
    call.summary = analysis.summary
    // Suma (no sobrescribe): en llamadas por ElevenLabs Claude ya consumió tokens durante
    // la conversación (ver voiceStreamCartesia.controller.ts). En llamadas de OpenAI esto
    // arranca en 0, así que el resultado es el mismo de siempre.
    call.claudeUsage = {
      inputTokens: (call.claudeUsage?.inputTokens ?? 0) + analysis.usage.inputTokens,
      outputTokens: (call.claudeUsage?.outputTokens ?? 0) + analysis.usage.outputTokens,
    }
    await call.save()
    console.log(`[Voice] Resumen post-llamada CallSid ${callSid}: ${analysis.summary}`)

    // Red de seguridad de la Blacklist: si el agente en vivo no marcó la negativa pero la
    // transcripción muestra que el cliente se negó o no dio ninguna fecha de pago, se marca
    // aquí. No aplica si la llamada ya terminó en un resultado de pago concreto (promesa,
    // ya pagó, domiciliado) o si el agente ya la marcó. 'marcar_pago_en_proceso' NO
    // bloquea: el agente a veces lo marca y el cliente luego lo desmiente.
    const calledFunctions = call.calledFunctions ?? []
    // programar_llamada / actualizar_contacto: el cliente pidió que le llamen después o
    // la cuenta la ve otra persona — no es una negativa aunque no haya dado fecha.
    const hasPaymentOutcome = ['registrar_promesa_pago', 'marcar_saldo_pagado', 'marcar_pago_domiciliado', 'marcar_negativa_pago', 'programar_llamada', 'actualizar_contacto', 'marcar_numero_equivocado', 'solo_contacto_correo']
      .some((fn) => calledFunctions.includes(fn))
    let finalDisposition: DispositionStatus = disposition
    if (analysis.paymentRefusal && !hasPaymentOutcome && call.clientId) {
      const motivo = analysis.refusalReason || 'Sin compromiso de pago'
      console.log(`[Voice] Negativa de pago detectada post-llamada CallSid ${callSid}: ${motivo}`)
      await runAction('crm', 'mark_payment_refusal', { motivo }, call)
      await Call.findByIdAndUpdate(call._id, { $push: { calledFunctions: 'marcar_negativa_pago' } })
      await applyDisposition(call._id as mongoose.Types.ObjectId, call.clientId, 'Payment refused')
      finalDisposition = 'Payment refused'
    }

    // Red de seguridad de la PROMESA: el cliente dio y confirmó una fecha de pago, pero la llamada se cortó
    // antes de la segunda confirmación (el agente repite dos veces antes de registrar) o el agente nunca
    // llamó a la función. Visto el 16-oct: Minth ("el 31 de octubre" → "Correcto") y otros quedaron como
    // "Contact made - No resolution" sin promesa. Si el análisis encuentra una fecha futura confirmada y no
    // hay ningún resultado de pago ya registrado, se registra aquí, marcada como rescatada post-llamada.
    const validPromises = (analysis.promises ?? []).filter((p: { promiseDate?: string; amount?: number }) => {
      const t = p?.promiseDate ? new Date(`${p.promiseDate}T12:00:00-06:00`).getTime() : NaN
      return Number.isFinite(t) && t >= Date.now() - 24 * 3600_000 && t <= Date.now() + 120 * 24 * 3600_000
    })
    if (
      analysis.hasAgreement &&
      validPromises.length > 0 &&
      !hasPaymentOutcome &&
      !calledFunctions.includes('registrar_promesa_pago') &&
      !calledFunctions.includes('marcar_pago_en_proceso') &&
      finalDisposition !== 'Payment refused' &&
      call.clientId
    ) {
      const first = validPromises[0] as { promiseDate: string; amount?: number }
      const clientNow = await Client.findById(call.clientId).select('debt').lean()
      const ctx = { amount: first.amount && first.amount > 0 ? first.amount : (clientNow?.debt as number) ?? 0, payment_date: first.promiseDate }
      console.log(`[Voice] Promesa rescatada post-llamada CallSid ${callSid}: ${ctx.amount} para ${ctx.payment_date}`)
      await runAction('crm', 'create_payment_commitment', ctx, call)
      await runAction('crm', 'schedule_reminder', ctx, call)
      await Call.findByIdAndUpdate(call._id, {
        promiseDate: new Date(`${first.promiseDate}T12:00:00-06:00`),
        amount: ctx.amount,
        $push: { calledFunctions: 'registrar_promesa_pago' },
      })
      await applyDisposition(call._id as mongoose.Types.ObjectId, call.clientId, 'Payment scheduled')
      finalDisposition = 'Payment scheduled'
    }

    // Conclusión para la columna Conclusion Call: en una negativa, el motivo que quedó en
    // la Blacklist (lo haya marcado el agente en vivo o la red de seguridad de arriba) es
    // más útil que el resumen, que en esos casos suele ser solo "Sin acuerdo".
    if (call.clientId) {
      const updatedClient = await Client.findById(call.clientId).select('blacklistReason').lean()
      const conclusion =
        finalDisposition === 'Payment refused' && updatedClient?.blacklistReason
          ? (updatedClient.blacklistReason as string)
          : analysis.summary || null
      await Client.findByIdAndUpdate(call.clientId, { lastCallConclusion: conclusion })
    }

    // La grabación solo se conserva si la llamada duró más de 30 s Y terminó en negativa de
    // pago, seguimiento, promesa agendada o pago en proceso (marcada en vivo por el agente o por la red de
    // seguridad de arriba).
    // Segundo intento de Follow up / escalamiento a Collector Assistance (ver followUpEscalation.service.ts)
    finalDisposition = await applyFollowUpRules(call, finalDisposition)

    const retention = await loadRecordingRetention()
    const keepRecording =
      retention.dispositions.includes(finalDisposition) && (call.durationSeconds ?? 0) > retention.minDurationSeconds
    await applyRecordingRetention(call._id as mongoose.Types.ObjectId, keepRecording)
  }
}

export async function handleStatus(req: Request, res: Response): Promise<void> {
  const { CallSid, CallStatus, CallDuration } = req.body as { CallSid: string; CallStatus: string; CallDuration?: string }
  // CallDuration solo viene poblado en el statusCallback final (Twilio lo calcula al
  // colgar) — se guarda en cualquier status terminal, no solo 'completed'.
  const durationSeconds = CallDuration !== undefined ? Number(CallDuration) : null

  try {
    await processCallStatusUpdate(CallSid, CallStatus, durationSeconds)
    res.sendStatus(200)
  } catch (err) {
    console.error('[Voice] handleStatus error:', err)
    res.sendStatus(500)
  }
}
