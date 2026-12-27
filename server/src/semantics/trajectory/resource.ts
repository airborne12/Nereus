// The object a tool call acts on (spec 6.2, "Resource"): one argument chosen per tool name.

const FILE_TOOLS = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'read_file', 'write_file', 'edit_file', 'replace', 'apply_patch']);
const SHELL_TOOLS = new Set(['Bash', 'exec_command', 'shell', 'shell_command', 'run_shell_command']);
const SEARCH_TOOLS = new Set(['Glob', 'Grep', 'glob', 'grep', 'search_file_content', 'list_directory', 'list_dir']);

export function patchFilePath(patch: string): string | null {
  const m = /^\*\*\*\s+(?:Update|Add|Delete)\s+File:\s*(.+)$/m.exec(patch);
  if (m?.[1]) return m[1].trim();
  const git = /^\+\+\+\s+[ab]\/(.+)$/m.exec(patch);
  return git?.[1]?.trim() ?? null;
}

export function resourceOf(tool: string, args: unknown): string | null {
  if (typeof args === 'string') return patchFilePath(args);
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return null;
  const a = args as Record<string, unknown>;
  const pick = (...keys: string[]): string | null => {
    for (const k of keys) if (typeof a[k] === 'string' && a[k] !== '') return a[k] as string;
    return null;
  };
  if (FILE_TOOLS.has(tool)) {
    return pick('file_path', 'notebook_path', 'path', 'target_file')
      ?? (typeof a.patch === 'string' ? patchFilePath(a.patch) : null);
  }
  if (SEARCH_TOOLS.has(tool)) return pick('path', 'dir_path', 'pattern');
  if (tool === 'WebFetch' || tool === 'web_fetch') return pick('url');
  if (tool === 'WebSearch' || tool === 'google_web_search' || tool === 'search_web') return pick('query', 'q');
  if (SHELL_TOOLS.has(tool)) {
    const direct = pick('command', 'cmd');
    if (direct) return direct;
    if (Array.isArray(a.command)) return a.command.map(String).join(' ');
    if (Array.isArray(a.cmd)) return a.cmd.map(String).join(' ');
  }
  return pick('file_path', 'path', 'command', 'cmd', 'url', 'query', 'resource', 'target');
}
