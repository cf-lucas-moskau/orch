import { closeSync, openSync, readSync, statSync } from 'node:fs';

// The newest lines of a growing JSONL file, each with its byte offset. The first read starts back bytes before its end
// (orch's transcript passes 500 MB) and drops the partial line it lands in; later reads take what was appended, at
// most max bytes a call (the rest comes on the next), and a line split across two reads waits for its end. A reader
// more than back bytes behind, or a file that shrank or was replaced, starts over (fresh: drop what was read before).
// behind: bytes still unread after this call.
export type Tail = { file: string; ino: number; size: number; rest: Buffer };
export type TailLine = { off: number; text: string };
export function readTail(prev: Tail | null, file: string, back: number, max = Infinity): { tail: Tail | null; lines: TailLine[]; fresh: boolean; behind: number } {
  let s: ReturnType<typeof statSync>;
  try { s = statSync(file); } catch { return { tail: null, lines: [], fresh: !!prev, behind: 0 }; }
  const fresh = !prev || prev.file !== file || prev.ino !== s.ino || s.size < prev.size || s.size - prev.size > back;
  const from = fresh ? Math.max(0, s.size - back) : prev.size;
  const tail: Tail = fresh ? { file, ino: s.ino, size: from, rest: Buffer.alloc(0) } : { ...prev };
  if (s.size <= from) return { tail, lines: [], fresh, behind: 0 };
  const fd = openSync(file, 'r');
  let buf = Buffer.alloc(Math.min(s.size - from, max));
  try {
    const n = readSync(fd, buf, 0, buf.length, from);
    buf = buf.subarray(0, n);
    tail.size = from + n;
  } finally { closeSync(fd); }
  let all = Buffer.concat([tail.rest, buf]);
  let base = from - tail.rest.length;
  if (fresh && from > 0) { const skip = all.indexOf(0x0a) + 1; all = all.subarray(skip); base += skip; }
  const lines: TailLine[] = [];
  let at = 0;
  for (let nl; (nl = all.indexOf(0x0a, at)) >= 0; at = nl + 1) if (nl > at) lines.push({ off: base + at, text: all.toString('utf8', at, nl) });
  tail.rest = Buffer.from(all.subarray(at));
  return { tail, lines, fresh, behind: s.size - tail.size };
}

// A transcript's lines read in 1 MB chunks: a worker's JSONL can pass node's 512 MB string limit (rejudge hit 552 MB).
export function* transcriptLines(file: string | undefined): Generator<string> {
  if (!file) return;
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(1 << 20);
    let rest = Buffer.alloc(0);
    for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) {
      let chunk = Buffer.concat([rest, buf.subarray(0, n)]);
      for (let nl; (nl = chunk.indexOf(10)) >= 0; chunk = chunk.subarray(nl + 1)) yield chunk.toString('utf8', 0, nl);
      rest = Buffer.from(chunk);
    }
    if (rest.length) yield rest.toString('utf8');
  } finally { closeSync(fd); }
}
