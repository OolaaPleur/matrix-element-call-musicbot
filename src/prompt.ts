// Interactive input for the setup scripts: hidden input on a terminal, plain lines from a pipe
// (so the scripts can be driven by tests and by `echo password | ...`).
let queued: string[] | null = null;
let ended = false;
let waiter: (() => void) | null = null;

function startPipeReader(): void {
  if (queued) return;
  queued = [];
  let partial = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    partial += chunk;
    let i;
    while ((i = partial.indexOf("\n")) >= 0) {
      (queued as string[]).push(partial.slice(0, i).replace(/\r$/, ""));
      partial = partial.slice(i + 1);
    }
    waiter?.();
  });
  process.stdin.on("end", () => {
    if (partial) (queued as string[]).push(partial);
    partial = "";
    ended = true;
    waiter?.();
  });
}

async function pipeLine(): Promise<string> {
  startPipeReader();
  while ((queued as string[]).length === 0) {
    if (ended) throw new Error("Cancelled (no more input)");
    await new Promise<void>((r) => { waiter = r; });
  }
  return (queued as string[]).shift() as string;
}

function ttyLine(secret: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let buf = "";
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");
    const finish = (err: Error | null): void => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write("\n");
      if (err) reject(err);
      else resolve(buf);
    };
    const onData = (chunk: string): void => {
      for (const ch of chunk) {
        if (ch === "\r" || ch === "\n") return finish(null);
        if (ch === "\u0003") return finish(new Error("Cancelled"));
        if (ch === "\u0004" && buf === "") return finish(new Error("Cancelled"));
        if (ch === "\u007f" || ch === "\b") {
          if (buf && !secret) process.stdout.write("\b \b");
          buf = buf.slice(0, -1);
        } else {
          buf += ch;
          if (!secret) process.stdout.write(ch);
        }
      }
    };
    stdin.on("data", onData);
  });
}

/** Ask one line. `secret`: not echoed on a terminal. Rejects with "Cancelled" on Ctrl-C / end of input. */
export async function ask(prompt: string, secret = false): Promise<string> {
  process.stdout.write(prompt);
  const line = process.stdin.isTTY ? await ttyLine(secret) : await pipeLine();
  if (!process.stdin.isTTY) process.stdout.write("\n");
  return line.trim();
}

export function closePrompt(): void {
  process.stdin.pause();
}
