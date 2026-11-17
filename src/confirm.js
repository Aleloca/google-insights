import crypto from 'node:crypto';

export class ConfirmError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ConfirmError';
  }
}

function canon(v) {
  if (Array.isArray(v)) return v.map((x) => (x === undefined ? null : canon(x)));
  if (v && typeof v === 'object') {
    const o = {};
    for (const k of Object.keys(v).sort()) {
      if (v[k] !== undefined) o[k] = canon(v[k]);
    }
    return o;
  }
  return v;
}

function hashOf(tool, args) {
  const { confirmToken, ...rest } = args || {};
  return crypto.createHash('sha256').update(JSON.stringify([tool, canon(rest)])).digest('hex');
}

export function createConfirmStore({ now = Date.now, ttlMs = 600000 } = {}) {
  const tokens = new Map();
  return {
    issue(tool, args, binding) {
      const token = crypto.randomBytes(16).toString('hex');
      tokens.set(token, { hash: hashOf(tool, args), at: now(), used: false, binding });
      return token;
    },
    check(tool, args, token) {
      const t = typeof token === 'string' ? tokens.get(token) : undefined;
      if (!t) throw new ConfirmError('Confirmation failed: unknown token. Call again without confirmToken to get a new preview.');
      if (t.used) throw new ConfirmError('Confirmation failed: token already used. Call again without confirmToken to get a new preview.');
      if (now() - t.at > ttlMs) {
        tokens.delete(token);
        throw new ConfirmError('Confirmation failed: token expired. Call again without confirmToken to get a new preview.');
      }
      if (t.hash !== hashOf(tool, args)) {
        throw new ConfirmError('Confirmation failed: arguments do not match the previewed call (token does not match). Nothing was executed.');
      }
      return t;
    },
    consume(tool, args, token) {
      this.check(tool, args, token).used = true;
    },
  };
}

const hasBinding = (r) => r && typeof r === 'object' && 'binding' in r && 'preview' in r;

// `resolved` ({key, resource} from target()) is hashed into the token so a different
// resolution at confirm time is refused.
export async function withConfirm(ctx, tool, rawArgs, previewFn, executeFn, resolved) {
  if (!ctx.confirm) throw new Error('Confirmation store not configured');
  const args = resolved === undefined ? rawArgs : { ...rawArgs, __target: resolved };
  if (!args.confirmToken) {
    const r = await previewFn();
    const preview = hasBinding(r) ? r.preview : r;
    return {
      status: 'preview',
      preview,
      confirmToken: ctx.confirm.issue(tool, args, hasBinding(r) ? r.binding : undefined),
      expiresInMinutes: 10,
      note: 'Show this preview to the user and call again with confirmToken only after they approve.',
    };
  }
  const entry = ctx.confirm.check(tool, args, args.confirmToken);
  if (entry.binding !== undefined) {
    const r = await previewFn();
    if (!hasBinding(r) || JSON.stringify(canon(r.binding)) !== JSON.stringify(canon(entry.binding))) {
      throw new ConfirmError('Confirmation refused: the target state has changed since the preview. Nothing was executed; call again without confirmToken to get a fresh preview.');
    }
  }
  ctx.confirm.consume(tool, args, args.confirmToken);
  return { status: 'done', result: await executeFn() };
}
