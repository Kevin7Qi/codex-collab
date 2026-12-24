import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import net from "node:net";

const COLLAB_PIPE_PREFIX = "\\\\.\\pipe\\LOCAL\\codex-collab-";

export function isCollabPipe(path: string, purpose = ""): boolean {
  return path.toLowerCase().startsWith(COLLAB_PIPE_PREFIX.toLowerCase() + purpose);
}

export function isLocalWindowsPipe(path: string): boolean {
  return /^\\\\\.\\pipe\\(?:LOCAL\\)?[^\\/\0\r\n]+$/i.test(path);
}

/** Whether something listens at `path`. Where nothing does, the system says
 *  so at once; the limit is for a listener too busy to be reached, which is
 *  not to be taken for gone. */
export function localSocketAcceptsConnections(path: string, timeoutMs = 2000): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const done = (value: boolean) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(value);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    socket.on("connect", () => done(true));
    socket.on("error", () => done(false));
    socket.connect({ path });
  });
}

export function localAddress(dir: string, name: string, scope = dir): string {
  if (process.platform !== "win32") return join(dir, `${name}.sock`);
  const hash = createHash("sha256").update(resolve(homedir()).toLowerCase())
    .update("\0").update(resolve(scope).toLowerCase()).digest("hex").slice(0, 24);
  return `${COLLAB_PIPE_PREFIX}${name}-${hash}`;
}

export function privateSocketUmask(): () => void {
  if (process.platform === "win32") return () => {};
  const previous = process.umask(0o077);
  return () => { process.umask(previous); };
}
