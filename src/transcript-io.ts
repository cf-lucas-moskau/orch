import { closeSync, openSync, readSync } from 'node:fs';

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
