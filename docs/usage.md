# Using Symbio

How to install, start and run Symbio, and work with a team. For every feature in detail, see
[features.md](features.md); for settings and where data lives, [configuration.md](configuration.md).

## Installing

One line, with nothing installed first (not even Node.js):

```powershell
irm https://symbio.linkzy.dev/install.ps1 | iex     # Windows (PowerShell)
```

```sh
curl -fsSL https://symbio.linkzy.dev/install | sh   # macOS and Linux
```

It puts a private copy of Node.js in `~/.symbio/node` (the official one from nodejs.org, checked
against its published checksums; other programs don't see it), Symbio in `~/.symbio/app`, and `sym`
on your PATH. On Windows it also adds Symbio to the Start menu and the desktop, and installs git if
it's missing (helpers then work in parallel in their own copies; Windows may ask for permission).
Then it starts Symbio. No admin rights are needed for the rest. Symbio keeps updating itself from
npm as usual; running the line again repairs the install, or brings a newer Node.js when a release
needs one.

Options go before the line as environment variables: `SYMBIO_VERSION` (a version instead of the
latest), `SYMBIO_NO_GIT`, `SYMBIO_NO_SHORTCUT`, `SYMBIO_NO_PATH`, `SYMBIO_NO_START` (each `=1`), and
`SYMBIO_UNINSTALL=1` to remove what it installed (your projects and Symbio's data stay; delete
`~/.symbio` to remove those too):

```powershell
$env:SYMBIO_UNINSTALL = "1"; irm https://symbio.linkzy.dev/install.ps1 | iex
```

```sh
curl -fsSL https://symbio.linkzy.dev/install | SYMBIO_UNINSTALL=1 sh
```

If you already have Node.js 22 or newer, npm works too, and `sym` updates the same way:

```sh
npm install -g symbio
```

The installer finds a copy installed this way and updates it in place instead of adding a second one.

**Windows PowerShell 5 says "running scripts is disabled on this system"?** That's Windows' default
for script files (execution policy *Restricted*), and npm installs its commands as scripts there
(`npm.ps1`, `sym.ps1`). Either type `npm.cmd` and `sym.cmd` instead, which always work, or allow your
own scripts once (Microsoft's recommended setting for your user; nothing else changes):

```powershell
Set-ExecutionPolicy -ExecutionPolicy RemoteSigned -Scope CurrentUser
```

The one-line installer doesn't need either: it runs without scripts and adds `sym` as `sym.cmd`. The
agents don't either: Symbio lets the PowerShell it starts for them run local scripts (only in those
processes), so their `npm install` works on such a computer too.

## Starting Symbio

```sh
sym                  # starts Symbio in the background and opens it in your browser
```

Symbio opens its page with a private key in the link (it also prints the link). The browser
remembers the key, so after that `http://127.0.0.1:4310` is enough. The key stops other programs
on your computer, including the agents, from using Symbio's API behind your back.

| Command | |
|---|---|
| `sym` | Start Symbio in the background and open it (or just open it, if it's running). Closing the terminal doesn't stop it. |
| `sym stop` | Stop Symbio. Agents that were working pick up where they left off on the next start. |

Closing Symbio's window leaves it running in the background, so agents keep working while you're
away. Settings → This computer → *Running Symbio* turns it off now, or makes closing the last window
turn it off (about two minutes later, once nothing is working: agents that are working finish first,
and scheduled work or remote access keep it on).
| `sym status` | Whether it's running, the agent runtimes' state, and each project's agents. |
| `sym open` | Open Symbio in the browser. |
| `sym logs` | The last lines of the log (`~/.symbio/logs/symbio.log`). |
| `sym doctor` | Check Node.js, git, the installed agent runtimes, the port and model providers. |
| `sym run` | Run in the foreground, with the log in the terminal. |
| `sym remote` | Open a temporary link and access code to use Symbio from another device (see below). `sym remote off` closes it. |
| `sym update` | Install the latest version and restart Symbio, once no agent is working (`--now` doesn't wait). |
| `sym update --to 0.9.0` | Install that version instead, e.g. to go back after a release that broke something; automatic updates then skip the version you left and resume with the next release. |

**Updates.** Symbio checks for new versions and, by default, installs them by itself while the team
is idle: never while an agent is working or waiting for you, or while remote access is on. It backs
up first, restarts in a minute or two, and tells you in Messages. In Settings → Updates you can
choose to be only told instead, or turn checking off, and see what's new. If a release breaks
something, `sym update --to <version>` goes back to the one before.

**From another device.** `sym remote` opens a temporary Cloudflare link to your Symbio and prints it
with an access code. Open the link anywhere (phone, another computer), enter the code, and you're
in. In Settings → Remote access, one button copies the link and code together and another shares them
(to e-mail them to yourself, say). A banner shows it's on, with a button to turn it off; after 10 wrong codes it turns off by
itself. Whoever gets in controls your agents, so keep the link and code to yourself. Details in
[docs/security.md](security.md#remote-access-optional).

`symbio` works too, as the long name of `sym`. To run from a clone instead: `npm install`,
`npm run build`, then `npm link` once to get the commands.

## Your first project

1. **Get started.** The first time, the Projects page asks only what's still needed: what your
   agents run on (an agent runtime: OpenCode, GitHub Copilot CLI, Claude Code or Codex), the one
   already on your computer as it's set up, or a fresh copy for Symbio (in its own folder, which
   doesn't touch yours); and a sign-in, for a runtime that needs one. As soon as one is ready
   (OpenCode is, with its free models), it just offers your first project. Later, all of it is in
   **Settings → Agent runtimes**. Connecting the models:
   - **OpenCode:** its free models work right away, with no account or key. For others, in
     **Settings → Model providers**, add a provider with an API key or a browser sign-in, and
     remove the ones you don't use so the model list stays short.
   - **GitHub Copilot CLI:** sign in with GitHub from its card (or Symbio reuses your
     `copilot login`). Models you added to the Copilot CLI with your own key show up too. A
     `copilot` already on your computer can't run Symbio's agents (Symbio needs the version its
     SDK was built with), so Symbio installs its own copy; your sign-in works with both.
2. **Create a project.** On the Projects page, click **New project**:
   - **Folder:** browse for or paste a folder. An empty folder starts a new project; an existing
     one is studied first. Symbio offers to set up git if the folder doesn't have it.
   - **Models:** pick the agent runtime (among the installed ones) and the models agents may use
     (the free ones are chosen for you when there are some); the crown marks the ones core may use.
   - **More options** (closed until you open it): how much process (**Light**, the default, or
     **Thorough**), where the project documentation goes (in the project, or private), a rules
     register (on with Thorough), and which connections (GitHub, Azure DevOps, servers) the agents
     may use.
3. **Talk to core.** Describe what you want. In a light project core answers with what it
   understood and what it would do, and you pick how to start, above its chat box: **Go ahead**
   (plan and start now), **Brainstorm** (talk it through in the chat first), a **Briefing** (the
   questions together; your answers become a spec) or **Grilling** (rounds of questions until
   nothing is open). Or just write what you want instead. If you don't pick, core goes ahead on its
   own after five minutes, so a team left alone keeps working. By default a new project runs on its
   own: what core decided for you shows in **Needs you**, to keep or change. In the project's
   **Settings → How core runs the project** you can switch between Light and Thorough, have core
   ask and wait instead (the plan then waits for your approval in the **Plan** tab, with a *Review*
   badge), choose briefings or grilling for its questions, and write what the team may do without
   asking.
4. **Watch and steer.** Helpers appear in the sidebar as core creates them. Click any agent to read
   its conversation or message it directly, change its model from its header, or stop and restart
   it. The **Office** tab shows the team at work, with all the traffic between agents. To move the project to another agent
   runtime later: its **Settings → Agent runtime**.
5. **Answer what needs you.** Questions, decisions, approvals and permission requests show up in
   **Needs you** (top right) and in the relevant chat.
6. **Be told when you're away.** In **Settings → Notifications**, allow notifications in the
   browser, and turn on Telegram, ntfy, a webhook or e-mail to hear about it on your phone or in
   your inbox (each has a *Send a test*). A project's own settings choose what it sends: everything,
   only what needs you, or nothing.

## Words used in the app

| Term | Meaning |
|---|---|
| **core** | The project's lead agent. It plans, delegates, reviews and merges; it coordinates rather than doing the work itself. |
| **Helper** | An agent core creates for a piece of work. It works in its own git worktree (branch `symbio/<name>`) or, if the project is set to, in the project folder itself. |
| **Shared asset** | Something more than one agent could change. Access goes through core: request, grant, release. |
| **Connection** | A GitHub account, Azure DevOps organization, server (SSH, SFTP) or FTP account agents can use through Symbio, without ever seeing its credentials. |
| **Allowed models** | The models a project's agents may run on. If one fails, agents fall back to the next. Some can be kept for core only, and core can be limited to some. |
| **Needs you** | Everything waiting for you: questions, decisions to keep or change, approvals, work to review. |
| **Done when** | A task's checks for being finished: the helper reports against them, and a reviewer checks them. |
| **Skill** | A method an agent loads when a task calls for one (a review, a briefing, a writing style). |

The full list, with the Portuguese names, is in [glossary.md](glossary.md).
