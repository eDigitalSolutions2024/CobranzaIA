// Dispara el ciclo automático de cobranza completo pedido por el usuario:
// 1er intento llamada -> sin respuesta -> 2do intento llamada -> sin respuesta ->
// 3er intento mensaje WhatsApp -> (sin necesidad de respuesta para avanzar) ->
// 4to intento WhatsApp final. Los 4 pasos son automáticos — no hay paso manual en
// este flujo (el usuario corrigió esto explícitamente: al principio el paso 3/4 iba a
// quedar manual, pero pidió automatizarlo también usando las plantillas de WhatsApp que
// ya existen, aunque cambien más adelante).
//
// Corre en lotes (AUTO_CALL_BATCH_SIZE, default 12) cada hora en punto, solo en
// horario laboral (lun-vie 9am-7pm hora CDMX) — con potencialmente cientos de clientes,
// disparar todo de golpe saturaría la cuenta de Twilio/OpenAI (llamadas) y el rate limit
// de Meta (mensajes). Procesando en lotes varias veces al día, la cola se va vaciando
// sola sin necesitar infraestructura de colas aparte.
import cron from 'node-cron'
import mongoose from 'mongoose'
import Client from '../models/Client'
import Call from '../models/Call'
import AutomationSettings from '../models/AutomationSettings'
import { placeOutboundCall } from '../controllers/voice.controller'
import { prepareWhatsappMessage } from './whatsappService'
import { AUTO_CYCLE_STEPS } from '../config/autoCall'
import { activeServiceOutage } from './serviceHealth'
import { planCallback, releaseCollectorCases } from './followUpEscalation.service'
import { syncPaymentExclusions } from './paymentExclusion.service'
import { syncPaymentRecords } from './paymentRecord.service'

const BATCH_SIZE = Number(process.env.AUTO_CALL_BATCH_SIZE) || 12
// Pausa entre un disparo y el siguiente dentro del mismo lote (default 120 s: 12 llamadas
// en ~22 min). AUTO_CALL_SPACING_SECONDS=0 las lanza todas juntas como antes. Sin pausa en
// modo prueba, que ya corre acelerado.
const SPACING_MS =
  process.env.AUTO_CALL_TEST_MODE === 'true' ? 0 : Math.max(0, Number(process.env.AUTO_CALL_SPACING_SECONDS ?? 120) || 0) * 1000

// Rellamadas y segundos intentos que salen como máximo en cada revisión (corre cada minuto)
const CALLBACKS_PER_RUN = 2

// Modo de prueba: con AUTO_CALL_TEST_MODE=true, TODOS los tiempos del ciclo (gaps entre
// pasos, duración del ciclo semanal, y qué tan seguido corre el cron) se acortan a
// minutos — para poder ver el flujo completo de 4 pasos en una sola sesión de prueba en
// vez de esperar una semana real. Se declara aquí y también en voice.controller.ts
// (nextCallRetryAt/AUTO_MESSAGE_GAP_MS) — mismo env var, mismo efecto en los dos
// archivos que manejan el timing del ciclo.
const TEST_MODE = process.env.AUTO_CALL_TEST_MODE === 'true'

// Modo "test con timing real": restringe los candidatos al test group (igual que
// TEST_MODE) pero SIN acelerar nada — mismo cron por hora, mismo horario laboral, mismo
// ciclo de 7 días y mismos gaps que producción (nextCallRetryAt/AUTO_MESSAGE_GAP_MS
// en voice.controller.ts, que solo se aceleran con AUTO_CALL_TEST_MODE, no con esta
// variable). Pensado para validar el comportamiento real del ciclo completo sobre el test
// group antes de soltarlo a todos los clientes, sin esperar ni arriesgar la base real.
// TEST_MODE sigue implicando esta restricción también (no se quita nada de lo que ya
// funcionaba), solo se agrega una forma de tener SOLO la restricción sin la aceleración.
const TEST_GROUP_ONLY = process.env.AUTO_CALL_TEST_GROUP_ONLY === 'true' || TEST_MODE

// 30 min (no 5) en modo prueba: con gaps de 30s entre pasos, un ciclo completo de 4
// pasos "debería" tardar ~1.5 min, pero cada llamada real suma timbrado + conversación +
// latencia del webhook de Twilio — con 5 min el reloj del ciclo se cumplía A MEDIAS
// (ej. justo después del intento 2, antes del paso 3 de WhatsApp), y como
// autoCallCycleStartAt seguía viéndose "viejo" (isNewCycle) el intento se reiniciaba a
// 1/4 en vez de avanzar a 3/4 — nunca llegaba a mandar mensajes (ver bug de 2026-09-19).
const CYCLE_MS = TEST_MODE ? 30 * 60 * 1000 : 7 * 24 * 60 * 60 * 1000
// Gap entre el 3er y 4to paso (mensajes) — más corto que entre las dos llamadas (2 días,
// ver nextCallRetryAt en voice.controller.ts) porque mandar un WhatsApp no
// necesita el mismo margen que esperar a que alguien note una llamada perdida.
const MESSAGE_STEP_GAP_MS = TEST_MODE ? 30 * 1000 : 1 * 24 * 60 * 60 * 1000

// Lunes 00:00 de la semana actual en hora de CDMX, como instante UTC. Se obtiene la hora de
// pared de CDMX, se retrocede hasta el lunes y se vuelve a aplicar el desfase con UTC.
function startOfWeekMexico(now: Date): Date {
  const wall = new Date(now.toLocaleString('en-US', { timeZone: 'America/Mexico_City' }))
  const offset = now.getTime() - wall.getTime()
  wall.setHours(0, 0, 0, 0)
  wall.setDate(wall.getDate() - ((wall.getDay() + 6) % 7))
  return new Date(wall.getTime() + offset)
}

// Plantillas YA existentes y aprobadas — el usuario pidió usar lo que ya hay por ahora,
// con el entendido de que se van a afinar/cambiar más adelante. 'cobranza_recordatorio'
// es la única confirmada funcionando en otros flujos del backend (reminderScheduler,
// flowActions); 'ultimo_aviso' solo se había usado desde el picker manual de
// MessagesPage.tsx — si Meta la rechaza, queda registrado en logs para cambiarla.
const MESSAGE_TEMPLATE = 'cobranza_recordatorio'
const FINAL_WHATSAPP_TEMPLATE = 'ultimo_aviso'

// El usuario pidió explícitamente que el orden en que se llama a los clientes elegibles
// sea aleatorio (no siempre los mismos primero, ej. por orden de inserción en Mongo) —
// Fisher-Yates in-place.
function shuffle<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[arr[i], arr[j]] = [arr[j], arr[i]]
  }
  return arr
}

// Con AUTO_CALL_TEST_GROUP_ONLY=true (o AUTO_CALL_TEST_MODE=true, que la implica), el
// ciclo automático SOLO corre sobre los clientes marcados como "Test Group Calls" en la
// tabla de Clients (mismos nombres que clientsPage.tsx usa para la etiqueta verde) — deja
// probar el flujo completo (llamadas + mensajes) sin arriesgar a la base de clientes real.
// Quitar ambas variables (o ponerlas en false) para que vuelva a correr sobre todos los
// clientes elegibles.


const TEST_GROUP_FIRST_NAMES = ['Ever', 'Alberto', 'Laura', 'Ana', 'Francisco', 'Lourdes','Esteban','Gerardo','Leslie' ]
//const TEST_GROUP_FIRST_NAMES = ['British', 'A', '911', '3m']



async function runAutoCallCycle(): Promise<void> {
  const settings = await AutomationSettings.findById('global').lean()
  if (!settings?.autoCallsEnabled) return

  const publicUrl = (process.env.PUBLIC_URL ?? '').replace(/\/$/, '')
  if (!publicUrl) {
    console.error('[AutoCall] PUBLIC_URL no está configurado — no se pueden disparar llamadas automáticas.')
    return
  }

  // Un proveedor sin saldo/créditos hace que cada llamada se pierda (ver serviceHealth.ts)
  const outage = activeServiceOutage()
  if (outage) {
    console.error(`[AutoCall] Ciclo en pausa: ${outage.name} está caído (${outage.reason}). No se lanzan llamadas.`)
    return
  }

  const now = new Date()
  // El ciclo es por semana calendario: arranca el lunes 00:00 (CDMX) y todos los clientes
  // vuelven a ser elegibles a partir de ahí, sin importar qué día se les llamó la semana
  // pasada. En modo prueba se mantiene la ventana corta de minutos.
  const cycleThreshold = TEST_MODE ? new Date(now.getTime() - CYCLE_MS) : startOfWeekMexico(now)

  // Elegibles: o nunca han tenido ciclo (o su ciclo ya lleva 7+ días, arranca uno
  // nuevo desde el paso 1), o están a la mitad de un ciclo esperando su siguiente paso
  // (2, 3 o 4) y ya toca.
  let candidates = await Client.find({
    debt: { $gt: 0 },
    phone: { $exists: true, $nin: [null, ''] },
    requiresHuman: { $ne: true },
    // En la Blacklist confirmada (negativa de pago): ya lo atiende cobranza, no se le vuelve a
    // llamar ni escribir en automático. Los 'candidate' (solo sugeridos por la IA, sin revisar)
    // siguen en el ciclo hasta que un administrador los confirme.
    blacklistStatus: { $ne: 'confirmed' },
    // Pidió ser contactado solo por correo (estado 'Email contact only'): no se le vuelve a llamar
    emailOnly: { $ne: true },
    // Pago reportado/en proceso/domiciliado detectado por la IA (voz o WhatsApp) — ver
    // tarjeta "Exclusión automática de clientes del ciclo mensual de cobranza". Pausa
    // SOLO el ciclo automático, no toca debt/status — si la deuda sigue abierta el mes
    // que entra (el pago nunca se concretó), collectionExcludedUntil ya pasó y el
    // cliente vuelve a ser elegible normalmente, sin necesitar reincorporarlo a mano.
    // Llamada de seguimiento pendiente que el propio cliente pidió ("háblame el jueves") —
    // no se le llama antes por el ciclo normal; la dispara dispatchScheduledCallbacks.
    scheduledCallbackAt: null,
    // Asignado a Collector Assistance (disputa, petición del cliente o Follow up sin solución): lo atiende un gestor
    collectorAssignedAt: null,
    $and: [{ $or: [{ collectionExcludedUntil: null }, { collectionExcludedUntil: { $lte: now } }] }],
    $or: [
      { autoCallCycleStartAt: null },
      { autoCallCycleStartAt: { $lte: cycleThreshold } },
      { autoCallAttempt: { $in: [1, 2, 3] }, autoCallNextAttemptAt: { $lte: now } },
    ],
  })
    // Pool generoso (no solo BATCH_SIZE*margen) para que el shuffle de abajo elija de
    // verdad entre todos los elegibles de esta corrida, no solo entre los primeros que
    // Mongo regresó en su orden por defecto.
    .limit(Math.max(BATCH_SIZE * 100, 1000))
    .lean()

  // Aleatoriza qué candidatos entran en este lote — pedido explícito: no siempre llamar
  // a los mismos clientes primero (ej. los más viejos por orden de inserción).
  candidates = shuffle(candidates)

  if (TEST_GROUP_ONLY) {
    candidates = candidates.filter((c) =>
      TEST_GROUP_FIRST_NAMES.includes(String(c.name ?? '').trim().split(' ')[0])
    )
    console.log(`[AutoCall] Restringido al test group — ${candidates.length} candidato(s).`)
  }

  let dispatched = 0
  let spacedAt = 0
  for (const client of candidates) {
    if (dispatched >= BATCH_SIZE) break

    // Las llamadas del lote salen escalonadas (una cada SPACING, no las 12 juntas): evita el
    // pico de 12 conversaciones simultáneas contra Claude/Deepgram/ElevenLabs. Si el servidor
    // se reinicia a mitad del lote no se pierde nada: lo que no salió no se marcó y entra al
    // siguiente cron.
    if (dispatched > spacedAt && SPACING_MS > 0) {
      spacedAt = dispatched
      await new Promise((resolve) => setTimeout(resolve, SPACING_MS))
    }

    // La lista se armó al empezar el lote, que puede tardar más de media hora: si mientras tanto el cliente registró
    // un pago, pasó a un gestor o pidió una cita, ya no se le llama
    const stillEligible = await Client.exists({
      _id: client._id,
      requiresHuman: { $ne: true },
      blacklistStatus: { $ne: 'confirmed' },
      collectorAssignedAt: null,
      scheduledCallbackAt: null,
      $or: [{ collectionExcludedUntil: null }, { collectionExcludedUntil: { $lte: new Date() } }],
    })
    if (!stillEligible) continue

    const isNewCycle = !client.autoCallCycleStartAt || (client.autoCallCycleStartAt as Date) <= cycleThreshold
    const attemptNumber = isNewCycle ? 1 : ((client.autoCallAttempt as number) + 1)
    // Ciclo recortado (AUTO_CYCLE_STEPS, ej. 1 en la semana de prueba): nunca se dispara un
    // paso más allá del último configurado.
    if (attemptNumber > AUTO_CYCLE_STEPS) continue

    if (attemptNumber <= 2) {
      // Pasos 1 y 2: llamada — el resultado (respuesta o no) llega después por el
      // webhook de Twilio (ver advanceAutoCallCycle en voice.controller.ts), así que
      // aquí solo se dispara y se sigue.
      const activeCall = await Call.findOne({ phone: client.phone, status: 'in_progress' }).lean()
      if (activeCall) continue

      // Se marca ANTES de llamar (no después) para que, si el scheduler corre de nuevo
      // antes de que Twilio conteste el webhook, no se le dispare una segunda llamada al
      // mismo cliente por error.
      await Client.findByIdAndUpdate(client._id, {
        autoCallAttempt: attemptNumber,
        autoCallCycleStartAt: isNewCycle ? now : client.autoCallCycleStartAt,
        autoCallNextAttemptAt: null,
        ...(isNewCycle ? { autoCycleExhausted: false } : {}),
      })

      try {
        await placeOutboundCall(String(client._id), publicUrl, 'auto', settings.voiceEngine ?? 'openai')
        dispatched++
        console.log(`[AutoCall] Intento ${attemptNumber}/${AUTO_CYCLE_STEPS} (llamada, motor ${settings.voiceEngine ?? 'openai'}) disparado: ${client.name} (${client.phone})`)
      } catch (err) {
        console.error(`[AutoCall] Error llamando a ${client.name} (${client._id}):`, err)
      }
      continue
    }

    // Pasos 3 y 4: mensaje de WhatsApp — a diferencia de la llamada, el envío es
    // síncrono (se sabe de inmediato si se mandó o no), así que aquí mismo se decide
    // el siguiente paso, sin depender de un webhook.
    const template = attemptNumber === 3 ? MESSAGE_TEMPLATE : FINAL_WHATSAPP_TEMPLATE
    try {
      await prepareWhatsappMessage({
        phone: client.phone,
        template,
        clientName: client.name,
        debt: client.debt,
        clientId: client._id,
        channel: 'auto-collection',
      })
      await Client.findByIdAndUpdate(client._id, {
        autoCallAttempt: attemptNumber,
        autoCallNextAttemptAt: attemptNumber >= AUTO_CYCLE_STEPS ? null : new Date(now.getTime() + MESSAGE_STEP_GAP_MS),
        ...(attemptNumber >= AUTO_CYCLE_STEPS ? { autoCycleExhausted: true } : {}),
      })
      dispatched++
      console.log(`[AutoCall] Intento ${attemptNumber}/${AUTO_CYCLE_STEPS} (WhatsApp '${template}') disparado: ${client.name} (${client.phone})`)
    } catch (err) {
      // No se avanza el ciclo si el envío falló — se vuelve a intentar en la próxima
      // corrida del cron en vez de darlo por hecho.
      console.error(`[AutoCall] Error mandando WhatsApp a ${client.name} (${client._id}):`, err)
    }
  }

  if (dispatched > 0) {
    console.log(`[AutoCall] Ciclo completado: ${dispatched} paso(s) disparado(s).`)
  }
}

// Llamadas de seguimiento agendadas por el agente (programar_llamada → crm.schedule_callback)
// cuando el cliente pidió que le llamen en un día/hora, y el segundo intento de los Follow up (ver
// followUpEscalation.service.ts). Se dispara con triggeredBy 'manual' (o 'followup' si el cliente tiene un
// seguimiento abierto): no programa los siguientes pasos del ciclo, pero sí cuenta como intento de la semana en
// Auto Outreach. Respeta el interruptor global, el horario laboral y la pausa por servicio caído.
async function dispatchScheduledCallbacks(): Promise<void> {
  const settings = await AutomationSettings.findById('global').lean()
  if (!settings?.autoCallsEnabled) return

  const publicUrl = (process.env.PUBLIC_URL ?? '').replace(/\/$/, '')
  if (!publicUrl) return

  // Antes corría a cualquier hora (también de noche o en domingo): ahora solo lun-vie 9:00-18:59 CDMX, como el
  // ciclo. Lo que venció fuera de horario sale en cuanto abre.
  if (!TEST_MODE && !isBusinessHoursMexico(new Date())) return
  if (activeServiceOutage()) return

  const now = new Date()
  const weekStart = TEST_MODE ? new Date(now.getTime() - CYCLE_MS) : startOfWeekMexico(now)
  const due = await Client.find({
    scheduledCallbackAt: { $ne: null, $lte: now },
    blacklistStatus: { $ne: 'confirmed' },
    collectorAssignedAt: null,
  }).sort({ scheduledCallbackAt: 1 }).limit(BATCH_SIZE * 5).lean()

  let dispatched = 0
  for (const client of due) {
    // Pocas por minuto: varios seguimientos vencen a la misma hora (10:00) y no deben salir todos de golpe
    if (dispatched >= CALLBACKS_PER_RUN) break

    // Todas las escrituras llevan la fecha agendada como condición, para que otra corrida no la dispare dos veces
    const pending = { _id: client._id, scheduledCallbackAt: client.scheduledCallbackAt }

    // Ya pagó / pago en proceso mientras tanto, o ya no debe nada: no se llama (y el seguimiento se cierra).
    const excluded = client.collectionExcludedUntil && (client.collectionExcludedUntil as Date) > now
    if (!client.debt || (client.debt as number) <= 0 || excluded) {
      await Client.updateOne(pending, { scheduledCallbackAt: null, scheduledCallbackReason: null, followUp: null })
      continue
    }

    // Con otra llamada en curso se deja agendada para la siguiente corrida
    const activeCall = await Call.findOne({ phone: client.phone, status: 'in_progress' }).lean()
    if (activeCall) continue

    const followUp = client.followUp as
      | { attempt?: number; sourceCallId?: mongoose.Types.ObjectId | null; requestedByCustomer?: boolean }
      | null
      | undefined
    const isFollowUp = Boolean(followUp?.attempt)

    // Cuenta en Auto Outreach igual que las llamadas del ciclo (ver planCallback)
    const plan = planCallback({
      now,
      weekStart,
      cycleStartAt: client.autoCallCycleStartAt as Date | null | undefined,
      attempt: (client.autoCallAttempt as number) ?? 0,
      cycleSteps: AUTO_CYCLE_STEPS,
      // Una rellamada sin seguimiento abierto solo existe porque el cliente la pidió
      requestedByCustomer: followUp ? Boolean(followUp.requestedByCustomer) : true,
    })
    if (plan.action === 'defer') {
      await Client.updateOne(pending, { scheduledCallbackAt: plan.until, ...(isFollowUp ? { 'followUp.nextAt': plan.until } : {}) })
      console.log(`[AutoCall] Sin llamadas disponibles esta semana para ${client.name}: pasa al ${plan.until.toISOString()}`)
      continue
    }

    // Se marca ANTES de llamar
    const claimed = await Client.findOneAndUpdate(pending, {
      scheduledCallbackAt: null,
      scheduledCallbackReason: null,
      autoCallAttempt: plan.attempt,
      autoCallCycleStartAt: plan.newWeek ? now : client.autoCallCycleStartAt,
      autoCallNextAttemptAt: null,
      ...(plan.newWeek ? { autoCycleExhausted: false } : {}),
      ...(isFollowUp ? { 'followUp.attempt': 2 } : {}),
    })
    if (!claimed) continue

    try {
      await placeOutboundCall(
        String(client._id),
        publicUrl,
        isFollowUp ? 'followup' : 'manual',
        settings.voiceEngine ?? 'openai',
        isFollowUp ? (followUp?.sourceCallId ?? null) : null
      )
      dispatched++
      console.log(`[AutoCall] ${isFollowUp ? 'Segundo intento de Follow up' : 'Llamada de seguimiento agendada'} disparada (intento ${plan.attempt}/${AUTO_CYCLE_STEPS}): ${client.name} (${client.phone})`)
    } catch (err) {
      // La llamada no salió: se devuelve el intento y se reintenta en 15 minutos, para no perder el seguimiento
      await Client.findByIdAndUpdate(client._id, {
        scheduledCallbackAt: new Date(now.getTime() + 15 * 60_000),
        scheduledCallbackReason: client.scheduledCallbackReason,
        autoCallAttempt: client.autoCallAttempt ?? 0,
        autoCallCycleStartAt: client.autoCallCycleStartAt ?? null,
      })
      console.error(`[AutoCall] Error en llamada agendada de ${client.name} (${client._id}):`, err)
    }
  }
}

// Lun-vie 9:00-18:59 en hora de CDMX (el mismo horario del cron del ciclo)
function isBusinessHoursMexico(now: Date): boolean {
  const wall = new Date(now.getTime() - 6 * 3600_000)
  const day = wall.getUTCDay()
  const hour = wall.getUTCHours()
  return day >= 1 && day <= 5 && hour >= 9 && hour <= 18
}

// Las facturas son mensuales: el día 1 se liberan los clientes asignados a Collector Assistance el mes anterior,
// para que vuelvan al ciclo con la factura nueva (el gestor también puede liberarlos antes, ver releaseCollectorCases).
async function releaseCollectorCasesMonthly(): Promise<void> {
  const released = await releaseCollectorCases()
  if (released > 0) console.log(`[AutoCall] Mes nuevo: ${released} cliente(s) liberados de Collector Assistance.`)
}

// Nueva semana, ciclo en cero: el lunes 00:00 (CDMX) los contadores de los clientes cuyo ciclo viene de
// una semana anterior vuelven a 0 (intento, fecha de inicio, siguiente intento y "ciclo agotado").
// Antes el contador solo se reiniciaba cuando el scheduler volvía a llamar a ese cliente, así que
// con las llamadas automáticas apagadas — o mientras le tocaba el turno — la tabla seguía mostrando
// el "1/1" de hace dos semanas. También corre al arrancar el servidor, por si estuvo apagado el lunes
// (es idempotente: solo toca ciclos anteriores a esta semana).
async function resetWeeklyCycle(): Promise<void> {
  if (TEST_MODE) return
  const weekStart = startOfWeekMexico(new Date())
  const result = await Client.updateMany(
    {
      $or: [
        { autoCallCycleStartAt: { $ne: null, $lt: weekStart } },
        { autoCallAttempt: { $gt: 0 }, autoCallCycleStartAt: null },
      ],
    },
    { $set: { autoCallAttempt: 0, autoCallCycleStartAt: null, autoCallNextAttemptAt: null, autoCycleExhausted: false } }
  )
  if (result.modifiedCount > 0) {
    console.log(`[AutoCall] Semana nueva: ciclo reiniciado a 0 para ${result.modifiedCount} cliente(s).`)
  }
}

export function startAutoCallScheduler(): void {
  cron.schedule(
    '0 0 * * 1',
    () => {
      resetWeeklyCycle().catch((err) => console.error('[AutoCall] Error reiniciando el ciclo semanal:', err))
    },
    { timezone: 'America/Mexico_City' }
  )
  resetWeeklyCycle().catch((err) => console.error('[AutoCall] Error reiniciando el ciclo semanal:', err))

  // Guarda con cada cliente los pagos de las llamadas que aún no tenían registro (ver paymentRecord.service.ts)
  syncPaymentRecords()
    .then((n) => console.log(`[Payments] ${n} pago(s) de llamadas guardados en el registro de clientes.`))
    .catch((err) => console.error('[Payments] Error guardando pagos de llamadas:', err))

  // Quien ya registró un pago este mes queda excluido (ver paymentExclusion.service.ts)
  syncPaymentExclusions()
    .then((n) => console.log(`[AutoCall] Exclusión por pago del mes: ${n} cliente(s) marcados al arrancar.`))
    .catch((err) => console.error('[AutoCall] Error marcando clientes con pago del mes:', err))

  cron.schedule(
    '0 0 1 * *',
    () => {
      releaseCollectorCasesMonthly().catch((err) => console.error('[AutoCall] Error liberando Collector Assistance:', err))
    },
    { timezone: 'America/Mexico_City' }
  )

  cron.schedule(
    '* * * * *',
    () => {
      dispatchScheduledCallbacks().catch((err) => console.error('[AutoCall] Error en llamadas agendadas:', err))
    },
    { timezone: 'America/Mexico_City' }
  )

  // En modo prueba corre cada 30 segundos (node-cron soporta un 1er campo opcional de
  // segundos), cualquier día/hora — para que el cron mismo no sea el cuello de botella al
  // probar el ciclo rápido. En producción, cada hora en punto y solo horario laboral
  // (lun-vie 9am-6:59pm CDMX).
  const schedule = TEST_MODE ? '*/30 * * * * *' : '0 9-18 * * 1-5'
  cron.schedule(
    schedule,
    () => {
      runAutoCallCycle().catch((err) => console.error('[AutoCall] Error en ciclo automático:', err))
    },
    { timezone: 'America/Mexico_City' }
  )
  const timingDesc = TEST_MODE
    ? 'timing ACELERADO (cada 30s, sin restricción de horario/día)'
    : `timing real (lotes de ${BATCH_SIZE}, cada hora, lun-vie 9am-7pm CDMX)`
  const groupDesc = TEST_GROUP_ONLY ? ' — restringido al test group' : ''
  console.log(`[AutoCall] Scheduler iniciado — ${timingDesc}${groupDesc}`)
}
