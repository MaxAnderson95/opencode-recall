import { realpathSync } from "node:fs"
import { stat } from "node:fs/promises"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve as resolvePath, sep } from "node:path"
import { normalizeFingerprint } from "@opencode-recall/protocol"
import { Config, Context, Effect, Exit, Layer, Option, Schema } from "effect"

export const Hub = Schema.Struct({ url: Schema.String, token: Schema.String, certSha256: Schema.optionalKey(Schema.String) })
export interface Hub extends Schema.Schema.Type<typeof Hub> {}

const NonEmptyString = Schema.String.check(Schema.isNonEmpty())

/** The model `recall_summarize` generates with when a call names none, as OpenCode refers to it. */
export const SummaryModel = Schema.Struct({
  providerID: NonEmptyString,
  modelID: NonEmptyString,
  variant: Schema.optionalKey(NonEmptyString),
})
export interface SummaryModel extends Schema.Schema.Type<typeof SummaryModel> {}

/** Today's plugin's default: a cheap model at low reasoning. */
export const DEFAULT_SUMMARY_MODEL: SummaryModel = { providerID: "openai", modelID: "gpt-5.6-luna", variant: "low" }

// Other sections (`index`, from today's plugin) share the file. Hub values are checked only after the
// environment is applied, so a placeholder the environment overrides cannot invalidate the result.
const File = Schema.Struct({
  hub: Schema.optionalKey(
    Schema.Struct({
      url: Schema.optionalKey(Schema.Unknown),
      token: Schema.optionalKey(Schema.Unknown),
      certSha256: Schema.optionalKey(Schema.Unknown),
    }),
  ),
  summary: Schema.optionalKey(Schema.Struct({ model: Schema.optionalKey(Schema.Unknown) })),
  index: Schema.optionalKey(Schema.Struct({ excludeDirectories: Schema.optionalKey(Schema.Unknown) })),
})

/** `recall.json` could not be read, or its hub values or summary model are malformed. */
export class Invalid extends Schema.TaggedError<Invalid>()("PluginConfig.Invalid", { message: Schema.String }) {}

const invalid = (cause: unknown) => new Invalid({ message: cause instanceof Error ? cause.message : String(cause) })

const optional = (name: string) => Config.option(Config.String(name)).pipe(Config.map(Option.getOrUndefined))

/** The host-wide `recall.json` shared by every OpenCode process on this machine. */
export const filePath = optional("XDG_CONFIG_HOME").pipe(
  Config.map((configHome) => join(configHome ?? join(homedir(), ".config"), "opencode", "recall.json")),
)

/** A read of the decoded file. */
type Read = Effect.Effect<typeof File.Type, Invalid>

const isMissing = (e: unknown) => e instanceof Error && "code" in e && e.code === "ENOENT"

/** The file's text, or `undefined` when there is no file. */
const readText = (path: string) =>
  Effect.tryPromise({
    try: () =>
      Bun.file(path)
        .text()
        .catch((e) => (isMissing(e) ? undefined : Promise.reject(e))),
    catch: invalid,
  })

const parse = Effect.fnUntraced(function* (text: string | undefined) {
  const json = text === undefined ? {} : yield* Effect.try({ try: () => JSON.parse(text), catch: invalid })
  return yield* Schema.decodeUnknownEffect(File)(json).pipe(Effect.mapError(invalid))
})

const readFile = (path: string) => Effect.flatMap(readText(path), parse)

/** What identifies one version of the file: its mtime and size, or that it is missing. */
const stamp = (path: string) =>
  Effect.tryPromise({
    try: () =>
      stat(path).then(
        ({ mtimeMs, size }) => `${mtimeMs}:${size}`,
        (e) => (isMissing(e) ? "missing" : Promise.reject(e)),
      ),
    catch: invalid,
  })

/**
 * Reads and decodes the file at `path` again only when its stamp changes. Content that does not
 * decode is kept like content that does, since only an edit can change it; a failed read of the
 * file is not, since repairing it, such as with `chmod`, changes neither mtime nor size.
 */
const cachedRead = (path: string): Read => {
  let cached: { stamp: string; read: Exit.Exit<typeof File.Type, Invalid> } | undefined
  return Effect.gen(function* () {
    const current = yield* stamp(path)
    if (cached?.stamp !== current) {
      const text = yield* readText(path)
      cached = { stamp: current, read: yield* Effect.exit(parse(text)) }
    }
    return yield* cached.read
  })
}

/**
 * Resolve the hub address, token, and certificate pin: `OPENCODE_RECALL_HUB_URL`,
 * `OPENCODE_RECALL_TOKEN`, and `OPENCODE_RECALL_HUB_CERT_SHA256`, read through the current
 * `ConfigProvider`, win over `hub.url`, `hub.token`, and `hub.certSha256` in the file at `path`.
 * `None` while the address or token is missing or empty. A pin that is not a SHA-256 fingerprint,
 * or one set for an `http` address, is invalid rather than ignored, since ignoring it would send the
 * token without the protection it asked for.
 */
const resolve = Effect.fnUntraced(function* (path: string, read: Read) {
  const { hub } = yield* read
  const env = yield* Config.all({
    url: optional("OPENCODE_RECALL_HUB_URL"),
    token: optional("OPENCODE_RECALL_TOKEN"),
    certSha256: optional("OPENCODE_RECALL_HUB_CERT_SHA256"),
  }).pipe(Effect.mapError(invalid))
  const url = env.url || hub?.url
  const token = env.token || hub?.token
  const pin = env.certSha256 || hub?.certSha256
  const from = (variable: string, fromEnv: string | undefined, fromFile: unknown) => (fromEnv ? variable : fromFile ? path : "not set")
  const source = `hub.url: ${from("OPENCODE_RECALL_HUB_URL", env.url, hub?.url)}; hub.token: ${from("OPENCODE_RECALL_TOKEN", env.token, hub?.token)}`
  if (!url || !token) return { hub: Option.none<Hub>(), source }
  const decoded = yield* Schema.decodeUnknownEffect(Hub)({ url, token, ...(pin !== undefined && { certSha256: pin }) }).pipe(
    Effect.mapError(invalid),
  )
  if (decoded.certSha256 === undefined) return { hub: Option.some(decoded), source }
  const certSha256 = normalizeFingerprint(decoded.certSha256)
  if (!certSha256) return yield* invalid(`hub.certSha256 ${JSON.stringify(decoded.certSha256)} is not a SHA-256 fingerprint`)
  if (!decoded.url.startsWith("https://")) return yield* invalid(`hub.certSha256 is set, but hub.url ${decoded.url} is not https`)
  return {
    hub: Option.some({ ...decoded, certSha256 }),
    source: `${source}; hub.certSha256: ${from("OPENCODE_RECALL_HUB_CERT_SHA256", env.certSha256, hub?.certSha256)}`,
  }
})

export const load = Effect.fn("PluginConfig.load")(function* (path: string) {
  return (yield* resolve(path, readFile(path))).hub
})

/** Today's plugin's variant names, so a trailing one is not read as part of a slash-containing model id. */
const VARIANTS = ["minimal", "none", "low", "medium", "high", "xhigh", "max", "thinking", "default"]

/** `provider/model` or `provider/model/variant`; a model id may itself contain slashes. */
function parseModelSpec(spec: string): SummaryModel | undefined {
  const [providerID, ...rest] = spec.split("/").filter(Boolean)
  if (!providerID || !rest.length) return undefined
  const variant = rest.length > 1 ? rest.at(-1)! : ""
  if (VARIANTS.includes(variant)) return { providerID, modelID: rest.slice(0, -1).join("/"), variant }
  return { providerID, modelID: rest.join("/") }
}

/**
 * Resolve the default summary model: `OPENCODE_RECALL_SUMMARY_MODEL` as `provider/model[/variant]`
 * wins over `summary.model` in the file at `path`, and {@link DEFAULT_SUMMARY_MODEL} applies when
 * neither is set.
 */
export const loadSummaryModel = Effect.fn("PluginConfig.loadSummaryModel")(function* (path: string) {
  return yield* summaryModel(readFile(path))
})

const summaryModel = Effect.fnUntraced(function* (read: Read) {
  const env = yield* optional("OPENCODE_RECALL_SUMMARY_MODEL").pipe(Effect.mapError(invalid))
  if (env) {
    const parsed = parseModelSpec(env)
    if (!parsed) return yield* invalid(`OPENCODE_RECALL_SUMMARY_MODEL=${env} is not provider/model[/variant]`)
    return parsed
  }
  const { summary } = yield* read
  if (summary?.model === undefined) return DEFAULT_SUMMARY_MODEL
  return yield* Schema.decodeUnknownEffect(SummaryModel)(summary.model).pipe(Effect.mapError(invalid))
})

const expandRoot = (entry: string, home: string): string | undefined => {
  const trimmed = entry.trim()
  if (trimmed === "~") return home
  if (trimmed.startsWith(`~${sep}`)) return resolvePath(home, trimmed.slice(2))
  return isAbsolute(trimmed) ? resolvePath(trimmed) : undefined
}

/**
 * Resolve `index.excludeDirectories` in the file at `path` to absolute roots, expanding a leading
 * `~` to `home`. The file is the only source: every OpenCode process on the host reads it, so
 * which process uploads a session cannot change whether it is excluded. An entry that is not an
 * absolute or `~/` path fails the whole list rather than being skipped, since skipping it would
 * upload what it was meant to keep on the host.
 */
export const loadExcludeDirectories = Effect.fn("PluginConfig.loadExcludeDirectories")(function* (
  path: string,
  home: string = homedir(),
) {
  return yield* excludeDirectories(readFile(path), home)
})

const excludeDirectories = Effect.fnUntraced(function* (read: Read, home: string = homedir()) {
  const { index } = yield* read
  if (index?.excludeDirectories === undefined) return []
  const entries = yield* Schema.decodeUnknownEffect(Schema.Array(Schema.String))(index.excludeDirectories).pipe(
    Effect.mapError((e) => invalid(`index.excludeDirectories: ${e.message}`)),
  )
  const roots = new Set<string>()
  for (const entry of entries) {
    const root = expandRoot(entry, home)
    if (root === undefined)
      return yield* invalid(`index.excludeDirectories entry ${JSON.stringify(entry)} is not an absolute or ~/ path`)
    roots.add(root)
  }
  return [...roots]
})

/** `path` with its symlinks resolved; the parts that do not exist, such as a deleted project, are kept as written. */
function canonical(path: string): string {
  try {
    return realpathSync.native(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(canonical(parent), basename(path))
  }
}

/** macOS and Windows volumes ignore case by default, so there two spellings name one directory. */
const foldCase = (path: string) => (process.platform === "linux" ? path : path.toLowerCase())

/** Both names a directory is matched by: as written, and as the filesystem resolves it. */
const names = (path: string) => [...new Set([path, canonical(path)].map(foldCase))]

const contains = (root: string, directory: string) => {
  const inner = relative(root, directory)
  return inner === "" || (inner !== ".." && !inner.startsWith(`..${sep}`) && !isAbsolute(inner))
}

/**
 * A test of whether a directory is one of `roots` or inside one, under either name when a symlink
 * gives it two; a sibling sharing a prefix is not. Each directory is resolved once per test built,
 * so build one per pass over the sessions rather than keeping it.
 */
export function exclusions(roots: readonly string[]): (directory: string) => boolean {
  const excluded = roots.flatMap(names)
  const known = new Map<string, boolean>()
  return (directory) => {
    if (!excluded.length) return false
    let answer = known.get(directory)
    if (answer === undefined) {
      const candidates = names(resolvePath(directory))
      answer = excluded.some((root) => candidates.some((candidate) => contains(root, candidate)))
      known.set(directory, answer)
    }
    return answer
  }
}

export interface Interface {
  /** The host-wide config file, for `recall_status`. */
  readonly file: string
  /**
   * Resolved on every run against the environment as it is then and the file as it was last read.
   * Each run checks the file's mtime and size and reads and decodes it again only when either has
   * changed, so an edited file takes effect without restarting OpenCode.
   */
  readonly hub: Effect.Effect<Option.Option<Hub>, Invalid>
  /** Where the hub URL and token currently come from, for `recall_status`. Resolved as `hub` is. */
  readonly hubSource: Effect.Effect<string, Invalid>
  /** Resolved as `hub` is. */
  readonly summaryModel: Effect.Effect<SummaryModel, Invalid>
  /** The resolved `index.excludeDirectories` roots, from the file as `hub` reads it; see {@link loadExcludeDirectories}. */
  readonly excludeDirectories: Effect.Effect<readonly string[], Invalid>
}

export class Service extends Context.Service<Service, Interface>()("@opencode-recall/plugin/PluginConfig") {}

export const layer = (path: string) =>
  Layer.sync(Service, () => {
    const read = cachedRead(path)
    return Service.of({
      file: path,
      hub: Effect.map(resolve(path, read), (r) => r.hub),
      hubSource: Effect.map(resolve(path, read), (r) => r.source),
      summaryModel: summaryModel(read),
      excludeDirectories: excludeDirectories(read),
    })
  })

export * as PluginConfig from "./config.ts"
