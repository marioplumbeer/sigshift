# CLAUDE.md

Guidance for Claude Code when working in this repository.

## Commands

- `npm install` installs dependencies.
- `npm test` runs the tests. Run it before every push.
- `DATA_DIR=./data npm start` runs the server.

Node 24 or newer runs the TypeScript directly, in strip-only mode: no enums, no constructor parameter properties.

## Change discipline

- A change addresses one concern. If unrelated problems are solved or unrelated features are added together, split them.
- A refactor never ships together with new behavior. If a feature needs a refactor first, the refactor is its own PR.
- New behavior is covered by tests in the same PR. Test names state the behavior a user can observe.
- Do not refactor existing code as part of a bugfix or feature.
- One concern per commit.
- Do not change tooling, configuration or the workflow (`package.json`, `Dockerfile`, `compose.yaml`, `.gitignore`) without Mario's explicit yes. Say what changes and why, then wait.
- Do not add or update a dependency without Mario's explicit yes.

## Design

- SOLID, DRY, OOP, KISS, YAGNI. Prefer composition over inheritance.
- Give each class one reason to change. New behavior goes in its own class, with thin touch points in existing classes.
- Pass dependencies in (database, clock, readers), so tests need no container.
- Add an abstraction only when two implementations exist, or a layer boundary needs one.
- Build objects in one place, `src/server.ts`. Other modules do not construct core objects.
- Layers run top-down: HTTP and MCP call the service, the service calls the classes below it. Nothing calls upward.
- Name predicates as questions (`isRequester`, `shouldEscalate`).
- Write a comment only when it says something the code cannot: why, a constraint, a trade-off. Describe only what is current, never earlier versions.

## Pull requests

- Open PRs as drafts.
- PR descriptions have three headers: Problem, Solution, Testing. Keep each short, in business language.
- Stack PRs only when the code requires it, and say which PR it builds on.
