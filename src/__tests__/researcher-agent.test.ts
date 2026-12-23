import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { parseFrontmatter } from "../parse-frontmatter"

const ROOT = resolve(import.meta.dir, "../..")
const RESEARCHER_PATH = resolve(ROOT, "agent/researcher.md")

describe("Researcher Agent", () => {
  // Arrange - read file once, share across tests (read-only, no shared mutable state)
  const content = readFileSync(RESEARCHER_PATH, "utf-8")
  const { frontmatter } = parseFrontmatter<Record<string, any>>(content)
  const permission = frontmatter.permission

  test("no context7 references", () => {
    // Assert - no context7 in any case
    expect(content.toLowerCase()).not.toContain("context7")
  })

  test("no exa references", () => {
    // Assert - no exa tool references
    expect(content).not.toMatch(/exa_web_search|websearch_exa/i)
  })

  test("permission defaults to allow with no denies or per-tool rules", () => {
    expect(permission["*"]).toBe("allow")
    expect(Object.keys(permission)).toEqual(["*"])
    expect(Object.values(permission).filter(effect => effect === "deny")).toEqual([])
  })

  test("has complexity router section", () => {
    // Assert
    expect(content).toContain("## Complexity Router")
  })

  test("has quick search path", () => {
    // Assert
    expect(content).toContain('| Quick Search | Factual lookup, specific API/syntax, or a single topic with a direct answer | `skill({ name: "web-search" })` |')
  })

  test("has deep research path", () => {
    // Assert
    expect(content).toContain('| Deep Research | Comparative analysis, architectural decisions, multi-faceted topics, or context-dependent best practices | `skill({ name: "deep-research" })` |')
  })

  test("valid yaml frontmatter", () => {
    // Assert - parseFrontmatter would throw if YAML is invalid
    // The fact that we got here means it parsed, but let's verify structure
    expect(frontmatter).toBeDefined()
    expect(frontmatter.description).toBeDefined()
    expect(frontmatter.mode).toBe("subagent")
    expect(frontmatter.permission).toBeDefined()
  })

  test("preserves output format sections", () => {
    // Assert - one shared report retains all question branches and the routed handoff
    expect(content).toContain("Technical Questions")
    expect(content).toContain("Debugging Questions")
    expect(content).toContain("Architecture Questions")
    for (const heading of ["TL;DR", "Findings", "Recommendation", "Risks & Guardrails", "Verification Scope", "Sources"]) {
      expect(content).toContain(`## ${heading}`)
    }
    expect(content).toContain("**Effort**: <S/M/L/XL>")
    expect(content).toContain("**Rationale**:")
    expect(content).toContain("Link every claim")
    expect(content).toContain("Record publication/update dates")
    expect(content).toContain("flag stale sources")
    expect(content).toContain("**Tested**:")
    expect(content).toContain("**Not tested**:")
    expect(content).toContain("only a contract claim; behavioral safety needs behavioral evidence")
    for (const field of ["DISCOVERY_ORIGIN", "RETURN_TARGET", "DISCOVERY_SCOPE", "EXISTING_FINDINGS", "UNRESOLVED_SCOPE"]) {
      expect(content).toContain(field)
    }
    expect(content).toContain("## Phase 1 Handoff")
    expect(content).toContain("NEW_FINDINGS")
    expect(content).toContain("ACCUMULATED_FINDINGS")
  })

  test("no local codebase research source section", () => {
    // Assert - codebase analysis is code-explorer territory
    expect(content).not.toContain("Local Codebase")
  })

  test("no thoughts directory references", () => {
    // Assert - thoughts/ is target-project convention, not researcher tool
    expect(content).not.toContain("thoughts/research/")
    expect(content).not.toContain("thoughts/tickets/")
    expect(content).not.toContain("thoughts/architecture/")
  })

  test("description does not mention codebase analysis", () => {
    // Assert - researcher is external research only
    expect(frontmatter.description).not.toContain("codebase analysis")
  })

})
