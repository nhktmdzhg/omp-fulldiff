/**
 * omp-fulldiff — oh-my-pi extension: full-diff approval screen for edit/write
 * and per-segment bash approval.
 *
 * Edit/write: intercept `tool_call` BEFORE the native approval gate, open a
 * custom overlay that shows the FULL diff (j/k scrolling), and let the user
 * approve or deny. The diff is produced with omp's native Rust edit engine
 * (EditSession preview — in-memory, never writes) so it matches exactly what
 * omp would apply for every EditMode (replace / patch / apply_patch /
 * hashline / sloppy). Requires `tools.approval.edit/write: allow`.
 *
 * Bash: omp's native `allow` patterns never apply to compound commands (shell
 * control like `|`, `||`, `&&`), so `grep "hello" | head -n 5` prompts even
 * when both sides match `tools.bash.patterns`. With `tools.approval.bash:
 * allow`, this extension gates the call instead: if EVERY segment is covered
 * by an `allow` pattern the command runs without prompting; otherwise the
 * native-style select prompt appears. `deny`/`prompt` rules and omp's
 * critical patterns are left to the native gate so they keep their original
 * behavior and UI.
 */
import * as os from 'node:os';
import {
  CRITICAL_BASH_PATTERNS,
  type ExtensionAPI,
} from '@oh-my-pi/pi-coding-agent';
import { wrapDiffRow } from '@oh-my-pi/pi-tui/text/diff';
import { lookup } from '@oh-my-pi/pi-coding-agent/config/registry';
import {
  EditSession,
  EditStore,
  diffWords,
  editDiffString,
  type EditFilePreview,
  type EditPolicy,
} from '@oh-my-pi/pi-natives';
import {
  extractFlatShellCommandSegments,
  tokenizeShellSegments,
} from '@oh-my-pi/pi-coding-agent/tools/shell-tokenize';
import { decodeInput } from '@oh-my-pi/pi-tui/driver/input/decoder';
import { replaceTabs, truncate } from '@oh-my-pi/pi-tui/text/width';
import {
  classifyBashApproval,
  hasRedirectOperator,
  parseBashPatternRules,
} from './bash-approval';
import { buildRawArgsView, isInternalUrl, resolveFilePath } from './diff-builder';

/** Number of diff lines shown in the overlay window (terminal height is unknown at render). */
const BODY_ROWS = 24;

/** Serialize modal UI (`custom()`/`select()` are one-at-a-time). */
let gate: Promise<unknown> = Promise.resolve();

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const run = gate.then(fn);
  gate = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** Truncate a command for the approval prompt, mirroring omp's truncateForPrompt. */
function truncateCommand(command: string, maxChars = 2000): string {
  if (command.length <= maxChars) return command;
  const omitted = command.length - maxChars;
  return `${command.slice(0, maxChars)}[…${omitted}ch elided…]`;
}

interface BashCallContext {
  hasUI: boolean;
  select: (title: string, options: string[]) => Promise<string | undefined>;
  /** Reads bash.patterns; undefined when the settings API is unavailable. */
  getPatterns: () => unknown;
}

/**
 * Gate a bash tool call:
 * - deny/prompt rules or omp critical patterns → return undefined (the native
 *   gate rejects or prompts with its original UI);
 * - every segment covered by an allow pattern → return undefined (auto-run);
 * - otherwise → show the native-style select prompt; approve runs, deny blocks.
 * Returns a `tool_call` handler result (undefined = let the tool proceed).
 */
async function gateBashCommand(
  command: string,
  ui: BashCallContext,
): Promise<{ block: true; reason: string } | undefined> {
  const patterns = ui.getPatterns();
  if (patterns === undefined) {
    // Settings API unavailable in this runtime - leave the native gate in charge.
    return undefined;
  }
  const rules = parseBashPatternRules(patterns);
  const segments = extractFlatShellCommandSegments(command).map((s) => s.text);
  const tokenizedSegments = tokenizeShellSegments(command).map((s) =>
    s.join(' '),
  );
  let classification = classifyBashApproval(
    command,
    rules,
    segments,
    tokenizedSegments,
  );

  if (
    hasRedirectOperator(command) &&
    classification.kind !== 'deny' &&
    classification.kind !== 'prompt'
  ) {
    // `<`/`>` redirects can't be auto-allowed. The native gate under
    // `bash: allow` auto-runs any command an allow rule can't vouch for (an
    // allow rule never vouches for shell control), so delegating would let
    // `cat > out` write files. Downgrade to ask so the extension prompts.
    // deny/prompt rules are still delegated to the native gate below.
    classification = { kind: 'ask', denyRules: [], promptRules: [] };
  }

  if (classification.kind === 'deny' || classification.kind === 'prompt') {
    // Native gate handles these with its own message/UI.
    return undefined;
  }
  if (CRITICAL_BASH_PATTERNS.some((pattern) => pattern.test(command))) {
    // Native gate prompts for safety-critical commands — avoid a double prompt.
    return undefined;
  }
  if (classification.kind === 'allow') {
    return undefined; // every segment covered → run without prompting
  }

  // "ask": some segment is not covered by an allow pattern.
  if (!ui.hasUI) {
    return {
      block: true,
      reason: 'Bash command requires approval but no interactive UI available',
    };
  }
  const approved = await enqueue(async () => {
    const choice = await ui.select(
      `Allow tool: bash\nCommand: ${truncateCommand(command)}`,
      ['Approve', 'Deny'],
    );
    return choice === 'Approve';
  });
  if (!approved) {
    return { block: true, reason: 'Denied by user' };
  }
  return undefined;
}

interface ReviewPayload {
  title: string;
  diff: string;
  /** Real file path used for context-line syntax highlighting (diff payloads only). */
  filePath?: string;
}

// omp 19.6 sloppy / historical-sloppy / apply_patch dialect, from edit-input-paths.ts.
// Only the first section header selects the dialect; later markers can be literal source.
const COLON_START =
  /^(?:[ \t]*\r?\n)*@@:(?:begin(?=\r?\n|$)|open(?= |\r?\n|$))/;
const STARRED_START =
  /^(?:[ \t]*\r?\n)*(?:\*{3}[ \t]+Begin Patch[ \t]*\r?\n(?:[ \t]*\r?\n)*)?\*{3}[ \t]+(Edit|Add|Update|Delete)[ \t]+File:/i;

/**
 * Guess the EditMode from the payload shape, matching omp's per-mode schemas.
 * `replace` is the fallback (path + old_string/new_string, or path + content).
 */
function detectEditMode(input: Record<string, unknown>): string {
  const raw = typeof input.input === 'string' ? input.input : '';
  if (COLON_START.test(raw)) return 'sloppy';
  const starred = STARRED_START.exec(raw);
  if (starred) {
    return starred[1]!.toLowerCase() === 'edit' ? 'sloppy' : 'apply_patch';
  }
  if (raw.trimStart().startsWith('[')) return 'hashline';
  if (Array.isArray(input.edits)) return 'patch';
  return 'replace';
}

function decodeEditPath(raw: string): string {
  const trimmed = raw.replace(/\s+all$/i, '').trim();
  if (!trimmed.startsWith('"')) return trimmed;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return typeof parsed === 'string' ? parsed : '';
  } catch {
    return '';
  }
}

/** Every target path an edit/write payload declares (replace path, `@@:open`, `*** Edit File:`, apply_patch). */
function editTargetPaths(input: Record<string, unknown>): string[] {
  const direct = typeof input.path === 'string' ? input.path : '';
  if (direct.length > 0) return [direct];
  const raw = typeof input.input === 'string' ? input.input : '';
  if (raw.length === 0) return [];
  const paths: string[] = [];
  for (const line of raw.split('\n')) {
    const row = line.replace(/\r$/, '');
    if (row.startsWith('@@:end')) break;
    let header: string | undefined;
    if (row.startsWith('@@:open ')) {
      const rest = row.slice(8).trim();
      if (!/(?:^|\s)all$/i.test(rest)) header = rest;
    } else {
      const historical = /^\*{3}[ \t]+Edit[ \t]+File:[ \t]*(.+)$/i.exec(row);
      const patch = /^\*\*\* (?:(?:Add|Update|Delete) File:|Move to:) (.+)$/.exec(row);
      if (historical) header = historical[1]!;
      else if (patch) header = patch[1]!;
    }
    if (header === undefined) continue;
    const path = decodeEditPath(header);
    if (path.length > 0) paths.push(path);
  }
  return paths;
}

/** Fuzzy knobs the native edit tool would use for this session. */
function readEditFuzzy(scope: unknown): {
  allowFuzzy: boolean;
  fuzzyThreshold: number;
} {
  try {
    const allowed = lookup('edit.fuzzyMatch')?.get(scope as never);
    const threshold = lookup('edit.fuzzyThreshold')?.get(scope as never);
    return {
      allowFuzzy: typeof allowed === 'boolean' ? allowed : true,
      fuzzyThreshold:
        typeof threshold === 'number' && Number.isFinite(threshold)
          ? threshold
          : 0.95,
    };
  } catch {
    return { allowFuzzy: true, fuzzyThreshold: 0.95 };
  }
}

/** `true` = old_string appears verbatim; `false` = the preview used a fuzzy match. */
async function isExactEditMatch(
  input: Record<string, unknown>,
  cwd: string,
): Promise<boolean | undefined> {
  const path = typeof input.path === 'string' ? input.path : '';
  const oldString =
    typeof input.old_string === 'string' ? input.old_string : undefined;
  if (path.length === 0 || oldString === undefined || isInternalUrl(path)) {
    return undefined;
  }
  try {
    const text = await Bun.file(resolveFilePath(path, cwd)).text();
    if (text.includes(oldString)) return true;
    // CRLF vs LF differences still count as an exact (non-fuzzy) match.
    return text
      .replace(/\r\n/g, '\n')
      .includes(oldString.replace(/\r\n/g, '\n'));
  } catch {
    return undefined;
  }
}

/**
 * Preview an `edit` payload with omp's native Rust edit engine — same
 * pipeline omp's streaming preview uses. In-memory only (never writes);
 * returns the numbered unified diff per file. Used for every EditMode, so no
 * per-mode TS parsing is needed (omp 18 removed those helpers).
 */
async function editPreview(
  input: Record<string, unknown>,
  cwd: string,
  settingsScope: unknown,
): Promise<ReviewPayload> {
  const store = new EditStore();
  // A non-verbatim old_string means the preview applied a fuzzy (<100%) match;
  // surface that in the overlay title so the user knows.
  const exactMatch = await isExactEditMatch(input, cwd);
  const fuzzyNote = exactMatch === false ? ' · ⚠ fuzzy match <100%' : '';
  // Mirror the native tool's fuzzy policy so a fuzzy (non-exact) match still
  // previews the same diff omp would apply. Seen-lines stays off: the preview
  // has no read provenance and must not reject otherwise-valid edits.
  const fuzzy = readEditFuzzy(settingsScope);
  const policy: EditPolicy = {
    cwd,
    mode: detectEditMode(input),
    allowFuzzy: fuzzy.allowFuzzy,
    fuzzyThreshold: fuzzy.fuzzyThreshold,
    enforceSeenLines: false,
    blockAutoGenerated: false,
    // 0 = no per-line display cap: hashline anchors are never rejected as wide.
    maxColumns: 0,
    planActive: false,
    // omp 18.6 EditPolicy: internal-url routing fields.
    urlSchemes: [],
    urlAliasSchemes: [],
    planWritableRoots: [],
    homeDir: os.homedir(),
    rawInput: false,
  };
  let session: EditSession | null = null;
  let files: EditFilePreview[] = [];
  try {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => resolve(), 150);
      session = new EditSession(store, policy, (_error, batch) => {
        if (!batch.streaming) {
          files = batch.files;
          clearTimeout(timer);
          resolve();
        }
      });
      session.setArgsJson(JSON.stringify(input));
      session.finish();
    });
  } catch (error) {
    // Native preview unavailable/changed - never block the tool call.
    return {
      title: `edit (no preview)${fuzzyNote}`,
      diff: buildRawArgsView(
        `preview failed: ${error instanceof Error ? error.message : String(error)}`,
        input,
      ),
    };
  } finally {
    session?.close();
  }

  const withDiff = files.filter((f) => f.diff);
  if (withDiff.length > 0) {
    return {
      title: `edit ${withDiff.map((f) => f.path).join(', ')}${fuzzyNote}`,
      diff: withDiff.map((f) => f.diff ?? '').join('\n'),
      filePath: withDiff.length === 1 ? withDiff[0].path : undefined,
    };
  }
  const failed = files.find((f) => f.error);
  return {
    title: `edit (no preview)${fuzzyNote}`,
    diff: buildRawArgsView(
      failed ? `⚠ ${failed.error}` : 'preview unavailable — showing raw arguments',
      input,
    ),
  };
}

/** Preview a `write` payload: diff the existing file against the new content. */
async function writePreview(
  input: Record<string, unknown>,
  cwd: string,
): Promise<ReviewPayload> {
  const path = typeof input.path === 'string' ? input.path : '';
  const title = `write ${path || '(no path)'}`;

  if (isInternalUrl(path)) {
    return {
      title,
      diff: buildRawArgsView(
        'Internal device write — no file diff available',
        input,
      ),
    };
  }
  const content = input.content;
  if (typeof content !== 'string') {
    return {
      title,
      diff: buildRawArgsView('Non-replace edit mode — showing raw arguments', input),
    };
  }

  const absPath = resolveFilePath(path, cwd);
  let oldText = '';
  try {
    oldText = await Bun.file(absPath).text();
  } catch {
    oldText = ''; // new file
  }
  return {
    title,
    diff: editDiffString(oldText, content, path).diff,
    filePath: path,
  };
}

/** Theme-aware coloring that degrades gracefully when a color name is missing. */
function fg(
  theme: unknown,
  color: string,
  text: string,
  fallback: string,
): string {
  const t = theme as { fg?: (c: string, s: string) => string };
  try {
    if (typeof t?.fg === 'function') {
      const out = t.fg(color, text);
      if (typeof out === 'string') return out;
    }
  } catch {
    // fall through
  }
  try {
    return (t?.fg as (c: string, s: string) => string)(fallback, text);
  } catch {
    return text;
  }
}

/** `+12|text` / `-12|text` / ` 12|text` rows of omp's compact diff. */
const REVIEW_DIFF_ROW = /^([+\- ])(\s*\d*)\|(.*)$/s;

/**
 * Draw omp's compact diff so that ONLY the changed words carry the red/green
 * row color; unchanged text stays plain. omp's own renderer colors the whole
 * line and marks changed words with inverse, which is hard to read when just a
 * tail word changed.
 */
function renderReviewDiff(text: string, theme: unknown): string[] {
  const t = theme as {
    fg: (color: string, text: string) => string;
    style: (tokens: string, text: string) => string;
  };
  type Row = { marker: '+' | '-' | ' ' | null; number: string; content: string };
  const rows: Row[] = text.split('\n').map((line) => {
    const match = REVIEW_DIFF_ROW.exec(line);
    if (!match) return { marker: null, number: '', content: line };
    return {
      marker: match[1] as '+' | '-' | ' ',
      number: (match[2] ?? '').trim(),
      content: match[3] ?? '',
    };
  });
  let numberWidth = 3;
  for (const row of rows) {
    if (row.marker !== null) numberWidth = Math.max(numberWidth, row.number.length);
  }
  const gutter = (marker: '+' | '-' | ' ', number: string, content: string): string => {
    const label =
      marker.trim() !== '' && number !== '' ? `${marker}${number}` : number || marker.trim();
    return `${t.fg('dim', label.padStart(numberWidth + 1))}${t.fg('dim', '│')}${content}`;
  };

  const out: string[] = [];
  for (let i = 0; i < rows.length; ) {
    const row = rows[i]!;
    if (row.marker === null) {
      out.push(t.fg('toolDiffContext', row.content));
      i++;
      continue;
    }
    if (row.marker === ' ') {
      out.push(t.fg('toolDiffContext', gutter(' ', row.number, row.content)));
      i++;
      continue;
    }
    const removed: Row[] = [];
    while (i < rows.length && rows[i]!.marker === '-') removed.push(rows[i++]!);
    const added: Row[] = [];
    while (i < rows.length && rows[i]!.marker === '+') added.push(rows[i++]!);
    if (removed.length === 1 && added.length === 1) {
      const oldParts: string[] = [];
      const newParts: string[] = [];
      for (const part of diffWords(removed[0]!.content, added[0]!.content)) {
        if (part.removed) {
          oldParts.push(t.fg('toolDiffRemoved', part.value));
        } else if (part.added) {
          newParts.push(t.fg('toolDiffAdded', part.value));
        } else {
          oldParts.push(part.value);
          newParts.push(part.value);
        }
      }
      out.push(gutter('-', removed[0]!.number, oldParts.join('')));
      out.push(gutter('+', added[0]!.number, newParts.join('')));
      continue;
    }
    for (const line of removed) {
      out.push(t.fg('toolDiffRemoved', gutter('-', line.number, line.content)));
    }
    for (const line of added) {
      out.push(t.fg('toolDiffAdded', gutter('+', line.number, line.content)));
    }
  }
  return out;
}

/** First key event of a raw input chunk (kitty protocol first, then legacy). */
function decodeFirstKey(data: string): { id: string } | undefined {
  for (const kitty of [true, false]) {
    const hit = decodeInput(data, { kitty }).find(
      (event) => event.type === 'key' && event.key.kind !== 'release',
    );
    if (hit !== undefined && hit.type === 'key') return hit.key;
  }
  return undefined;
}

/** Full-diff review overlay rows: scrollable diff body + approve/deny keys. */
function createDiffReview(
  header: string,
  body: string[],
  theme: unknown,
  done: (ok: boolean) => void,
): { render(width: number): string[]; handleInput(data: string): void } {
  let scroll = 0;
  // Rebuilt each render: long lines WRAP (diff rows keep their gutter) so no
  // content is cut off horizontally; scrolling counts the wrapped rows.
  let rows: string[] = body;
  const maxScroll = (): number => Math.max(0, rows.length - BODY_ROWS);

  const render = (width: number): string[] => {
    const w = Math.max(1, width);
    const wrapped: string[] = [];
    for (const line of body) wrapped.push(...wrapDiffRow(line, w));
    rows = wrapped;
    if (scroll > maxScroll()) scroll = maxScroll();
    const start = scroll;
    const end = Math.min(rows.length, start + BODY_ROWS);
    const lines: string[] = [
      fg(theme, 'accent', truncate(replaceTabs(header), w), 'accent'),
      fg(
        theme,
        'dim',
        truncate(
          replaceTabs(
            'j/k ↑↓ scroll · pgup/pgdn · g/G top/bottom · y/Enter approve · n/Esc deny',
          ),
          w,
        ),
        'dim',
      ),
    ];
    for (let i = start; i < end; i++) lines.push(rows[i]);
    if (end < rows.length) {
      lines.push(
        fg(
          theme,
          'dim',
          truncate(
            replaceTabs(`… ${rows.length - end} more lines (j to scroll)`),
            w,
          ),
          'dim',
        ),
      );
    }
    return lines;
  };

  // Draws are driven by the host: it re-renders after every handleInput.
  const handleInput = (data: string): void => {
    const key = decodeFirstKey(data);
    if (key === undefined) return;
    switch (key.id) {
      case 'escape':
      case 'n':
        done(false);
        return;
      case 'y':
      case 'enter':
      case 'return':
        done(true);
        return;
      case 'j':
      case 'down':
        scroll = Math.min(scroll + 1, maxScroll());
        return;
      case 'k':
      case 'up':
        scroll = Math.max(0, scroll - 1);
        return;
      case 'pageDown':
        scroll = Math.min(scroll + BODY_ROWS, maxScroll());
        return;
      case 'pageUp':
        scroll = Math.max(0, scroll - BODY_ROWS);
        return;
      case 'home':
      case 'g':
        scroll = 0;
        return;
      case 'end':
      case 'shift+g':
        scroll = maxScroll();
        return;
      default:
        return;
    }
  };

  return { render, handleInput };
}

export default function extension(pi: ExtensionAPI): void {
  pi.on('tool_call', async (event, ctx) => {
    if (event.toolName === 'eval') {
      if (!ctx.hasUI) return; // headless: let the native gate handle it
      const input = (event.input ?? {}) as Record<string, unknown>;
      const code = typeof input.code === 'string' ? input.code : '';
      const language = input.language === 'js' ? 'javascript' : 'python';
      const title =
        typeof input.title === 'string' && input.title.length > 0
          ? ` · ${input.title}`
          : '';
      const ok = await enqueue(
        () =>
          ctx.ui.custom<boolean>(
            (_ui, theme, _keybindings, done) =>
              createDiffReview(
                `eval · ${language}${title}`,
                code.length > 0 ? code.split('\n') : ['(empty cell)'],
                theme,
                done,
              ),
            { overlay: true },
          ),
      );
      if (ok === false) {
        return { block: true, reason: 'Denied by user' };
      }
      return;
    }

    if (event.toolName === 'bash') {
      const input = (event.input ?? {}) as Record<string, unknown>;
      const command = typeof input.command === 'string' ? input.command : '';
      if (command.length === 0) return; // let the native tool report the error
      // omp 18.3+ replaced `settings.get(id)` with typed registry handles:
      // resolve by id, then read through the host-provided settings scope.
      const bashPatterns = lookup('bash.patterns');
      return gateBashCommand(command, {
        hasUI: ctx.hasUI,
        select: (title, options) => ctx.ui.select(title, options),
        getPatterns: () => {
          try {
            return bashPatterns ? bashPatterns.get(pi.pi.settings) : undefined;
          } catch {
            return undefined;
          }
        },
      });
    }

    if (event.toolName !== 'edit' && event.toolName !== 'write') return;
    if (!ctx.hasUI) return; // headless/RPC: same as `allow` policy — no review

    const input = (event.input ?? {}) as Record<string, unknown>;
    const cwd = (
      typeof ctx.cwd === 'string' ? ctx.cwd : process.cwd()
    ) as string;

    // Plan/artifact writes (`local://` sandbox) have no file diff to review and
    // must never be blocked by a missing preview — accept them as-is when every
    // target the payload declares lives under `local://`.
    const targets = editTargetPaths(input);
    if (targets.length > 0 && targets.every((p) => p.startsWith('local://'))) {
      return;
    }

    const ok = await enqueue(async (): Promise<boolean> => {
      const payload =
        event.toolName === 'edit'
          ? await editPreview(input, cwd, pi.pi.settings)
          : await writePreview(input, cwd);
      try {
        return await ctx.ui.custom<boolean>(
          (ui, theme, _keybindings, done) => {
            try {
              // Changed words only: red for removed, green for added.
              const colored = renderReviewDiff(payload.diff, theme);
              return createDiffReview(payload.title, colored, theme, done);
            } catch {
              done(false);
              return undefined;
            }
          },
          { overlay: true },
        );
      } catch {
        // UI failed to open (non-interactive mode); already guarded by hasUI.
        return false;
      }
    });
    if (ok === false) {
      return { block: true, reason: 'Denied by user' };
    }
    // approve: return nothing → tool runs with the original input
  });
}
