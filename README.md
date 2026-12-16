# sigshift

A small local kanban board that Claude sessions use through MCP. One container, no login, data kept in the `./data` folder next to `compose.yaml`.

`data/kanban.db` is the SQLite database and `data/media/` holds uploaded files. Back up by copying the folder (stop the container first for a clean copy). `data/` is git-ignored.

## Run

```bash
docker compose up -d --build
```

- Board: http://localhost:7410
- MCP endpoint: http://localhost:7410/mcp (streamable HTTP)
- Bound to `127.0.0.1` only. Requests with a foreign `Host` or `Origin` are refused, so other websites cannot click Approve.

## Connect Claude Code

```bash
claude mcp add --transport http --scope user sigshift http://localhost:7410/mcp
```

## How a task moves

Stages: Backlog, Design, Build, Evals, Review, Deploy, Post-deploy, Done.
Design, Build, Evals, Review and Post-deploy end in an approval gate.

Drag a column header on the board to reorder it. The **Columns** button renames them (and reorders with arrows). Backlog stays first and Done last. The order is the workflow: approving a column moves the task to the next one. Send back goes to Build when Build comes earlier, otherwise the column repeats. Names and order are saved in the database and returned to Claude (`stage_label`, `next_action`). The same settings are available at `GET`/`PUT /api/columns` (`{"labels": {"design": "Plan"}, "order": [...]}`).

| Gate status | Who sets it | Meaning |
|---|---|---|
| `working` | Claude | Doing the stage's work |
| `awaiting_approval` | Claude (`request_approval`) | Finished, waiting for Mario |
| `changes_requested` | Mario (Send back, note required) | Redo the stage |

Mario approves from the board. Claude has no approve tool. With Auto-run on, gates pass by themselves and the board marks them as auto-approved.

Every task read returns `next_action`, the one instruction Claude should follow. After `request_approval`, Claude calls `wait_for_approval`, which returns as soon as Mario acts. If the session is gone, Mario reopens it with Open session and Claude reads `get_task`.

## Boards

Each task lives on one board, so work can be kept apart (for example a Bugfix board and a Features board) and a Claude agent can be pointed at one of them. Mario creates, renames and deletes boards with the **Boards** button; the switcher in the header picks the board on screen. All boards share the same columns.

- Claude passes the board name: `create_task { board: "Bugfix" }`, `list_tasks { board: "Bugfix" }`, `update_task { board: "Features" }` to move a task. Names are case-insensitive. An unknown name is refused with the list of real boards.
- Without a name, a task goes to the first board (marked as the default in `list_boards`).
- Subtasks stay on their parent's board; moving a task moves its subtasks.
- A board can only be deleted when it has no tasks, and the last board cannot be deleted.
- REST: `GET`/`POST /api/boards`, `PATCH`/`DELETE /api/boards/:id`, `GET /api/tasks?board=<id or name>`.

## MCP tools

`list_boards`, `list_tasks`, `get_task`, `create_task`, `update_task`, `claim_task`, `log_progress`, `attach_media`, `request_approval`, `wait_for_approval`, `advance_stage`. Reviewer tools: `register_reviewer`, `list_pending_reviews`, `get_review_context`, `submit_review`.

The server sends Claude a short set of instructions when a session connects: pick a board, create or find a task, claim it, never start work without a task, and ask for approval at the end of each gated stage. It also tells agents that a reviewer agent may decide first on a board set that way, and that a session Mario asks to review work uses the `reviewer` prompt. Rules that belong to one person or one agent (for example "this agent works the Bugs board") go in that repository's `CLAUDE.md`, not here.

`claim_task` links the session. Pass `host_session_id` (`$CLAUDE_CODE_HOST_SESSION_ID`, looks like `local_...`) so the board can open the session, and `resume_session_id` (`$CLAUDE_CODE_SESSION_ID`) for `claude --resume`. A task owned by another session is refused unless `swap: true`.

## Agent review

Another agent can check a request and approve it, send it back, or escalate it to you. You decide per board whether that counts.

Set it in **Boards**, under **Human in the loop** for each board, or with `PATCH /api/boards/:id` and `{"review_mode": "always"}` or `{"review_mode": "when_escalated"}`. It applies at once, with no restart.

| Setting | What a reviewer's verdict does |
|---|---|
| `always` (default) | Nothing moves. The verdict shows on the card as a recommendation, and you approve every gate. |
| `when_escalated` | Approve moves the task on, deny sends the stage back with the reasons, escalate leaves it waiting with "Needs you" and the reason on the card. |

Rules:
- The agent that asked for an approval can never review it. The board compares session ids and names.
- A verdict belongs to one request. A verdict for an older request is refused.
- After 3 agent denials of one stage, a further deny goes to you instead.
- Your own Approve and Send back always work, and the log shows who decided.

Start a reviewer with the MCP prompt `reviewer` (in Claude Code: `/mcp__sigshift__reviewer`). It registers, lists the pending requests, and checks each one. It uses `register_reviewer`, `list_pending_reviews`, `get_review_context` and `submit_review`; every call after `register_reviewer` carries the token it returned.

The session ids are given by the agents themselves, so this guards against mistakes, not against an agent that invents ids. The web API (what the board page calls) has no login and can still approve.

## Token usage

Each task page shows the estimated tokens spent on it, with a row per model, and the card shows the total ("No usage recorded" when there is none). Every task read (`get_task`, the web API) includes `usage`: the estimated tokens spent on the task, with a row per model (the exact model id, such as `claude-sonnet-5-5`): input, output, cache read, cache write and total. It is `null` when nothing is recorded.

The numbers are an estimate. The board reads the whole Claude Code transcript of every session linked to the task and adds it up. A session that worked on several tasks counts in full on each of them, so do not add the tasks of one session together.

Set `CLAUDE_PROJECTS_DIR` in `.env` to your transcripts folder (for example `/Users/you/.claude/projects`); `compose.yaml` mounts it read-only. Only the model name and the token counters are read. A model call written to the transcript in several pieces is counted once. Without the folder, no usage is shown.

## Develop

```bash
npm install
npm test
DATA_DIR=./data npm start
```

Node 24 or newer. No build step: Node runs the TypeScript directly and uses its built-in SQLite.
