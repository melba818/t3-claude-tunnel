import { existsSync } from 'node:fs';
import { join } from 'node:path';

export const VERSION = '0.1.0';

function firstExisting(candidates) {
  return candidates.find((p) => p && existsSync(p));
}

// Discovers local SSH and PowerShell binaries on Windows without requiring Electron.
export function components(env = process.env) {
  if (process.platform !== 'win32') return {};
  const openSshDirs = [
    env.T3CT_OPENSSH_DIR,
    join(process.cwd(), 'vendor', 'openssh'),
    join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'OpenSSH'),
  ].filter(Boolean);

  const sshd = firstExisting(
    openSshDirs.flatMap((dir) => [join(dir, 'ccdt-sshd.exe'), join(dir, 'sshd.exe')]),
  );
  const sshKeygen = firstExisting(openSshDirs.map((dir) => join(dir, 'ssh-keygen.exe')));
  const pwshCandidates = [
    env.T3CT_PWSH,
    join(process.cwd(), 'vendor', 'pwsh', 'pwsh.exe'),
    join(env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
  ];
  const powershell = firstExisting(pwshCandidates) ?? 'powershell.exe';
  return {
    ...(sshd ? { sshd } : {}),
    ...(sshKeygen ? { sshKeygen } : {}),
    powershell,
  };
}
