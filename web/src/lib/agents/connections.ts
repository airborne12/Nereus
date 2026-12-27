import { orderSample } from '../../../../server/src/semantics/ingest/sample.mjs';

// Only opaque setup IDs and enumerated choices belong in shell commands. Credentials
// are read by the client process and never interpolated, even just after key creation.
export type Language = 'curl' | 'Python' | 'Node.js';
export type Client = 'claude' | 'codex' | 'gemini' | 'all';
export const clients: Record<Client, string> = { claude: 'Claude Code', codex: 'Codex CLI', gemini: 'Gemini CLI', all: 'All three clients' };
export const secretPrompt = `printf 'Agent key: ' && read -rs NEREUS_INGEST_KEY && export NEREUS_INGEST_KEY && printf '\\n'`;

export interface Connection { origin: string; setupId: string; environment: string }

export function workstation(config: Connection, client: Client, since: string, memories: boolean, watch: boolean) {
  const { origin, setupId, environment } = config;
  const base = `node nereus-ship.mjs --url '${origin}' --setup-id ${setupId} --environment ${environment}`;
  const scope = client === 'all' ? '--auto' : `--source ${client}`;
  const args = [base, scope, '--since', since, memories && client !== 'codex' ? '--memories' : ''].filter(Boolean).join(' ');
  return {
    install: `curl -fsS '${origin}/sdk/nereus-ship.mjs' -o nereus-ship.mjs`,
    check: `${base} --check`,
    sample: `${base} --sample`,
    dry: `node nereus-ship.mjs ${scope} --since ${since}${memories && client !== 'codex' ? ' --memories' : ''} --dry-run`,
    send: args + (watch ? ' --watch 30' : ''),
  };
}

export function application({ origin, setupId, environment }: Connection, language: Language) {
  const endpoint = origin + '/api/ingest/agents';
  const data = JSON.stringify({ setupId, environment, ...orderSample('http', setupId, environment) }, null, 2);
  if (language === 'Python') return `import json, os, urllib.request

payload = ${data}
req = urllib.request.Request("${endpoint}",
    data=json.dumps(payload).encode(),
    headers={"Authorization": "Bearer " + os.environ["NEREUS_INGEST_KEY"],
             "Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=60) as response:
    print(json.load(response))`;
  if (language === 'Node.js') return `// Run in Node.js 20+ as a .mjs file
const payload = ${data}
const res = await fetch("${endpoint}", {
  method: "POST",
  headers: {
    "Authorization": "Bearer " + process.env.NEREUS_INGEST_KEY,
    "Content-Type": "application/json"
  },
  body: JSON.stringify(payload),
  signal: AbortSignal.timeout(60000)
})
if (!res.ok) throw new Error(await res.text())
console.log(await res.json())`;
  return `printf 'Authorization: Bearer %s\\n' "$NEREUS_INGEST_KEY" | \\
  curl -sS --max-time 60 '${endpoint}' \\
    -H @- -H 'Content-Type: application/json' \\
    --data-binary '${data}'`;
}
