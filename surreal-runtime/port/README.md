# Port (port.io) design for the board: nothing applied

Read-only check of the Port org (EU, org "mplsjohnnycage"): 26 blueprints, 9 scorecards, no board_* blueprints.
Relevant existing blueprints we relate to instead of duplicating: projectDeployment (deploys), sourceRepository (repos),
deliveryBoardLane (board lanes), taskExecutionContract, deliveryProject, hostingProject. There is no "Port US" connector here.

Would create (order matters):
1. blueprints.json, POST in order: board_actor, board_channel, board_commit, board_pull_request, board_task, board_message, board_schedule
2. patches/01-board_channel-open-tasks.json: PATCH board_channel, adds an "open tasks" count (needs board_task to exist first)
3. scorecards.json: board_task_hygiene. Bronze: has owner. Silver: completed tasks link evidence (commit, PR or deployment); blocked tasks say why. Gold: linked to an execution contract.
4. permissions.json: everyone reads; only the sync's machine credential (Admin) creates, updates or deletes board entities.

Ids: Port identifier = "board-<board>-msg-<id>" for tasks/messages, "board-actor-<actor id>" for actors,
"board-<board>-ch-<path>" for channels. SurrealDB keeps it in port_entity_id (record board_message:<id>), so it's stable both ways.

Sync (live-to-port.mjs, dry run): LIVE SELECT on board_message + board_needs -> upsert by identifier (Port upsert=true),
skip if unchanged. Needs before it goes live: checkpoint on board_a2_event idx (LIVE has no replay), catch-up query on start,
a Port machine credential in env, and Johnny's ok.
