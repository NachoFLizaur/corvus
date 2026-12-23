import type { Registrar } from "./types"

/**
 * Defaults web search to `"random"` when nobody chose a provider: OpenCode would ask, which ends a
 * non-interactive run. `default.get()` cannot see a choice stored by that question, so a real search
 * asks the host; not in setup, as a later plugin may register the chosen provider. `_tag`, as `kind`
 * exists only over HTTP. Fixed text, never the model's, as the hook precedes the permission check.
 * Costs users with a chosen provider one extra search per instance. Inert without the hook.
 * With nothing chosen the host answers in 1-2 ms without network, so a longer wait means a provider
 * is chosen; after 2 seconds searches go ahead, so one that hangs cannot hold them back.
 */
export const registerWebSearch: Registrar = async (ctx) => {
  if (!ctx.websearch?.transform || !ctx.tool?.hook) return
  let nothingChosen = false
  let check: Promise<void> | undefined
  const askHost = async () => {
    const outcome = await ctx.websearch.query({ query: "OpenCode" }).catch((error) => error)
    nothingChosen = outcome?._tag === "WebSearch.ProviderRequired"
    if (nothingChosen) await ctx.websearch.reload()
  }
  const askBriefly = async () => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_000) })
    await Promise.race([askHost().catch(() => {}), limit])
    clearTimeout(timer)
  }
  const registrations = [await ctx.websearch.transform((editor) => {
    if (nothingChosen && editor.default.get() === undefined) editor.default.set("random")
  })]
  const cleanup = async () => {
    for (const registration of registrations) {
      try {
        await registration.dispose()
      } catch (error) {
        console.error(`corvus: failed to remove the web search default — ${(error as Error).message}`)
      }
    }
  }
  registrations.unshift(await ctx.tool.hook("execute.before", async (event) => {
    if (event.tool === "websearch") await (check ??= askBriefly())
  }).catch(async (error) => { await cleanup(); throw error }))
  return cleanup
}
