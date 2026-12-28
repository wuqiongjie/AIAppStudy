import { NextResponse } from 'next/server'
import { agentConfig, quotaSnapshot } from '@/lib/agent/quota'
import { KB_TOOL_URL, loadToolSpecs } from '@/lib/agent/tools'

export const runtime = 'nodejs'
export const dynamic = 'force-dynamic'

export async function GET() {
  const bundle = await loadToolSpecs('react')
  const cfg = agentConfig()
  return NextResponse.json({
    upstreamHealthy: bundle.upstreamHealthy,
    upstreamError: bundle.upstreamError,
    upstreamToolUrl: KB_TOOL_URL,
    authMode: cfg.apiKey ? 'key' : 'open',
    specs: bundle.specs,
    sources: bundle.sources,
    toolsets: ['triple', 'dual', 'single'],
    quota: quotaSnapshot('local-demo'),
  })
}
