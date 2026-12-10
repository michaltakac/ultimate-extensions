# Ultimate extensions

Personal extensions for [Ultimate](https://github.com/HazAT/ultimate), each installable on its own. They are user
extensions built on Ultimate's public extension API (facets, documents, actions, services and the `@/sdk`); none
changes Ultimate itself.

| Extension                         | What it does                                                                                       |
| --------------------------------- | -------------------------------------------------------------------------------------------------- |
| [compute](compute)               | Machines (this server, ssh hosts, RunPod pods) with live load graphs, and the jobs on them with cost. |
| [docs](docs)                      | Docs app: the repo's Markdown and PDFs and the project's reports; edit, add, delete, comment.  |
| [ephemeral](ephemeral)            | An `ephemeral` tool: a throwaway agent runs one task in a bwrap sandbox that is deleted afterwards. |
| [project-rail](project-rail)      | A rail of tiles at the window's left edge, one per running Ultimate project, grouped by machine.   |
| [pull-requests](pull-requests)    | Review and merge the project's open GitHub pull requests without leaving Ultimate.                 |
| [secret-request](secret-request) | A `request_secret` tool: a masked card writes an external service's keys into a dotenv file.     |
| [restart-projects](restart-projects) | Restarts every other running Ultimate project on this machine, one at a time.                      |
| [subscriptions](subscriptions)    | Claude, Ollama Cloud and Codex subscription usage in the Agent sidebar's Plans block.              |
| [waiting-on-you](waiting-on-you) | Inbox rows for MCP servers that need a sign-in or a key, and this project's to-dos for you. |
| [sync](sync) | Git sync chip: the checkout against its upstream; pull, push, open a PR. |
| [theme-sync](theme-sync)          | Light/dark theme shared by every Ultimate project on this machine, switched live.                  |

Each extension's README lists what it needs and its settings. `pull-requests` needs the `gh` CLI logged in;
`subscriptions` reads usage through the providers' own logins and keys, which never leave the machine.

## Install

```shell
git clone https://github.com/marospekarik/ultimate-extensions ~/ultimate-extensions
mkdir -p ~/.ultimate/extensions
ln -s ~/ultimate-extensions/<name> ~/.ultimate/extensions/<name>
```

Ultimate loads a new user extension within seconds, in every project; no restart. Uninstall with
`rm ~/.ultimate/extensions/<name>` (it removes the link, not the clone).

## Update

```shell
git -C ~/ultimate-extensions pull
```

No restart: Ultimate reloads an extension when its files change.

## Licence

[Apache 2.0](LICENSE). Provided as is, without warranty.
