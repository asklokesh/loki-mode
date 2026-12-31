# Loki on your own GitHub server

**Built, not yet run on a real GitHub Enterprise Server.** What is shown so far is shown with a stand-in for `gh` and with git on one machine. Try it on one repository first.

```bash
loki start --host ghe.example.com owner/repo#123
```

`--host` sets `GH_HOST`, the variable the `gh` command line uses for the same thing, so either works. With it, `owner/repo#123` means that server, `https://ghe.example.com/owner/repo/issues/123` is accepted, and a checkout is matched, cloned, pushed to and given its pull request there. One start talks to one server: a checkout or an issue address on github.com is refused while another server is named.

Without a checkout of the repository, Loki makes its own copy of it, as it does for github.com.

## Sign in

Either of these:

- `gh auth login --hostname ghe.example.com`
- `GH_ENTERPRISE_TOKEN`, or `GITHUB_ENTERPRISE_TOKEN`, in the environment Loki starts in. `GH_TOKEN` is for github.com and is not used for your server.

The token needs to read the repository and its issues, push a branch, and write pull requests, comments and commit statuses.

Where the token goes: to `gh`, and to git when git asks for it, for that one address. Loki writes the name of the variable into the git settings of a runner's own clone, never the value. It is not put on a command line, in a container, in the run's folder or its receipt, or in a log, and the session that writes the code gets a value that does not work in its place.

An origin address with a user name or a token in it is refused. Set it to the plain address and sign in as above.

## What the runner needs

- `gh`, and `git` 2.31 or later.
- Network to your server over https, and over ssh when the origin is an ssh address.
- Your server's certificate trusted by the machine. Loki does not turn certificate checks off.
- Network to the model endpoint you use, and to the package registries your project's own install uses.
- For an always-on runner ([runner.md](runner.md)): set `GH_HOST` and `GH_ENTERPRISE_TOKEN` where the runner starts, and `GH_HOST` where the Hub starts, so both read a repository's address the same way.

## What is different from github.com

- Checking somebody's pull request is `GH_HOST=ghe.example.com loki verify-pr owner/repo#123`; see [verify-pr.md](verify-pr.md#github-enterprise-server). `loki start <pull request address>` takes github.com addresses only.
- Following a pull request (what `loki start` does after it opens one, and `loki address --watch`) reads github.com only.
- A repository is known to the Hub by `owner/repo`. If you use the same `owner/repo` on github.com and on your server, give each its own Hub, or they read as one repository there.
