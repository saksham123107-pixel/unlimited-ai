import { anthropicError, authenticateRequest } from '@/lib/relay/auth'
import { estimateRequestTokens, type AnthropicRequest } from '@/lib/relay/translate'

export const dynamic = 'force-dynamic'

/**
 * Anthropic-compatible token counting endpoint.
 * Returns a fast character-based estimate (good enough for context management).
 */
export async function POST(req: Request) {
  const auth = await authenticateRequest(req)
  if (!auth.ok) {
    return anthropicError('authentication_error', auth.message, auth.status)
  }

  let body: AnthropicRequest
  try {
    body = (await req.json()) as AnthropicRequest
  } catch {
    return anthropicError('invalid_request_error', 'Request body is not valid JSON.', 400)
  }

  const inputTokens = estimateRequestTokens(body)
  return Response.json({ input_tokens: inputTokens })
}
