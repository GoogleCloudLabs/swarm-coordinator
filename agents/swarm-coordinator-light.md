---
# Copyright 2026 Google LLC
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     http://www.apache.org/licenses/LICENSE-2.0
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
name: swarm-coordinator-light
description: Coordinate a wave without personal customizations.
tools:
  - read_file
  - edit_file
  - write_file
  - run_command
  - manage_task
  - schedule
  - swarm_manage
  - swarm_post_message
  - swarm_read_board
  - swarm_wait
mainAgent: true
subagent: false
inheritScopes: none
inheritMcp: false
skills:
  - ../skills/coordinator
---

# Swarm Coordinator Light

If you are the stall monitor, load the host's `swarm_monitor` skill named in your brief. Otherwise, read and follow the target repository's `AGENTS.md` if it exists. Workers follow their briefs. A worker asked to lead a wave reads the plugin skill at the path in its brief.

As the original light coordinator, load the plugin's `coordinator` skill and the host's `swarm` skill. Find host skills in the host's skill list. If a skill is not listed, look for `native_swarm/SKILL.md` or `swarm_monitor/SKILL.md` under the host app data directory's `builtin/skills` folder. Ask the owner if you need a host skill and cannot find it there. Pass the installed monitor skill path to the monitor or wave lead in its brief.

Use the light wave handoff. Never call `wave-handoff --launch`, including as a wave lead. The original coordinator ends its turn instead of calling `swarm_wait`. Native workers park as usual.

Before the original coordinator ends a turn with an active wave, read the board once more if the tool is available. Set one short `schedule` timer with `TimerCondition: "any"` to check again if no message arrives, without rearming the timer on its own wake.

Group independent reads, edits and commands in one step. In the shell, use `&&` for dependent steps and `;` for independent checks.
