import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function defaultKeysDir() {
  return process.env.GOOGLE_INSIGHTS_KEYS_DIR || path.join(os.homedir(), '.secrets', 'google');
}

export function loadKeys(dir = defaultKeysDir()) {
  const keys = [];
  const warnings = [];
  let files;
  try {
    files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.json')).sort();
  } catch {
    return { keys, warnings: [`keys directory not readable: ${dir}`] };
  }
  for (const file of files) {
    let json;
    try {
      json = JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8'));
    } catch {
      warnings.push(`${file}: skipped, not valid JSON`);
      continue;
    }
    if (!json || json.type !== 'service_account' || !json.client_email || !json.private_key) {
      warnings.push(`${file}: skipped, not a service_account key`);
      continue;
    }
    const key = {
      name: file.replace(/\.json$/i, ''),
      clientEmail: json.client_email,
      projectId: json.project_id,
    };
    Object.defineProperty(key, 'credentials', { value: json, enumerable: false });
    keys.push(key);
  }
  return { keys, warnings };
}

export function publicKey(key) {
  return { name: key.name, clientEmail: key.clientEmail, projectId: key.projectId };
}
