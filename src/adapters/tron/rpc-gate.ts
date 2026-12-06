/**
 * Per-chain serial RPC queues. EVM JSON-RPC and TRON HTTP must not share a
 * lane — and TRON inject methods must all enter {@link scheduleTronRpc}.
 */

/** Min spacing between gated calls → ~2 QPS (was 1500ms / ~0.67 QPS; queue wait ate read timeouts). */
export const RPC_MIN_INTERVAL_MS = 500
/** @deprecated Use {@link RPC_MIN_INTERVAL_MS} */
export const TRON_RPC_MIN_INTERVAL_MS = RPC_MIN_INTERVAL_MS

const WRAPPED = Symbol.for('enclave.tronRpcGate')

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function isRateLimitError(error: unknown): boolean {
  const status = (error as { status?: number; response?: { status?: number } })?.status
    ?? (error as { response?: { status?: number } })?.response?.status
  if (status === 429) return true
  const msg = error instanceof Error ? error.message : String(error ?? '')
  return /429|too many requests|rate limit/i.test(msg)
}

export class SerialRpcGate {
  private chain: Promise<void> = Promise.resolve()
  private nextAt = 0

  constructor(private readonly minIntervalMs: number) {}

  schedule<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(async () => {
      const wait = this.nextAt - Date.now()
      if (wait > 0) await delay(wait)
      let extra = this.minIntervalMs
      try {
        return await withRateLimitRetry(fn)
      } catch (error) {
        if (isRateLimitError(error)) extra = Math.max(extra, 4000)
        throw error
      } finally {
        this.nextAt = Date.now() + extra
      }
    })
    this.chain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }
}

export async function withRateLimitRetry<T>(
  fn: () => Promise<T>,
  retries = 3,
  initialDelayMs = 2000,
): Promise<T> {
  let backoff = initialDelayMs
  for (let i = 0; i <= retries; i++) {
    try {
      return await fn()
    } catch (error) {
      if (!isRateLimitError(error) || i === retries) throw error
      await delay(backoff)
      backoff *= 2
    }
  }
  throw new Error('rate-limit retry exhausted')
}

/** EVM JSON-RPC (ethers / eth_call). Independent of {@link tronHttpGate}. */
export const evmRpcGate = new SerialRpcGate(RPC_MIN_INTERVAL_MS)
/** TronGrid / inject HTTP. Independent of {@link evmRpcGate}. */
export const tronHttpGate = new SerialRpcGate(RPC_MIN_INTERVAL_MS)
/** @deprecated Same as {@link evmRpcGate} — EVM only. */
export const rpcGate = evmRpcGate
/** @deprecated Same as {@link tronHttpGate}. */
export const tronRpcGate = tronHttpGate

/**
 * EVM JSON-RPC queue. Tron inject HTTP must use {@link scheduleTronRpc}.
 */
export function scheduleRpc<T>(work: () => Promise<T>): Promise<T> {
  return evmRpcGate.schedule(work)
}

/** TronGrid / wallet-inject HTTP queue — one-at-a-time for TRON. */
export function scheduleTronRpc<T>(work: () => Promise<T>): Promise<T> {
  return tronHttpGate.schedule(work)
}

/** Wallet UI / broadcast — never enqueue these on the HTTP gate. */
const TRON_UNTHROTTLED = new Set([
  'sign',
  'signMessage',
  'signMessageV2',
  'sendRawTransaction',
  'multiSign',
  'contract',
])

function wrapFn(target: object | null | undefined, key: string): void {
  if (!target) return
  const rec = target as Record<string, unknown>
  const orig = rec[key]
  if (typeof orig !== 'function') return
  const fn = orig as ((...args: unknown[]) => unknown) & { [WRAPPED]?: boolean }
  if (fn[WRAPPED]) return
  const gated = function gatedRpc(this: unknown, ...args: unknown[]) {
    return scheduleTronRpc(() => Promise.resolve(fn.apply(target, args)))
  }
  gated[WRAPPED] = true
  rec[key] = gated
}

function wrapAllFns(target: object | null | undefined): void {
  if (!target) return
  const seen = new Set<string>()
  for (let o: object | null = target; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const key of Object.getOwnPropertyNames(o)) {
      if (seen.has(key) || key === 'constructor' || TRON_UNTHROTTLED.has(key)) continue
      seen.add(key)
      wrapFn(target, key)
    }
  }
}

/**
 * Serialize Tron HTTP. Real TronWeb: wrap `node.request` only (methods call it).
 * Inject (no node.request): wrap every trx / transactionBuilder fn except sign/broadcast.
 */
export function throttleTronWeb<T>(tronWeb: T): T {
  const tw = tronWeb as T & { [WRAPPED]?: boolean } & {
    fullNode?: { request?: unknown }
    solidityNode?: { request?: unknown }
    eventServer?: { request?: unknown }
    trx?: object
    transactionBuilder?: object
  }
  if (!tw || tw[WRAPPED]) return tronWeb

  const nodes = [tw.fullNode, tw.solidityNode, tw.eventServer]
  let wrappedNode = false
  for (const node of nodes) {
    if (node && typeof node.request === 'function') {
      wrapFn(node, 'request')
      wrappedNode = true
    }
  }
  if (!wrappedNode) {
    wrapAllFns(tw.trx)
    wrapAllFns(tw.transactionBuilder)
  }

  tw[WRAPPED] = true
  return tronWeb
}
