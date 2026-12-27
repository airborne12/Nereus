// Local admission check shared by the browser and the standalone shipper. A directory
// may also contain settings, package manifests or arbitrary JSON. Don't upload those
// just to ask the server what they are. The server still validates all records.
const conversationRoles = new Set(['user', 'assistant', 'model', 'gemini', 'tool']);
const unsupported = 'No supported conversation found. Choose a transcript, a messages array or a branches tree.';

export function inspectTranscript(raw) {
  if (!raw.trim()) throw new Error('This transcript is empty.');
  let doc;
  try { doc = JSON.parse(raw); } catch { /* JSONL or an invalid file */ }
  const messages = Array.isArray(doc) ? doc : doc?.messages ?? doc?.history;
  if (Array.isArray(messages)) {
    if (!messages.some((m) => conversationRoles.has(m?.type ?? m?.role)
        && (m.content != null || m.tool_calls?.length || m.toolCalls?.length || m.thoughts?.length))) {
      throw new Error(unsupported);
    }
    return { id: doc.sessionId ?? doc.session_id ?? doc.id, sidechain: false };
  }
  if (Array.isArray(doc?.branches)) {
    const main = doc.branches.find((b) => b?.session?.kind === 'main' && Array.isArray(b.records));
    if (!main) throw new Error('No main session in the branches tree.');
    return { id: main.session.id, sidechain: false };
  }
  let id, sidechain = false, recognized = false;
  for (const [i, line] of raw.split('\n').entries()) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); }
    catch { throw new Error(`Invalid JSON on line ${i + 1}. Fix the line and select the file again.`); }
    if (conversationRoles.has(row?.message?.role) || ['response_item', 'event_msg'].includes(row?.type)) recognized = true;
    if (row?.isSidechain === true) sidechain = true;
    const found = row?.type === 'session_meta' ? row.payload?.session_id ?? row.payload?.id : row?.sessionId;
    if (found && id && found !== id) throw new Error('File contains more than one session ID. Split the transcript by session.');
    id ||= found;
  }
  if (!recognized) throw new Error(unsupported);
  return { id, sidechain };
}
