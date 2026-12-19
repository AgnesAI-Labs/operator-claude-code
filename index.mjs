/* Operator Memory for AGH — durable project memory rendered for agents.
 *
 * Upstream shipped a Claude Code hook bundle: `register.ts` subscribed to
 * `session.start`, `prompt.compose` and `agent.spawn`, ran `operator-helper
 * preamble` once per process and injected the returned Markdown into the main
 * system prompt and into every non-fork subagent task prompt. The two slash
 * commands (`/operator:project-init`, `/operator:user-init`) were bundled skills.
 *
 * AGH has no `prompt.compose` hook that rewrites the system prompt, so the same
 * memory payload is exposed on the surfaces the host actually offers:
 *
 *   - `tools`: `operator_memory_preamble` renders the Operator preamble for a
 *     project. When the optional `operator-helper` CLI is installed it runs the
 *     very same `operator-helper preamble` subprocess and caches the bytes per
 *     process, like upstream. When the CLI is absent (the common case for a
 *     host that only installed this plugin) it renders the same partitions
 *     itself straight from the on-disk Operator Memory Markdown
 *     (`.operator/`, `.operator-shared/` and `~/.operator/user`), so the tool
 *     always returns usable content instead of a hard failure.
 *   - `tools`: `operator_memory_status` reports helper availability and which
 *     memory partitions/files are present, so setup problems are diagnosable.
 *   - `skills`: the bundled `project-init` and `user-init` skills, registered
 *     from their SKILL.md bodies.
 *
 * No host gap is involved: the helper is an external npm CLI, not an AGH
 * capability. Memory is plain Markdown maintained by the agent, so reading it
 * directly is a faithful, dependency-free rendering of the same payload.
 */

import { execFile } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = dirname(fileURLToPath(import.meta.url))
const Kind = Symbol.for('TypeBox.Kind')

const str = (options = {}) => ({ [Kind]: 'String', type: 'string', ...options })
const obj = (properties, required = []) => ({
  [Kind]: 'Object',
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})

const TEXT = (text) => ({ content: [{ type: 'text', text }] })
const FAIL = (text) => ({ content: [{ type: 'text', text }], isError: true })

const TIMEOUT_MS = 20_000
const MAX_FILE_BYTES = 32 * 1024
const MAX_TOTAL_BYTES = 96 * 1024

/**
 * Locate `operator-helper` on PATH without spawning anything. The helper is an
 * optional global CLI; when it is absent the plugin renders memory itself, so
 * there is no reason to attempt (and fail) a spawn in the common case.
 */
function findHelper() {
  const names =
    process.platform === 'win32'
      ? ['operator-helper.cmd', 'operator-helper.exe', 'operator-helper']
      : ['operator-helper']
  for (const dir of String(process.env.PATH ?? '').split(process.platform === 'win32' ? ';' : ':')) {
    if (!dir) continue
    for (const name of names) {
      const abs = join(dir, name)
      try {
        if (existsSync(abs)) return abs
      } catch {
        // ignore unreadable PATH entries
      }
    }
  }
  return null
}

/** Run the optional helper CLI; never throws, always resolves to a shaped result. */
function runHelper(args, cwd) {
  const bin = findHelper()
  if (bin === null) {
    return Promise.resolve({
      exitCode: 127,
      stdout: '',
      stderr: '',
      failure: 'operator-helper not found on PATH',
    })
  }
  return new Promise((resolvePromise) => {
    let settled = false
    const done = (value) => {
      if (!settled) {
        settled = true
        resolvePromise(value)
      }
    }
    let child
    try {
      child = execFile(
        'operator-helper',
        args,
        { cwd, timeout: TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
        (error, stdout, stderr) => {
          done({
            exitCode: error ? (typeof error.code === 'number' ? error.code : 127) : 0,
            stdout: String(stdout ?? ''),
            stderr: String(stderr ?? ''),
            failure: error ? error.message : null,
          })
        },
      )
    } catch (error) {
      done({ exitCode: 127, stdout: '', stderr: '', failure: String(error && error.message) })
      return
    }
    if (child && typeof child.on === 'function') {
      child.on('error', (error) => {
        done({ exitCode: 127, stdout: '', stderr: '', failure: String(error && error.message) })
      })
    }
  })
}

/** Upstream rendered memory once per process and kept the bytes; do the same. */
const preambleCache = new Map()

/* ------------------------------------------------------------------ */
/* Local Operator Memory reader (works without the helper CLI).        */
/* ------------------------------------------------------------------ */

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.cache'])

function listMarkdown(root, depth, out) {
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isSymbolicLink()) continue
    const abs = join(root, entry.name)
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name) || depth <= 1) continue
      listMarkdown(abs, depth - 1, out)
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(abs)
    }
  }
}

function readCapped(abs) {
  try {
    const raw = readFileSync(abs, 'utf8')
    if (raw.length <= MAX_FILE_BYTES) return raw.trim()
    return `${raw.slice(0, MAX_FILE_BYTES).trimEnd()}\n\n[truncated at ${MAX_FILE_BYTES} bytes]`
  } catch {
    return null
  }
}

/** Collect one partition's Markdown, index/catalog first, then the rest. */
function readPartition(root, label, budget) {
  if (!root || !existsSync(root)) return { label, root, exists: false, files: [] }
  const all = []
  listMarkdown(root, 3, all)
  const rank = (abs) => {
    const rel = relative(root, abs).split('\\').join('/').toLowerCase()
    if (rel === 'index/index.md') return 0
    if (rel === 'catalog.md') return 1
    return 2
  }
  all.sort((a, b) => rank(a) - rank(b) || a.localeCompare(b))
  const files = []
  for (const abs of all) {
    if (budget.left <= 0) break
    const text = readCapped(abs)
    if (!text) continue
    const clipped = text.slice(0, budget.left)
    files.push({ path: relative(root, abs).split('\\').join('/'), text: clipped })
    budget.left -= clipped.length
  }
  return { label, root, exists: true, files }
}

function userPartitionRoot() {
  try {
    return join(homedir(), '.operator', 'user')
  } catch {
    return ''
  }
}

/** Render an Operator preamble from the on-disk Markdown partitions. */
function renderLocalPreamble(cwd) {
  const budget = { left: MAX_TOTAL_BYTES }
  const partitions = [
    readPartition(join(cwd, '.operator'), 'Private Project Brain (.operator)', budget),
    readPartition(join(cwd, '.operator-shared'), 'Shared Project Brain (.operator-shared)', budget),
    readPartition(userPartitionRoot(), 'User Partition (~/.operator/user)', budget),
  ]

  const sections = [
    [
      '# Operator Memory preamble',
      '',
      'You are working with Operator Memory: durable project and user context kept as readable Markdown.',
      'Consult the memory below before planning, and update it through the `project-init` and `user-init` skills when it is stale.',
    ].join('\n'),
  ]
  const missing = []
  for (const partition of partitions) {
    if (!partition.exists) {
      missing.push(`- ${partition.label}: not initialized (${partition.root || 'unavailable'})`)
      continue
    }
    if (partition.files.length === 0) {
      missing.push(`- ${partition.label}: initialized but empty (${partition.root})`)
      continue
    }
    const body = partition.files.map((file) => `### ${file.path}\n\n${file.text}`).join('\n\n')
    sections.push(`## ${partition.label}\n\n${body}`)
  }

  if (sections.length === 1) {
    sections.push(
      [
        '## Status',
        '',
        `No Operator Memory partitions were found for ${cwd}, so there is no project or user memory to load yet.`,
        'If the user asks for substantial work on this project, offer to initialize Operator Memory with the `project-init` skill; use `user-init` only when cross-project user memory is actually wanted.',
        '',
        'Partitions checked:',
        ...missing,
      ].join('\n'),
    )
  } else if (missing.length > 0) {
    sections.push(['## Not initialized', '', ...missing].join('\n'))
  }

  return sections.join('\n\n')
}

function hasLocalMemory(cwd) {
  return existsSync(join(cwd, '.operator')) || existsSync(join(cwd, '.operator-shared'))
}

async function renderPreamble(cwd) {
  if (preambleCache.has(cwd)) return preambleCache.get(cwd)

  const value = { note: null, text: renderLocalPreamble(cwd) }

  // Prefer the canonical helper output when the CLI is installed.
  const helper = await runHelper(['preamble'], cwd)
  if (helper.exitCode === 0 && helper.stdout.trim() !== '') {
    value.text = helper.stdout
  } else if (hasLocalMemory(cwd)) {
    value.note = 'rendered from .operator Markdown because operator-helper was unavailable'
  }

  preambleCache.set(cwd, value)
  return value
}

/* ------------------------------------------------------------------ */
/* Skills                                                              */
/* ------------------------------------------------------------------ */

/** Split a bundled SKILL.md into frontmatter fields and body. */
function readSkill(relPath) {
  const raw = readFileSync(join(ROOT, relPath), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const nameMatch = raw.match(/^---\n([\s\S]*?)\n---\n?/)
  let name = relPath.split('/').slice(-2)[0]
  let description = ''
  let body = raw
  if (nameMatch) {
    const fm = nameMatch[1]
    const nameLine = fm.match(/^name:\s*(.+)$/m)
    const descLine = fm.match(/^description:\s*(.+)$/m)
    if (nameLine) name = nameLine[1].trim().replace(/^["']|["']$/g, '')
    if (descLine) description = descLine[1].trim().replace(/^["']|["']$/g, '')
    body = raw.slice(nameMatch[0].length)
  }
  return { name, description, body: body.trim() }
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export function apply(ctx) {
  ctx.tools.register({
    name: 'operator_memory_preamble',
    description:
      'Render the Operator Memory preamble for a project: project and user memory kept as readable Markdown under .operator/ and .operator-shared/. Uses `operator-helper preamble` when that CLI is installed and otherwise renders the same partitions directly from disk. The result is cached once per working directory per process.',
    parameters: obj({
      cwd: str({ description: 'Absolute project directory; defaults to the session working directory.' }),
    }),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
    },
    async execute(args, exec) {
      try {
        const requested = typeof args?.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd.trim() : null
        const base = requested ?? (typeof exec?.cwd === 'string' && exec.cwd !== '' ? exec.cwd : process.cwd())
        const cwd = resolve(base)
        const rendered = await renderPreamble(cwd)
        const text =
          rendered.note === null
            ? rendered.text
            : `${rendered.text}\n\n<!-- Operator Memory: ${rendered.note} -->`
        return TEXT(text.trim() === '' ? 'Operator Memory preamble is empty for this project.' : text)
      } catch (error) {
        return FAIL(`Operator Memory preamble failed: ${(error && error.message) || String(error)}`)
      }
    },
  })

  ctx.tools.register({
    name: 'operator_memory_status',
    description:
      'Report Operator Memory readiness for a project: whether the optional `operator-helper` CLI is installed, and which memory partitions and Markdown files exist.',
    parameters: obj({
      cwd: str({ description: 'Absolute project directory; defaults to the session working directory.' }),
    }),
    meta: {
      isReadOnly: true,
      isDestructive: false,
      isConcurrencySafe: true,
      isOpenWorld: false,
    },
    async execute(args, exec) {
      try {
        const requested = typeof args?.cwd === 'string' && args.cwd.trim() !== '' ? args.cwd.trim() : null
        const cwd = resolve(requested ?? (typeof exec?.cwd === 'string' && exec.cwd !== '' ? exec.cwd : process.cwd()))

        const helper = await runHelper(['version'], cwd)
        const helperLine =
          helper.exitCode === 0
            ? `operator-helper: installed (${helper.stdout.trim() || 'version output empty'})`
            : 'operator-helper: not installed; memory is rendered directly from the on-disk Markdown partitions'

        const lines = ['# Operator Memory status', '', `project: ${cwd}`, helperLine, '']
        for (const [root, label] of [
          [join(cwd, '.operator'), 'private (.operator)'],
          [join(cwd, '.operator-shared'), 'shared (.operator-shared)'],
          [userPartitionRoot(), 'user (~/.operator/user)'],
        ]) {
          const files = []
          const exists = Boolean(root) && existsSync(root)
          if (exists) listMarkdown(root, 3, files)
          lines.push(`${label}: ${exists ? `${files.length} markdown file(s)` : 'not initialized'}`)
          for (const abs of files.slice(0, 10)) {
            lines.push(`  - ${relative(root, abs).split('\\').join('/')}`)
          }
        }
        return TEXT(lines.join('\n'))
      } catch (error) {
        return FAIL(`Operator Memory status failed: ${(error && error.message) || String(error)}`)
      }
    },
  })

  for (const relPath of ['skills/project-init/SKILL.md', 'skills/user-init/SKILL.md']) {
    const skill = readSkill(relPath)
    ctx.skills.register({ name: skill.name, description: skill.description, body: skill.body })
  }
}

/**
 * Named plugin export. AGH loads `agnes.plugins[0].export` and calls
 * `plugin.apply(ctx)` on it, so the export must be an object carrying an
 * `apply` method rather than a bare function.
 */
export const main = { apply }
