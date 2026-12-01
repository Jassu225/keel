# ks-suite

A dependencies-only bundle: installing it installs and enables `keel`,
`keel-board` and `ks-karmasuite` (KarmaSuite's project profile: its skills and
Neon guard). For a project that is not
KarmaSuite, install `keel` on its own.

```bash
cd <your KarmaSuite checkout>            # per project, never user-wide
claude plugin marketplace add <path or URL of this repo>
claude plugin install --scope local ks-suite@karmasuite
# then, in Claude: /keel:setup
```

`keel-master` and `keel-browser` are on-demand plugins (`defaultEnabled: false`) and are never
installed: `claude-keel-master` and `claude-keel-test` load them for their own session only, with
`--plugin-dir` from the keel marketplace's copy of the repo (any machine that has the
marketplace has them). An installed copy would block that, so `keel-setup doctor` warns about one.
