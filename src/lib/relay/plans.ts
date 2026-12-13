/**
 * Plan definitions for gateway API keys.
 * A plan is a labelled rate-limit tier: upgrading a key's plan raises the
 * number of requests per minute the key may make.
 */

export type PlanId = 'free' | 'pro' | 'premium' | 'unlimited'

export interface PlanDef {
  id: PlanId
  label: string
  /** Requests per minute. 0 = unlimited. */
  rpm: number
  description: string
}

export const PLANS: Record<PlanId, PlanDef> = {
  free: {
    id: 'free',
    label: 'Free',
    rpm: 10,
    description: '10 requests / min — try things out',
  },
  pro: {
    id: 'pro',
    label: 'Pro',
    rpm: 30,
    description: '30 requests / min — daily driver',
  },
  premium: {
    id: 'premium',
    label: 'Premium',
    rpm: 50,
    description: '50 requests / min — heavy Claude Code sessions',
  },
  unlimited: {
    id: 'unlimited',
    label: 'Unlimited',
    rpm: 0,
    description: 'No rate limit — owner key',
  },
}

export const PLAN_LIST: PlanDef[] = [PLANS.free, PLANS.pro, PLANS.premium, PLANS.unlimited]

export function isPlanId(v: unknown): v is PlanId {
  return typeof v === 'string' && v in PLANS
}

/** Defensive lookup — anything unknown falls back to Free. */
export function planOf(v: string | null | undefined): PlanDef {
  return isPlanId(v) ? PLANS[v] : PLANS.free
}

export function rpmLabel(rpm: number): string {
  return rpm > 0 ? `${rpm} req/min` : 'unlimited'
}
