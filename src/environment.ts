// Keep the original environment intact for generation and for the caller.
export function withoutProviderEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const copy = { ...env };
  for (const name of Object.keys(copy)) {
    if (name.startsWith("OPENAI_") || name.startsWith("ANTHROPIC_")) delete copy[name];
  }
  return copy;
}

export function containsApiKey(text: string, env: NodeJS.ProcessEnv): boolean {
  return [env.OPENAI_API_KEY, env.ANTHROPIC_API_KEY].some((value) => {
    const key = value?.trim();
    return key && text.includes(key);
  });
}
