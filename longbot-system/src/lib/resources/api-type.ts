export function resolveCompatibleApiType(
  defaultApiType?: string,
  overrideApiType?: string,
): string | undefined {
  if (!overrideApiType) return defaultApiType
  if (!defaultApiType) return overrideApiType

  // Prevent mismatched protocol families for well-known providers.
  // e.g. Z.AI is OpenAI-compatible; forcing "anthropic-messages" will break at runtime.
  if (defaultApiType.startsWith('openai-')) {
    return overrideApiType.startsWith('openai-') ? overrideApiType : defaultApiType
  }

  return overrideApiType === defaultApiType ? overrideApiType : defaultApiType
}

