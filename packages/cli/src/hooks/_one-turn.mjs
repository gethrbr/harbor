// Harbor Code runs some agents one answer at a time: the agent's process exits when its
// answer ends and takes every command it started with it. Antigravity's `agy -p` does:
// a `sleep` its run_command tool started was gone the moment agy exited, a
// `nohup … &` one was not. A dev server the agent starts so the person can look at the
// page then dies a second after the answer, and the agent blames Harbor.
//
// The desktop sets `ONE_TURN_ENV` for such a run (`oneTurnEnv` in thread-runs.ts), and
// the prompt hook (`session-context.mjs`) adds `oneTurnBlock()` to what it sends.

/** The switch Harbor Code sets (`ONE_TURN_ENV` in the desktop's thread-runs.ts). */
export const ONE_TURN_ENV = 'HARBOR_ONE_TURN';

/**
 * What such an agent is told on every prompt, or null when it is not run that way.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string | null}
 */
export function oneTurnBlock(env = process.env) {
  if (env[ONE_TURN_ENV] !== '1') return null;
  return [
    '<one_turn>',
    'Harbor Code runs you one answer at a time: when this answer ends, your process exits and every command you started ends with it.',
    'Start anything that must keep running after you answer (a dev server, a watcher) detached, as `nohup <command> > /tmp/<name>.log 2>&1 &`, then check it is up (request its port or read the log) and tell me the log path.',
    '</one_turn>',
  ].join('\n');
}
