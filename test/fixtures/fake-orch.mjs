// A stand-in for orch in tests: what a fake `herdr agent prompt` runs. It writes the prompt into a fixture transcript
// the way Claude Code does, then orch's reply and the turn's end after ORCH_FAKE_DELAY_MS (default 0).
// Usage: node fake-orch.mjs <transcript.jsonl> <prompt text>
import { appendFileSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';

const [file, text] = process.argv.slice(2);
if (!file || !existsSync(dirname(file))) process.exit(0);
const line = o => appendFileSync(file, `${JSON.stringify(o)}\n`);
const now = () => new Date().toISOString();
line({ type: 'user', timestamp: now(), origin: { kind: 'human' }, message: { role: 'user', content: text } });
setTimeout(() => {
  const words = text.match(/Lucas wrote: "([\s\S]*)"$/)?.[1] ?? text;
  line({ type: 'assistant', timestamp: now(), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Bash', input: {} }] } });
  line({ type: 'assistant', timestamp: now(), message: { role: 'assistant', content: [{ type: 'text', text: `Heard you: ${words}` }] } });
  line({ type: 'system', subtype: 'turn_duration', timestamp: now() });
}, Number(process.env.ORCH_FAKE_DELAY_MS ?? 0));
