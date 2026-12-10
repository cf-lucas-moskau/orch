import { closeSync, openSync, readSync, statSync } from 'node:fs';

// The newest lines of a growing JSONL file. The first read starts back bytes before its end (orch's transcript passes
// 500 MB) and drops the partial line it lands in; later reads take only what was appended, and a line split across two
// reads waits for its end. A file that shrank or was replaced starts over (fresh: drop what was read before).
export type Tail = { file: string; ino: number; size: number; rest: Buffer };
export function readTail(prev: Tail | null, file: string, back: number): { tail: Tail | null; lines: string[]; fresh: boolean } {
  let s: ReturnType<typeof statSync>;
  try { s = statSync(file); } catch { return { tail: null, lines: [], fresh: !!prev }; }
  const fresh = !prev || prev.file !== file || prev.ino !== s.ino || s.size < prev.size;
  const from = fresh ? Math.max(0, s.size - back) : prev.size;
  const tail: Tail = fresh ? { file, ino: s.ino, size: from, rest: Buffer.alloc(0) } : { ...prev };
  if (s.size <= from) return { tail, lines: [], fresh };
  const fd = openSync(file, 'r');
  let buf = Buffer.alloc(s.size - from);
  try {
    const n = readSync(fd, buf, 0, buf.length, from);
    buf = buf.subarray(0, n);
    tail.size = from + n;
  } finally { closeSync(fd); }
  let all = Buffer.concat([tail.rest, buf]);
  if (fresh && from > 0) all = all.subarray(all.indexOf(0x0a) + 1);
  const end = all.lastIndexOf(0x0a) + 1;
  tail.rest = Buffer.from(all.subarray(end));
  return { tail, lines: all.subarray(0, end).toString('utf8').split('\n').filter(Boolean), fresh };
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
