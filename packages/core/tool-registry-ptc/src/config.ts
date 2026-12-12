/** Configuration shared by plugin mounting and direct registry construction. @module */
import z from '@deepseek-ai/schemastery'

/** Program execution limits and direct-call exceptions. */
export interface Config {
  /** Nested tool-call attempts per minute of resolved runtime timeout, including failed calls. */
  maxSubCallsPerMinute: number
  /** Maximum overlapping concurrency-safe program subcalls. */
  maxParallelSubCalls: number
  /** Visible binding names to offer as direct entries as well as in programs. */
  ptcNativeTools: string[]
}

/** Validated timeout-based call allowance and concurrency; parallelism of one makes subcalls serial. */
export const Config: z<Partial<Config>, Config> = z.object({
  maxSubCallsPerMinute: z.natural().min(1).default(1024),
  maxParallelSubCalls: z.natural().min(1).default(10),
  ptcNativeTools: z.array(z.string().min(1)).default([]),
})
