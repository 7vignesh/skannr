# Security policy

## Reporting a vulnerability

Please report suspected vulnerabilities privately through GitHub's [private vulnerability reporting](https://github.com/7vignesh/skannr/security/advisories/new). Do not open a public issue for a security problem.

Include the skannr version (`skannr --version`), Node.js version, operating system, a minimal reproduction, and the impact you observed. Redact API keys and any source code you do not want to share. We will coordinate a fix and disclosure through the private advisory.

## Local-first security model

Skannr is a local CLI and MCP server. Its core question, skeleton, cache, risk, and report commands read files from the repository you select. They do not upload source code to a skannr service.

Some optional features cross a network boundary:

- `skannr guard` sends the changed code and caller/callee context to the provider you select. That can be a provider CLI, a local Ollama instance, or the Gemini/OpenAI API using your key.
- `skannr agent` sends retrieved skeletons and your questions to the Gemini API.
- Optional scanners have their own boundaries: osv-scanner sends package names and versions to osv.dev, while semgrep downloads rules from semgrep.dev on first use. Neither sends source code.
- Telemetry, when enabled, sends command flags, an anonymous install id, and skannr/Node/OS versions. It does not send code, questions, or file paths. The README describes when it is enabled and how to turn it off.

Treat provider CLIs, Ollama endpoints, API keys, and scanner binaries found on `PATH` as part of your trusted computing base. Do not run guard against sensitive code with a provider you would not trust with that code.

## Repository parsing and MCP trust boundaries

Repository contents are parsed as data; skannr does not execute the files it scans. TypeScript is parsed with ts-morph, and Python, Go, Rust, and Java use tree-sitter WASM grammars. Parser failure falls back to a raw excerpt instead of executing the file. Skeletonization refuses files larger than 2,000,000 bytes.

The MCP server is a stdio server for the client you configure. Treat that client as trusted: tool calls choose the repository roots to inspect, and the guard tool can invoke a configured review provider.

The file-reading tools `get_file_skeleton` and `read_symbol_range` resolve the requested path and symlinks, require the result to be a file inside the supplied root, and reject paths outside it. `read_symbol_range` returns at most 1,000 lines per call. These checks reduce accidental or tool-driven path escape; they do not make an untrusted repository safe to open in other tools.

## Release integrity and npm provenance

Tagged `v*` releases publish from `.github/workflows/publish.yml` using npm Trusted Publishing over GitHub OIDC. The workflow has `id-token: write` only on the publish job and does not use a stored npm token. The tag must exactly match `v` plus the version in `package.json`.

Published packages include npm provenance attestations. To verify registry signatures and provenance attestations for the packages in your project, run:

```bash
npm audit signatures
```

You can also inspect the attestation metadata for a release:

```bash
npm view skannr@<version> dist.attestations
```

Provenance links an artifact to its source repository and build workflow. It is evidence about how the package was built, not a guarantee that the code is free of vulnerabilities.

## Supported versions

Security fixes target the latest published minor release. Please reproduce reports against the latest version before reporting when possible.
