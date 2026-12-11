# Contributing to Agent MCP

Thank you for helping build the open standard and runtime for live, self-improving Agent MCPs.

## Ways to Contribute
- **Reference Agent MCPs:** Share reusable specialist wrappers (Figma/Design, Supabase, Stripe, DoorDash, GitHub, Salesforce, etc.) under `examples/`.
- **Spec Improvements:** Propose refinements to `SPEC.md` and `schemas/` via GitHub Issues or Pull Requests.
- **Model Adapters & Harness Features:** Improve provider support, eval runners, and upstream MCP proxying.

## Contributor License Agreement (CLA)
By submitting a Pull Request or other Contribution to this repository, you agree that:
1. Your Contribution is licensed under the **Apache License, Version 2.0** (matching `LICENSE`).
2. You grant the project maintainers a perpetual, worldwide, non-exclusive, royalty-free, irrevocable license (including sublicense rights) to use, distribute, and relicense your Contribution as part of this project and any companion commercial or open-core distributions, while preserving your copyright ownership.
3. You represent that you have the legal authority to grant these rights and that your Contribution does not knowingly infringe third-party intellectual property.

## Development Workflow
```bash
npm install
npm run build
npm test
```

Please keep commits focused, include tests for new harness or protocol behavior, and run `npm run typecheck && npm test` before opening a PR.
