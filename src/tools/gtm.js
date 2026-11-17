import crypto from 'node:crypto';
import { target } from './target.js';
import { withConfirm } from '../confirm.js';

const API = 'https://tagmanager.googleapis.com/tagmanager/v2';

const trim = (x) => {
  const o = { id: x.tagId || x.triggerId || x.variableId, name: x.name, type: x.type };
  if (x.firingTriggerId) o.firingTriggerId = x.firingTriggerId;
  if (x.parameter) o.parameter = x.parameter;
  return o;
};

export async function gtmList(ctx, args) {
  const { what, workspace } = args;
  const { client, resource } = await target(ctx, args, 'gtm');
  const root = `${API}/${resource}`;
  if (what === 'workspaces') return (await client.get(`${root}/workspaces`)).workspace || [];
  if (what === 'versions') return (await client.get(`${root}/version_headers`)).containerVersionHeader || [];
  let wsPath;
  if (workspace) {
    wsPath = /^accounts\//.test(workspace) ? workspace : `${resource}/workspaces/${workspace}`;
  } else {
    const list = (await client.get(`${root}/workspaces`)).workspace || [];
    const ws = list.find((w) => w.name === 'Default Workspace') || list[0];
    if (!ws) throw new Error(`No workspaces found in ${resource}`);
    wsPath = ws.path;
  }
  const field = { tags: 'tag', triggers: 'trigger', variables: 'variable' }[what];
  if (field) return ((await client.get(`${API}/${wsPath}/${what}`))[field] || []).map(trim);
  if (what === 'status') return client.get(`${API}/${wsPath}/status`);
  throw new Error(`Invalid "what": ${what}`);
}

function wsPathOf(resource, workspace) {
  const w = String(workspace);
  const path = /^accounts\//.test(w) ? w : `${resource}/workspaces/${w}`;
  const prefix = `${resource}/workspaces/`;
  if (!path.startsWith(prefix) || !/^\d+$/.test(path.slice(prefix.length))) {
    throw new Error(`Invalid workspace "${w}": must be a numeric workspace id or a path of the form ${prefix}<id> within the targeted container`);
  }
  return path;
}

// Refuses anything but a workspace named claude-*; also covers "Default Workspace".
async function guardWorkspace(client, wsPath) {
  const ws = await client.get(`${API}/${wsPath}`);
  if (typeof ws?.name !== 'string' || !ws.name.startsWith('claude-')) {
    throw new Error(`Refusing to write to workspace "${ws?.name}": only workspaces named "claude-<date>-<slug>" may be modified (never the Default Workspace). Create one with gtm_upsert and workspaceSlug.`);
  }
  return ws;
}

function newWorkspaceName(ctx, slug) {
  const clean = String(slug || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 40).replace(/-$/, '');
  if (!clean) throw new Error('"workspaceSlug" is required (letters, digits, dashes) when "workspace" is not given');
  const date = new Date((ctx.now || Date.now)()).toISOString().slice(0, 10);
  return `claude-${date}-${clean}`;
}

export async function gtmUpsert(ctx, args) {
  const { workspace, workspaceSlug, kind, id, body } = args;
  if (!['tag', 'trigger', 'variable'].includes(kind)) throw new Error(`Invalid "kind": ${kind}`);
  if (!body || typeof body !== 'object') throw new Error('"body" is required');
  if (id !== undefined && !/^\d+$/.test(String(id))) throw new Error('Invalid "id": must be numeric');
  const { client, resource, key } = await target(ctx, args, 'gtm');
  const wsPath = workspace ? wsPathOf(resource, workspace) : null;
  const wsName = wsPath ? null : newWorkspaceName(ctx, workspaceSlug);
  const entity = (p) => `${API}/${p}/${kind}s${id ? `/${id}` : ''}`;
  const defaultWs = async () => {
    const list = (await client.get(`${API}/${resource}/workspaces`)).workspace || [];
    const ws = list.find((w) => w.name === 'Default Workspace') || list[0];
    if (!ws) throw new Error(`No workspaces found in ${resource}`);
    return ws.path;
  };
  const preview = async () => {
    if (wsPath) await guardWorkspace(client, wsPath);
    const out = { summary: `${id ? 'Update' : 'Create'} GTM ${kind}${id && !wsPath ? ` ${id} (current state read from the Default Workspace)` : ''} in ${wsPath || `new workspace "${wsName}"`} (container ${resource}). Nothing is published; use gtm_publish afterwards.` };
    if (!wsPath) out.newWorkspace = wsName;
    if (id) out.before = await client.get(entity(wsPath || await defaultWs()));
    out.after = body;
    return out;
  };
  const execute = async () => {
    let p = wsPath;
    let created;
    if (p) await guardWorkspace(client, p);
    else {
      created = await client.post(`${API}/${resource}/workspaces`, { name: wsName, description: 'Created by google-insights MCP' });
      p = created.path;
    }
    const entityRes = id ? await client.put(entity(p), body) : await client.post(entity(p), body);
    return { workspace: p, ...(created ? { createdWorkspace: wsName } : {}), [kind]: entityRes };
  };
  return withConfirm(ctx, 'gtmUpsert', args, preview, execute, { key, resource });
}

const hasConflict = (r) => (r?.mergeConflict?.length > 0) || r?.syncStatus?.mergeConflict === true || r?.syncStatus?.syncError === true;

export async function gtmPublish(ctx, args) {
  const { workspace, versionName, notes } = args;
  if (!workspace) throw new Error('"workspace" is required');
  if (!versionName) throw new Error('"versionName" is required');
  const { client, resource, key } = await target(ctx, args, 'gtm');
  const wsPath = wsPathOf(resource, workspace);
  const preview = async () => {
    const ws = await guardWorkspace(client, wsPath);
    const st = await client.get(`${API}/${wsPath}/status`);
    const sorted = (st.workspaceChange || []).map((x) => JSON.stringify(x)).sort();
    const binding = { workspace: wsPath, fingerprint: ws.fingerprint, changes: crypto.createHash('sha256').update(JSON.stringify(sorted)).digest('hex') };
    return { binding, preview: {
      summary: `Publish workspace "${ws.name}" of ${resource} as live version "${versionName}". This changes the live site. The workspace will be synced with the latest container version first; if that produces conflicts, nothing is published.`,
      workspaceChange: st.workspaceChange || [],
      mergeConflict: st.mergeConflict || [],
      versionName,
      notes,
    } };
  };
  const execute = async () => {
    await guardWorkspace(client, wsPath);
    const sync = await client.post(`${API}/${wsPath}:sync`);
    if (hasConflict(sync)) return { status: 'conflicts', message: 'Sync reported conflicts or errors; nothing was published. Resolve in the GTM UI.', sync };
    const created = await client.post(`${API}/${wsPath}:create_version`, { name: versionName, notes });
    if (created.compilerError) return { status: 'compiler_error', message: 'Version has compiler errors; nothing was published.', created };
    if (hasConflict(created)) return { status: 'conflicts', message: 'Version creation reported conflicts; nothing was published.', created };
    const vpath = created.containerVersion?.path;
    if (!vpath) throw new Error('create_version returned no container version path; nothing was published');
    const published = await client.post(`${API}/${vpath}:publish`);
    if (published.compilerError) return { status: 'compiler_error', message: 'Publish reported compiler errors.', published };
    return { status: 'published', version: vpath, published };
  };
  return withConfirm(ctx, 'gtmPublish', args, preview, execute, { key, resource });
}

export async function gtmDiscardWorkspace(ctx, args) {
  if (!args.workspace) throw new Error('"workspace" is required');
  const { client, resource, key } = await target(ctx, args, 'gtm');
  const wsPath = wsPathOf(resource, args.workspace);
  const preview = async () => {
    const ws = await guardWorkspace(client, wsPath);
    return { summary: `Permanently delete workspace "${ws.name}" (${wsPath}) and all unpublished changes in it.` };
  };
  const execute = async () => {
    await guardWorkspace(client, wsPath);
    await client.del(`${API}/${wsPath}`);
    return { deleted: wsPath };
  };
  return withConfirm(ctx, 'gtmDiscardWorkspace', args, preview, execute, { key, resource });
}
