// Registro permanente de pagos por cliente (colección paymentpromises): promesas, pagos en proceso y pagos
// reportados. El Dashboard se calcula desde aquí y no desde las llamadas, para que vaciar o archivar la colección
// de llamadas no borre esa información.
import mongoose from 'mongoose'
import Call from '../models/Call'
import PaymentPromise from '../models/PaymentPromise'

export type PaymentKind = 'promise' | 'in_process' | 'received'

const KIND_BY_DISPOSITION: Record<string, PaymentKind> = {
  'Payment scheduled': 'promise',
  'Payment in process': 'in_process',
  'Payment received': 'received',
}

const NOTE_BY_KIND: Record<PaymentKind, string> = {
  promise: 'Promesa de pago registrada en llamada',
  in_process: 'Pago en proceso según el cliente',
  received: 'El cliente reportó que ya pagó',
}

interface CallData {
  _id: mongoose.Types.ObjectId
  clientId?: mongoose.Types.ObjectId | null
  callSid: string
  amount?: number | null
  promiseDate?: Date | null
  createdAt?: Date
}

// Deja guardado el pago de una llamada ya clasificada. No duplica: si la llamada ya tiene registro (ej. la promesa
// que se creó durante la conversación), solo lo liga a ella. Devuelve true si creó uno nuevo.
export async function recordPaymentFromCall(call: CallData, disposition: string): Promise<boolean> {
  if (!call.clientId) return false
  const kind = KIND_BY_DISPOSITION[disposition]
  if (!kind) {
    // La llamada terminó en negativa: se quita el "en proceso" que se hubiera anotado (el cliente lo desmintió)
    if (disposition === 'Payment refused') await PaymentPromise.deleteMany({ callId: call._id, kind: { $ne: 'promise' } })
    return false
  }

  // Los registros anteriores a callId se reconocen por el CallSid anotado en sus notas
  const sameCall = { $or: [{ callId: call._id }, { clientId: call.clientId, notes: { $regex: `CallSid: ${call.callSid}` } }] }
  if (await PaymentPromise.exists(sameCall)) {
    await PaymentPromise.updateMany({ ...sameCall, callId: null }, { callId: call._id }, { timestamps: false })
    return false
  }

  const when = call.createdAt ?? new Date()
  const record = new PaymentPromise({
    clientId: call.clientId,
    callId: call._id,
    kind,
    amount: kind === 'promise' ? call.amount ?? 0 : 0,
    promisedDate: call.promiseDate ?? when,
    detectedByAI: true,
    notes: `${NOTE_BY_KIND[kind]}. CallSid: ${call.callSid}`,
    createdAt: when,
    updatedAt: when,
  })
  await record.save({ timestamps: false })
  return true
}

// Guarda los pagos de las llamadas que todavía existen y no tenían registro. Corre al arrancar el servidor; es
// idempotente y solo agrega.
export async function syncPaymentRecords(): Promise<number> {
  const calls = await Call.find({ disposition: { $in: Object.keys(KIND_BY_DISPOSITION) }, clientId: { $ne: null } })
    .select('clientId callSid amount promiseDate disposition createdAt')
    .lean()
  let created = 0
  for (const call of calls) {
    if (await recordPaymentFromCall(call as unknown as CallData, call.disposition as string)) created++
  }
  return created
}
