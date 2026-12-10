// Está fuera de las llamadas automáticas hasta cierta fecha, por cualquier motivo
export function isExcluded(client: any): boolean {
  return Boolean(client?.collectionExcludedUntil) && new Date(client.collectionExcludedUntil) > new Date()
}

// El cliente registró algo de pago (promesa, en proceso, reportado o domiciliado) y por eso está excluido hasta fin
// de mes (ver backend/src/services/paymentExclusion.service.ts). No toda exclusión es por pago: un número
// equivocado también excluye, así que se revisa el motivo ("Promesa de pago", "Pago …").
export function hasRegisteredPayment(client: any): boolean {
  return isExcluded(client) && /^(pago|promesa)/i.test(String(client.collectionExclusionReason ?? ""))
}

export function paymentTitle(client: any): string {
  return `${client.collectionExclusionReason ?? "Excluido"} — sin llamadas automáticas hasta el ${new Date(
    client.collectionExcludedUntil
  ).toLocaleDateString("en-US")}`
}
