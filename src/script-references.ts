/**
 * Finds the scripts a package's install hooks start, such as `setup` in
 * `postinstall: "npm run setup"`.
 *
 * Those scripts matter as much as the hooks themselves. When an install hook
 * runs `npm run setup`, the inner npm reads `setup` from the installed
 * `package.json`, which comes from the tarball: both `npm install` and
 * `npm ci` run the tarball's `setup`, with its `presetup` and `postsetup`
 * hooks, whatever the registry metadata shows (`npm run check:npm` confirms
 * this). So a package can keep its install hook identical on both sides and
 * change the script it calls.
 *
 * Recognised, in any command of a hook's command line (commands joined with
 * `&&`, `||`, `;`, `|`, `&`, new lines, subshells, or wrapped in `sh -c`):
 *
 *   - `npm run <name>`, and its aliases `run-script`, `rum` and `urn`;
 *   - npm's shortcuts for scripts: `npm test`, `npm start`, `npm stop` and
 *     `npm restart`;
 *   - `yarn <name>`, `yarn run <name>`, `pnpm <name>` and `pnpm run <name>`,
 *     unless the name is one of their own commands, such as `yarn add`;
 *   - after environment variables (`NODE_ENV=production npm run build`) or
 *     `env` and `cross-env`.
 *
 * Each script reached is followed in turn, along with its `pre` and `post`
 * hooks. Scripts started any other way aren't followed: from a Node program
 * (`child_process`), through task runners such as `npm-run-all`, or by a
 * name built at run time. Following references rather than comparing every
 * script keeps harmless differences in unrelated scripts, such as `test`,
 * from being reported.
 *
 * Pure: works on the scripts map handed to it.
 */

import { INSTALL_SCRIPTS, type InstallScriptName } from "./manifest.ts";

/** A script that an install hook starts, directly or through other scripts. */
export interface ReachedScript {
  /** The script's name, such as `setup`. */
  readonly name: string;
  /** The install hook it was first reached from, in the order npm runs them. */
  readonly hook: InstallScriptName;
}

/**
 * The scripts in `scripts` that the install hooks start, other than the
 * hooks themselves (which are compared directly), in the order they're
 * found. Only scripts the map defines are listed.
 */
export function scriptsRunByInstallHooks(scripts: Readonly<Record<string, string>>): ReachedScript[] {
  const defined = (name: string) => Object.hasOwn(scripts, name) && typeof scripts[name] === "string";
  const isHook = (name: string) => (INSTALL_SCRIPTS as readonly string[]).includes(name);
  const reached = new Map<string, InstallScriptName>();

  for (const hook of INSTALL_SCRIPTS) {
    const queue: string[] = [hook];
    for (let name = queue.shift(); name !== undefined; name = queue.shift()) {
      if (!defined(name)) continue;
      for (const referenced of scriptReferences(scripts[name]!)) {
        // npm runs a script's pre and post hooks around it.
        for (const candidate of [`pre${referenced}`, referenced, `post${referenced}`]) {
          if (!defined(candidate) || isHook(candidate) || reached.has(candidate)) continue;
          reached.set(candidate, hook);
          queue.push(candidate);
        }
      }
    }
  }
  return [...reached].map(([name, hook]) => ({ name, hook }));
}

/**
 * The names of the scripts a command line starts by name, in order, whether
 * or not the package defines them.
 */
export function scriptReferences(commandLine: string): string[] {
  return simpleCommands(commandLine).flatMap(referencesIn);
}

/** npm's names for `run-script`. */
const NPM_RUN = new Set(["run", "run-script", "rum", "urn"]);

/** npm commands that run a script of the same name (`restart` falls back to `stop` and `start`). */
const NPM_SCRIPT_COMMANDS: Readonly<Record<string, readonly string[]>> = {
  test: ["test"],
  t: ["test"],
  tst: ["test"],
  start: ["start"],
  stop: ["stop"],
  restart: ["restart", "stop", "start"],
};

/** Options that take a value as the next word, so the value isn't mistaken for a script name. */
const OPTIONS_WITH_VALUES = new Set(["--prefix", "-C", "--cwd", "--dir", "--workspace", "-w", "--filter", "-F", "--script-shell", "--userconfig", "--registry", "--cache", "--loglevel"]);

/** Commands of Yarn (1 and later) that aren't scripts: `yarn <command>` runs these instead of a script. */
const YARN_COMMANDS = new Set([
  "add", "audit", "autoclean", "bin", "cache", "check", "config", "constraints", "create", "dedupe", "dlx", "exec",
  "explain", "generate-lock-entry", "global", "help", "import", "info", "init", "install", "licenses", "link", "list",
  "login", "logout", "node", "npm", "outdated", "owner", "pack", "patch", "patch-commit", "plugin", "policies",
  "publish", "rebuild", "remove", "set", "tag", "team", "unlink", "unplug", "up", "upgrade", "upgrade-interactive",
  "version", "versions", "why", "workspace", "workspaces",
]);

/** Commands of pnpm that aren't scripts: `pnpm <command>` runs these instead of a script. */
const PNPM_COMMANDS = new Set([
  "add", "approve-builds", "audit", "bin", "config", "create", "dedupe", "deploy", "dlx", "env", "exec", "fetch", "i",
  "import", "init", "install", "install-test", "it", "licenses", "link", "list", "ls", "outdated", "pack", "patch",
  "patch-commit", "prune", "publish", "rebuild", "remove", "rm", "root", "server", "setup", "store", "unlink",
  "update", "up", "why",
]);

/** The scripts one simple command (a program and its arguments) starts. */
function referencesIn(words: readonly string[]): string[] {
  let start = 0;
  // Environment variables before the program, and wrappers that set them.
  for (;;) {
    while (start < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[start]!)) start += 1;
    if (words[start] !== "env" && words[start] !== "cross-env") break;
    start += 1;
  }
  const [program, ...args] = words.slice(start);
  if (program === undefined) return [];
  // `/usr/local/bin/npm`, `npm.cmd` and `npm` are the same program.
  const tool = program.replace(/^.*[\\/]/, "").replace(/\.(cmd|exe)$/i, "");

  if (["sh", "bash", "zsh", "dash"].includes(tool) && args[0] === "-c" && args[1] !== undefined) {
    return scriptReferences(args[1]);
  }
  if (tool === "npm") {
    const [command, ...rest] = withoutOptions(args);
    if (command === undefined) return [];
    if (NPM_RUN.has(command)) return rest.slice(0, 1);
    return [...(NPM_SCRIPT_COMMANDS[command] ?? [])];
  }
  if (tool === "yarn" || tool === "pnpm") {
    const [command, ...rest] = withoutOptions(args);
    if (command === undefined) return [];
    if (command === "run") return rest.slice(0, 1);
    return (tool === "yarn" ? YARN_COMMANDS : PNPM_COMMANDS).has(command) ? [] : [command];
  }
  return [];
}

/** The arguments other than options (and their values), up to a `--` that ends them. */
function withoutOptions(args: readonly string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") break;
    if (!arg.startsWith("-")) kept.push(arg);
    else if (OPTIONS_WITH_VALUES.has(arg)) i += 1;
  }
  return kept;
}

/**
 * Splits a command line into simple commands, each a list of words, as a
 * shell would: quotes and backslashes group characters into one word, and
 * `&&`, `||`, `;`, `|`, `&`, new lines, parentheses, `$(` and backticks
 * separate commands. Not a full shell parser, only enough to find where each
 * command starts.
 */
function simpleCommands(line: string): string[][] {
  const commands: string[][] = [];
  let words: string[] = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCommand = () => {
    endWord();
    if (words.length > 0) commands.push(words);
    words = [];
  };

  for (let i = 0; i < line.length; i++) {
    const char = line[i]!;
    if (char === "'") {
      const end = line.indexOf("'", i + 1);
      const stop = end === -1 ? line.length : end;
      word += line.slice(i + 1, stop);
      inWord = true;
      i = stop;
    } else if (char === '"') {
      for (i += 1; i < line.length && line[i] !== '"'; i++) {
        if (line[i] === "\\" && i + 1 < line.length && '"\\$`'.includes(line[i + 1]!)) i += 1;
        word += line[i];
      }
      inWord = true;
    } else if (char === "\\" && i + 1 < line.length) {
      word += line[i + 1];
      inWord = true;
      i += 1;
    } else if (char === "\n" || ";&|()`".includes(char)) {
      endCommand();
    } else if (char === "$" && line[i + 1] === "(") {
      endCommand();
      i += 1;
    } else if (/\s/.test(char)) {
      endWord();
    } else {
      word += char;
      inWord = true;
    }
  }
  endCommand();
  return commands;
}
