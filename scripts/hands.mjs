#!/usr/bin/env node
/**
 * Builds the VR gloves (scripts/blender/hands/build.py) into src/xr/hands/glove-{left,right}.glb.
 * The GLBs are committed: re-run only when build.py or src/xr/hands/handPoses.json change.
 * Needs Blender 4.2+ on the PATH (or in $BLENDER).
 *
 * Review renders (Eevee, needs the Vulkan backend; Mesa lavapipe works headless):
 *   blender -b --factory-startup --gpu-backend vulkan \
 *     --python scripts/blender/hands/build.py -- --render OUT_DIR
 *
 * Usage: npm run hands
 */
import { execFileSync } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'src/xr/hands');

execFileSync(process.env.BLENDER ?? 'blender', ['-b', '--factory-startup', '--python', path.join(root, 'scripts/blender/hands/build.py'), '--', '--export', outDir], {
  stdio: ['ignore', 'inherit', 'inherit'],
});
for (const side of ['left', 'right']) {
  const f = path.join(outDir, `glove-${side}.glb`);
  console.log(`[hands] ${path.relative(root, f)}: ${(statSync(f).size / 1024).toFixed(0)} KB`);
}
