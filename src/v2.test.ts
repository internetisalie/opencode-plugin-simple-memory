import { afterEach, describe, expect, test } from "bun:test"
import { mkdir, readFile, rm, stat } from "node:fs/promises"
import { join } from "node:path"
import type { MemoryRecord, StorageScope } from "./memory"
import { createV2MemoryPlugin } from "./v2"

const root = join(import.meta.dir, "..", ".cache", "v2-tests")
const directories: string[] = []

type Tool = {
  name: string
  input: { safeParse(value: unknown): { success: boolean } }
  execute(input: Record<string, unknown>, context: unknown): Promise<{ content?: string }>
}
type Hook = (event: any) => Promise<void> | void

// The host resolves project ownership before setup. Each location gets its own
// plugin instance, with a common global store isolated to this test.
const fixture = () => {
  const base = join(root, crypto.randomUUID())
  directories.push(base)
  const global = join(base, "global")
  const location = (id: string, opened: string, owner = opened) => ({
    id, directory: join(base, opened), canonical: join(base, owner), global,
  })
  return {
    checkout: location("alpha", "alpha"),
    subdirectory: location("alpha", "alpha/src", "alpha"),
    worktree: location("alpha", "alpha-linked", "alpha"),
    plain: location("beta", "beta"),
    workspace: location("loom", "lane", "lane/loom"),
    loom: location("loom", "lane/loom"),
    global,
  }
}

type Location = ReturnType<typeof fixture>["checkout"]
const projectStore = (directory: string) => join(directory, ".opencode", "memory")

const host = async ({ id, directory, canonical, global }: Location, options: Record<string, unknown> = {}, withHttp = true) => {
  await mkdir(directory, { recursive: true })
  await mkdir(canonical, { recursive: true })
  const tools = new Map<string, Tool>()
  const hooks = new Map<string, Hook>()
  let fetch: ((request: Request) => Promise<Response> | Response) | undefined
  const plugin = createV2MemoryPlugin(() => global)
  const cleanup = await plugin.setup({
    options,
    location: { directory, project: { id, directory, canonical } },
    tool: { transform: async (callback: (editor: { add(tool: Tool): void }) => void) => {
      callback({ add: (tool) => tools.set(tool.name, tool) })
      return { dispose: async () => undefined }
    } },
    session: { hook: async (name: string, callback: Hook) => {
      hooks.set(name, callback)
      return { dispose: async () => undefined }
    } },
    ...(withHttp ? { http: { register: async (handler: { fetch(request: Request): Response | Promise<Response> }) => {
      fetch = handler.fetch
      return { dispose: async () => undefined }
    } } } : {}),
  } as never)
  const list = async (scope: StorageScope) => {
    const response = await fetch!(new Request(`http://memory.local/memories?scope=${scope}`))
    expect(response.status).toBe(200)
    return await response.json() as { memories: MemoryRecord[] }
  }
  return { tools, hooks, fetch: () => fetch, list, cleanup }
}

const seed = async (store: string, title: string, scope: StorageScope = "project"): Promise<MemoryRecord> => {
  const id = `mem_${crypto.randomUUID()}`
  const timestamp = "2026-11-22T00:00:00.000Z"
  const content = `${title} staging deployments`
  await mkdir(store, { recursive: true })
  await Bun.write(join(store, "2026-11-22.logfmt"),
    `id=${id} title="${title}" ts=${timestamp} type=context scope=stack content="${content}"\n`)
  return { id, title, type: "context", topic: "stack", content, createdAt: timestamp, updatedAt: timestamp, scope }
}

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

describe("OpenCode v2 adapter", () => {
  test("project tools share the canonical logfmt store across a linked worktree, checkout and subdirectory", async () => {
    const { checkout, subdirectory, worktree } = fixture()
    const runtime = await host(worktree)
    const rootHost = await host(checkout)
    const child = await host(subdirectory)
    expect(runtime.tools.size).toBe(11)
    const write = runtime.tools.get("memory_write")!
    const read = child.tools.get("memory_read")!
    expect(write.input.safeParse({ scope: "project", title: "A", type: "decision", content: "Keep it" }).success).toBe(true)
    expect(write.input.safeParse({ scope: "invalid", title: "A", type: "decision", content: "Keep it" }).success).toBe(false)

    const created = await write.execute({ scope: "project", title: "A", type: "decision", content: "Keep it" }, {})
    const record = JSON.parse(created.content!) as MemoryRecord
    const raw = await readFile(join(projectStore(checkout.directory), `${record.createdAt.slice(0, 10)}.logfmt`), "utf8")
    expect(raw).toContain(`id=${record.id}`)
    expect(raw).toContain('content="Keep it"')
    await expect(stat(join(worktree.directory, ".opencode"))).rejects.toMatchObject({ code: "ENOENT" })
    const result = await read.execute({ id: record.id, scope: "project" }, {})
    expect(JSON.parse(result.content!)).toEqual(record)
    expect(await rootHost.list("project")).toEqual({ memories: [record] })
    expect(await runtime.list("global")).toEqual({ memories: [] })
  })

  test("HTTP lists exactly the resolved project's records and keeps global memory separate", async () => {
    const { checkout, subdirectory, worktree, plain, workspace, loom, global } = fixture()
    const alpha = await seed(projectStore(checkout.directory), "Alpha sentinel")
    const beta = await seed(projectStore(plain.directory), "Beta sentinel")
    const owner = await seed(projectStore(loom.directory), "Loom sentinel")
    const shared = await seed(global, "Global sentinel", "global")
    await seed(projectStore(subdirectory.directory), "Subdirectory decoy")
    await seed(projectStore(worktree.directory), "Worktree decoy")
    await seed(projectStore(workspace.directory), "Workspace decoy")

    for (const [location, expected] of [
      [checkout, alpha], [plain, beta], [workspace, owner], [worktree, alpha], [subdirectory, alpha],
    ] as const) {
      const runtime = await host(location)
      expect(await runtime.list("project")).toEqual({ memories: [expected] })
      expect(await runtime.list("global")).toEqual({ memories: [shared] })
    }
  })

  test("associated workspace hooks save to the owner and inject its index only for the prompting session", async () => {
    const { workspace, loom } = fixture()
    const decoy = await seed(projectStore(workspace.directory), "Workspace decoy")
    const runtime = await host(workspace, { autoLoad: true, autoSave: true, autoHookTimeoutMs: 2000 })
    const owner = await host(loom)
    const prompt = runtime.hooks.get("prompt")!
    const context = runtime.hooks.get("context")!
    const content = "I prefer short summaries when working on staging deployments and include a private body suffix that must not be injected"
    await prompt({ sessionID: "one", prompt: { text: `remember that ${content}` } })
    const one = { sessionID: "one", system: [] as Array<{ type: string; text: string }> }
    await context(one)
    const { memories } = await owner.list("project")
    expect(memories).toHaveLength(1)
    const saved = memories[0]!
    expect(saved.content).toBe(content)
    expect(saved.title).toStartWith("I prefer short summaries")
    const raw = await readFile(join(projectStore(loom.directory), `${saved.createdAt.slice(0, 10)}.logfmt`), "utf8")
    expect(raw).toContain(`id=${saved.id}`)
    const index = one.system.map((part) => part.text).join("\n")
    expect(index).toContain("Relevant Memory Index:")
    expect(index).toContain(`id=${saved.id} title="${saved.title}" type=preference scope=project`)
    expect(index).not.toContain(decoy.id)
    expect(index).not.toContain("that must not be injected")
    expect(await runtime.list("global")).toEqual({ memories: [] })

    const other = { sessionID: "two", system: [] as Array<{ type: string; text: string }> }
    await context(other)
    expect(other.system).toEqual([])
  })

  test("registers the existing authenticated-host HTTP handler when available", async () => {
    const { plain } = fixture()
    const runtime = await host(plain)
    expect(runtime.fetch()).toBeDefined()
    expect(await runtime.list("project")).toEqual({ memories: [] })
    const withoutHttp = await host(plain, {}, false)
    expect(withoutHttp.fetch()).toBeUndefined()
  })
})
