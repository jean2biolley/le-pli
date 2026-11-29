#!/usr/bin/env node
/**
 * Cleanly removes daily scheduled background tasks created by `npm run setup`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

if (process.platform === 'win32') {
  for (const name of ['Le Pli Morning Dispatch', 'Le Pli Evening Catch-Up', 'WhatsAppi Morning Briefing', 'WhatsAppi Evening Briefing']) {
    const res = spawnSync('schtasks.exe', ['/Delete', '/TN', name, '/F'], { encoding: 'utf8' });
    if (res.status === 0) console.log(`🗑️  Removed Windows task: ${name}`);
  }
} else if (process.platform === 'darwin') {
  const agentsDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
  for (const label of ['com.lepli.morning', 'com.lepli.evening', 'com.whatsappi.morning', 'com.whatsappi.evening']) {
    const plist = path.join(agentsDir, `${label}.plist`);
    if (fs.existsSync(plist)) {
      spawnSync('launchctl', ['unload', plist], { stdio: 'ignore' });
      fs.unlinkSync(plist);
      console.log(`🗑️  Removed macOS LaunchAgent: ${label}`);
    }
  }
} else {
  const cur = spawnSync('crontab', ['-l'], { encoding: 'utf8' });
  if (cur.status === 0) {
    const filtered = cur.stdout
      .split('\n')
      .filter((l) => l.trim() && !l.includes('# le-pli-') && !l.includes('# whatsappi-'));
    spawnSync('crontab', ['-'], { input: filtered.length ? `${filtered.join('\n')}\n` : '', encoding: 'utf8' });
    console.log('🗑️  Removed Le Pli crontab entries.');
  }
}

console.log('✅ Unschedule complete.');
