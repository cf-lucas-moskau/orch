// node src/hygiene-run.ts [--dry-run|--apply]: the orphan worktree, evrloot data run, VM and top-folders steps of
// scripts/disk-hygiene.sh. Paths can be moved for tests with DISK_HYGIENE_* variables.
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runHygiene } from './hygiene-io.ts';
import { DOCKER_RAW } from './disk-io.ts';

const mode = process.argv[2] ?? '--dry-run';
if (mode !== '--dry-run' && mode !== '--apply') { console.error('usage: hygiene-run.ts [--dry-run|--apply]'); process.exit(2); }
const env = process.env, home = homedir();
console.log((await runHygiene({
  apply: mode === '--apply',
  now: Date.now(),
  home,
  orch: env.DISK_HYGIENE_ORCH ?? join(import.meta.dirname, '..'),
  worktrees: env.DISK_HYGIENE_WORKTREES ?? join(home, '.herdr', 'worktrees'),
  evrloot: env.DISK_HYGIENE_EVRLOOT ?? join(home, 'code', 'evrloot-next'),
  duRoots: env.DISK_HYGIENE_DU_ROOTS?.split(':') ?? [home, join(home, 'Library'), '/Applications'],
  duDepth: Number(env.DISK_HYGIENE_DU_DEPTH ?? 5),
  dockerRaw: env.DISK_HYGIENE_DOCKER_RAW ?? DOCKER_RAW,
})).join('\n'));
