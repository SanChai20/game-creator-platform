// Checks on a paid Checkout Session before it is recorded (src/services/orders.ts orderTerms).
import { CURRENCY } from './money';

/** Why a paid session does not match the order it was opened for, or null when it does. */
export function orderMismatch(session: any, order: { amount_cents: number; kind: string; user_id: string; project_id: string | null; beneficiary_id: string | null; currency: string | null }, orderId: string, currency: string): string | null {
  const m = session?.metadata || {};
  const kind = m.kind === 'creator_fee' ? 'license' : String(m.kind || '');
  const beneficiary = m.kind === 'gift' ? m.recipient_id : m.user_id;
  if (order.kind !== kind || order.user_id !== m.user_id || (order.project_id || '') !== (m.project_id || '') || (order.beneficiary_id || order.user_id) !== beneficiary)
    return `checkout ${session?.id} is for ${kind} ${m.project_id || ''} by ${m.user_id}, not what order ${orderId} was opened for`;
  if (currency !== String(order.currency || CURRENCY).toLowerCase()) return `checkout currency ${currency} differs from order ${orderId} (${order.currency})`;
  for (const [k, v] of [['subtotal', session?.amount_subtotal], ['total', session?.amount_total]] as const)
    if (v != null && Number(v) !== order.amount_cents) return `checkout amount ${k} ${v} differs from order ${orderId} (${order.amount_cents})`;
  return null;
}

