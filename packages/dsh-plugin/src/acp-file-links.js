/**
 * ACP Agents author local document links as `file:///…`. DSH's Markdown renderer
 * only delegates path-shaped hrefs to `openFile`, so those anchors are visible
 * but inert. Bridge the gap from the plugin without replacing the Host renderer.
 *
 * The listener is capture-phase and component-independent: the Host exposes no
 * whole-chat wrapper slot. It handles only plain left clicks on file URLs while
 * the main Conversation uses an ACP Agent that authors file URLs (currently
 * Antigravity and Pi); every other click is left untouched.
 */

/** Parse a local file URL and the line fragment DSH understands. */
export function parseAcpFileLink(href) {
  if (typeof href !== 'string' || !/^file:/i.test(href)) return undefined;
  let url;
  try { url = new URL(href); } catch { return undefined; }
  if (url.protocol !== 'file:' || url.username || url.password || url.search) return undefined;
  const host = url.hostname.toLowerCase();
  if (host !== '' && host !== 'localhost') return undefined;

  let path;
  try { path = decodeURIComponent(url.pathname); } catch { return undefined; }
  // file:///C:/… is the standard URL spelling of a Windows drive path.
  if (/^\/[A-Za-z]:\//.test(path)) path = path.slice(1);
  // file:////server/share and encoded backslashes can decode to a UNC path even
  // with an empty URL hostname. Never let a plain click trigger Windows SMB.
  if (path.replace(/\\/g, '/').startsWith('//')) return undefined;
  if (!path || path === '/' || /[\u0000-\u001f\u007f]/.test(path)) return undefined;

  let line;
  if (url.hash) {
    const match = /^#L(\d+)(?:-L\d+)?$/.exec(url.hash);
    if (!match) return undefined;
    line = Number(match[1]);
    if (!Number.isSafeInteger(line) || line < 1) return undefined;
  }
  return line === undefined ? { path } : { path, line };
}

/** Same address grammar as DSH's session-scoped file resources. */
function sessionFileAddress(sessionId, cwd, path) {
  const normalized = path.replace(/\\/g, '/');
  const root = typeof cwd === 'string' ? cwd.replace(/\\/g, '/').replace(/\/+$/, '') : '';
  const relative = root !== '' && normalized === root ? ''
    : root !== '' && normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1)
      : normalized;
  const encode = value => encodeURIComponent(value).replace(/%3A/gi, ':');
  return `dsh-resource://file/session/${encode(sessionId)}/${relative.split('/').map(encode).join('/')}`;
}

/** The main Conversation's retained Session, when there is exactly one candidate. */
function mainSession(ctx) {
  const sessions = ctx.get?.('sessions') ?? ctx.sessions;
  const byId = sessions?.list?.getSnapshot?.()?.byId;
  if (!byId || typeof byId !== 'object') return undefined;
  const rows = Object.values(byId).filter(row => (row?.retainedBy?.mainView ?? 0) > 0);
  return rows.length === 1 ? rows[0] : undefined;
}

/**
 * Install the ACP-only file-link bridge.
 * @returns {(() => void) | undefined} listener disposer
 */
export function installAcpFileLinks(ctx, { onError, isFileLinkPreset, isAntigravityPreset } = {}) {
  const allowsFileLink = isFileLinkPreset ?? isAntigravityPreset;
  const sidebar = ctx.get?.('sidebarRight') ?? ctx.sidebarRight;
  const doc = typeof document === 'undefined' ? undefined : document;
  if (typeof doc?.addEventListener !== 'function' || typeof sidebar?.openResource !== 'function' || typeof allowsFileLink !== 'function') return undefined;

  const reportError = (path, error) => {
    try {
      if (onError) onError(path, error);
      else console.warn('[oneagents-acp] failed to open file link:', path, error);
    } catch { /* error reporting must never break the click listener */ }
  };
  const onClick = event => {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target?.closest?.('a[href]');
    const href = anchor?.getAttribute?.('href');
    const target = parseAcpFileLink(href);
    if (!target) return;

    const session = mainSession(ctx);
    if (!session?.id) return;
    const sessions = ctx.get?.('sessions') ?? ctx.sessions;
    const preset = sessions?.binding?.(session.id)?.session?.projections?.faceOf('agentPreset')?.getSnapshot();
    if (!String(preset ?? '').startsWith('oneagents-acp-') || !allowsFileLink(preset)) return;

    event.preventDefault();
    const address = sessionFileAddress(session.id, session.cwd, target.path);
    try {
      const opened = target.line === undefined
        ? sidebar.openResource(address)
        : sidebar.openResource(address, { params: { line: target.line } });
      // Some Host versions return a promise. Both synchronous and asynchronous
      // failures need visible feedback instead of becoming dead clicks.
      void Promise.resolve(opened).catch(error => reportError(target.path, error));
    } catch (error) { reportError(target.path, error); }
  };

  doc.addEventListener('click', onClick, true);
  return () => doc.removeEventListener('click', onClick, true);
}
