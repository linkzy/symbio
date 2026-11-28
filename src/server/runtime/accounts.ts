// Who a runtime on the computer is set up with, read from its own files and environment without
// starting it: for the first run, so someone who already uses one sees their account before
// choosing it. Only a label leaves this file (an email, a login, a provider's name), never a key or
// a token.

import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { RuntimeKind } from "./types.js";

export interface ComputerAccount {
  /** "you@example.com", "octocat", "Microsoft Foundry"; for a key, whose ("Anthropic"). */
  label: string;
  /** How: a subscription sign-in, a cloud provider, an API key. */
  via: "account" | "cloud" | "key";
}

const home = () => process.env.SYMBIO_ACCOUNTS_HOME ?? os.homedir();

function readJson(file: string): any {
  try {
    return JSON.parse(readFileSync(file, "utf8").replace(/^\s*\/\/.*$/gm, ""));
  } catch {
    return null;
  }
}

/** The account a runtime on this computer is set up with, or null when none is found (or it can't be read). */
export function computerAccount(kind: RuntimeKind): ComputerAccount | null {
  try {
    switch (kind) {
      case "copilot":
        return copilotAccount();
      case "claude":
        return claudeAccount();
      case "codex":
        return codexAccount();
      default:
        return null; // OpenCode's free models need no account
    }
  } catch {
    return null;
  }
}

function copilotAccount(): ComputerAccount | null {
  const config = readJson(path.join(home(), ".copilot", "config.json"));
  const github = (u: any) => typeof u?.login === "string" && (!u.host || /github/.test(u.host)) && !u.kind;
  const user = github(config?.lastLoggedInUser) ? config.lastLoggedInUser : (config?.loggedInUsers ?? []).find(github);
  if (user) return { label: String(user.login), via: "account" };
  if (process.env.COPILOT_GITHUB_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN) return { label: "GitHub", via: "key" };
  return null;
}

function claudeAccount(): ComputerAccount | null {
  // Claude Code reads these from the environment, or from the "env" of its settings.
  const settings = readJson(path.join(home(), ".claude", "settings.json"))?.env ?? {};
  const env = (name: string) => process.env[name] ?? (typeof settings[name] === "string" ? settings[name] : undefined);
  const on = (name: string) => !!env(name) && env(name) !== "0" && env(name)!.toLowerCase() !== "false";
  if (on("CLAUDE_CODE_USE_FOUNDRY")) return { label: "Microsoft Foundry", via: "cloud" };
  if (on("CLAUDE_CODE_USE_BEDROCK")) return { label: "Amazon Bedrock", via: "cloud" };
  if (on("CLAUDE_CODE_USE_VERTEX")) return { label: "Google Vertex AI", via: "cloud" };
  const email = readJson(path.join(home(), ".claude.json"))?.oauthAccount?.emailAddress;
  if (typeof email === "string" && email) return { label: email, via: "account" };
  if (existsSync(path.join(home(), ".claude", ".credentials.json"))) return { label: "Claude account", via: "account" };
  if (env("ANTHROPIC_API_KEY")) return { label: "Anthropic", via: "key" };
  return null;
}

function codexAccount(): ComputerAccount | null {
  const dir = process.env.CODEX_HOME || path.join(home(), ".codex");
  const auth = readJson(path.join(dir, "auth.json"));
  if (auth?.tokens?.id_token) {
    // The ID token's payload names the account (its email); the token itself goes nowhere.
    const payload = String(auth.tokens.id_token).split(".")[1];
    const email = payload ? JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))?.email : null;
    return { label: typeof email === "string" && email ? email : "ChatGPT account", via: "account" };
  }
  if (auth?.OPENAI_API_KEY || process.env.OPENAI_API_KEY) return { label: "OpenAI", via: "key" };
  return null;
}
