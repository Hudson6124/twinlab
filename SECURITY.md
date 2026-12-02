# Security

TwinLab runs other people's code (test suites, build scripts, agent-chosen commands) inside a sandbox. Holes in that sandbox are the most important bugs this project can have.

## Reporting

Please report sandbox escapes, ways to modify a lab's source folder, or ways to read files on the deny list privately through GitHub's **Report a vulnerability** button (Security tab) rather than a public issue. Include the platform, Node version and a minimal reproduction.

## What the sandbox promises

- Experiment commands can write only inside their own run folder.
- They cannot read the deny list in the README's "Safety model" section, or any `.env*` file.
- They have no outbound network unless the lab owner ran `twinlab network on` (or created the lab with `--online`).
- Changes (`write`, `replace`, `json`, `delete`, `patch`) cannot land outside the copy, including through symlinks.
- Over MCP, an agent cannot apply changes to the real source, enable the network, or delete labs.

## What it does not promise

- Confinement on platforms without Seatbelt (macOS) or bubblewrap (Linux). TwinLab says `isolation: none` there.
- Protection of files outside the deny list from being *read*.
- Protection from side effects on remote services when the network is on.

For hostile code, run TwinLab inside a VM or container.
