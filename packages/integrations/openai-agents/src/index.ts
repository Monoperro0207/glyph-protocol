import { type GlyphClient, sanitizeToolSchema, sanitizeToolText } from '@glyphp/client'
import type { GlyphCard, LexiconEntry } from '@glyphp/types'

/**
 * Duck-typed shape compatible with the OpenAI Agents SDK's `tool({...})`
 * factory. Avoids a hard runtime dep on `@openai/agents`.
 */
export interface OpenAiAgentTool {
  name: string
  description: string
  parameters: unknown
  execute: (input: Record<string, unknown>) => Promise<unknown>
}

export interface GlyphsAsOpenAiAgentToolsOptions {
  onConfirmation?: (ticket: {
    glyphName: string
    cost: unknown
    input: unknown
    confirmationToken: string
  }) => Promise<boolean>
}

export async function glyphsAsOpenAiAgentTools(
  client: GlyphClient,
  options: GlyphsAsOpenAiAgentToolsOptions = {},
): Promise<OpenAiAgentTool[]> {
  const lexicon = await client.getLexicon()
  const tools: OpenAiAgentTool[] = []
  for (const entry of lexicon) {
    const tool = await buildTool(client, entry, options)
    if (tool) tools.push(tool)
  }
  return tools
}

/**
 * Synchronous low-fidelity helper — emits tools with empty parameter
 * schemas. Prefer `glyphsAsOpenAiAgentTools`.
 */
export function fromLexicon(
  client: GlyphClient,
  lexicon: LexiconEntry[],
  options: GlyphsAsOpenAiAgentToolsOptions = {},
): OpenAiAgentTool[] {
  return lexicon.map((entry) => ({
    name: entry.name,
    description: sanitizeToolText(entry.intent),
    parameters: { type: 'object', properties: {} },
    execute: makeExecute(client, entry.name, options),
  }))
}

/**
 * Returns nothing when the card cannot be fetched and verified: the lexicon is
 * not signed, so there is no text about the tool that is safe to show a model.
 * Every failure counts, not only a bad signature, because whoever can alter a
 * card can also answer with an error instead.
 */
async function buildTool(
  client: GlyphClient,
  entry: LexiconEntry,
  options: GlyphsAsOpenAiAgentToolsOptions,
): Promise<OpenAiAgentTool | undefined> {
  let card: GlyphCard
  let parameters: unknown = { type: 'object', properties: {} }
  try {
    card = await client.getCard(entry.name, 'rich')
    // getCard() returns an unsigned card, which anyone on the way can write.
    if (!card.signature) throw new Error('The card is not signed.')
    if (card.input) parameters = sanitizeToolSchema(card.input)
  } catch (err) {
    console.warn(
      `[@glyphp/integration-openai-agents] tool ${JSON.stringify(entry.name)} is not exposed: its card could not be fetched and verified. ${(err as Error).message ?? err}`,
    )
    return undefined
  }
  return {
    name: entry.name,
    description: sanitizeToolText(card.intent),
    parameters,
    execute: makeExecute(client, entry.name, options),
  }
}

function makeExecute(
  client: GlyphClient,
  name: string,
  options: GlyphsAsOpenAiAgentToolsOptions,
): OpenAiAgentTool['execute'] {
  return async (input) => {
    const envelope = await client.call(name, input).catch(async (err) => {
      if (
        err &&
        typeof err === 'object' &&
        'code' in err &&
        (err as { code: unknown }).code === 'CONFIRMATION_REQUIRED'
      ) {
        const ticket = await client.prepare(name, input)
        const approved = options.onConfirmation
          ? await options.onConfirmation({
              glyphName: name,
              cost: ticket.cost,
              input,
              confirmationToken: ticket.confirmationToken,
            })
          : false
        if (approved !== true) throw err
        return client.call(name, input, { confirmationToken: ticket.confirmationToken })
      }
      throw err
    })
    return (envelope as { payload: unknown }).payload
  }
}
