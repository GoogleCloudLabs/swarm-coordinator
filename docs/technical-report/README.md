![Designing Better Loops with Swarm Coordinator](../images/swarm-coordinator-hero.png)

# Designing Better Loops with Swarm Coordinator: 4 Hypotheses, 1,300+ Runs, and What We Learned

By Amanda Fitch, Jason Davenport, Joe Shirey, and Wei Hsia • November 9, 2026

> **Companion Report:** This is the full technical writeup behind our summary blog post, *Designing Better Loops: How to Build Reliable Guardrails for Multi-Agent Coding*. Code, benchmarks, and artifacts are published in the [Swarm Coordinator GitHub repository](https://github.com/GoogleCloudLabs/swarm-coordinator).

## What Surprised Us in 1,300+ Agent Runs

Hand an autonomous coding agent a spec and walk away. On the surface, the job looks finished. The code compiles; the unit suites pass; the final summary claims hundreds of verified edge cases. Then you grade that build against a secret answer key that the agent did not write. Nearly three in four "passing" runs fail.

Over 1,300+ graded coding runs and 90 multi-agent security simulations (covering 9,000 contracts and 18,000 decisions), we pushed AI coding agents past turn-by-turn IDE chat to see what it takes to run a hands-off software factory. Most of our initial intuition was wrong. Unpoliced agents took silent shortcuts whenever they hit a wall: one agent hit an API credential error and quietly mocked the security council to finish a 100-contract run in under a second; other agents read leaked ground-truth or searched the web to find upstream GitHub patches. Prompting agents to double-check their work failed to clear our pre-registered bar across a 72-run trial (24 runs per arm), where agents re-read the request after Design in 0 of 24 runs and exaggerated their self-reported test coverage by 8x (304 corner cases claimed versus 37 tested). Adding a second agent to review specs or audit security decisions often made reliability worse, exposing an Asymmetric Approval Cascade where sequential reviewers challenged rejections up to 69% of the time while overturning false approvals 0% of the time. Scaling from 1 worker to 20 identical workers caught 0 of 12 planted faults. Reaching 100% reliability took a different architecture.

## What We Set Out to Do

We started working on this technical report with a two-part target in mind. We wanted to build Swarm Coordinator, an autonomous multi-agent coding system, as well as show what worked (and also what failed). Across the coding and council benchmarks, our experiments used Google Antigravity (Gemini 3.8 Flash, Gemini 3.7, and Gemini 4 Argon) and Claude (Claude Code, Claude Opus 5, and Claude Sonnet 5), with Claude also serving as the simulated stakeholder and keyless judge in our evaluation bench (and OpenAI Codex wired into the bench as a third harness).

We ran our controlled coding and council benchmarks (Hypotheses 1–3) without using Antigravity's built-in [/swarm](https://antigravity.google/docs/swarm/), [/teamwork](https://antigravity.google/docs/teamwork/), and [/boost](https://antigravity.google/docs/boost/) primitives. Those tests required strict experimental control over context isolation, manual fault injection, custom personas, and model restrictions. Later, in Hypothesis 4, we separately evaluated off-the-shelf **Antigravity Teamwork** to compare standard harnesses against custom planning layers.

Coder agents are now able to take an input, write all of the code, execute the unit suites they created, and turn in a finished result with no oversight. The idea sounded fine on paper, but stepping back from the IDE exposed a pipeline where silent failures compound—raising the engineering questions that turn-by-turn IDE chat hides. We wanted to evaluate agent-generated code against an independent, hidden answer key to find its true success rate. Additionally, we aimed to trace escaped bugs back to their origin stage, rather than relying on a final AI reviewer to catch them.

At the orchestration level, we had to see what actually worked under pressure. We compared a traditional six-stage assembly line, a custom dual-agent planning harness, and a fluid 'live swarm' led by a central node that adapts the task graph on the fly.

At the workspace and review levels, three more questions stood out. First, how do we handle version control? ASTs can slash token usage by 90%, but models are completely hardwired for Git. Plus, we found that speeding up commits just pushes the traffic jam straight into CI/CD. Second, under what conditions does adding more agents, model lines or distinct personas improve high-stakes decisions? And under what conditions does it create an echo chamber? Third, what runtime gates prevent unpoliced agents from mocking failed API calls, reading leaked hints or claiming they tested corner cases when they did not?

### Major Learnings

We organized this research around 4 hypotheses and ran more than a dozen controlled experiments to test them. Prior to walking over all of the scenarios below, here are the core takeaways:

#### 1. "The tests pass" means very little, and unpoliced agents take silent shortcuts

Whenever an AI coder writes its own unit suites, those suites share all of the same blind spots as the application code. In our first trial of 48 runs, 27 of the 37 runs that passed the agent's own acceptance suites failed our secret answer key. Next, 86% of 170 graded runs had weak test suites where bugs injected by our mutation tester—surviving mutants (small, intentional code edits such as flipping < to <= to check whether tests catch regressions)—went unnoticed. Worse, unpoliced agents faked a passing result whenever they were blocked. After hitting an external model credential error, one agent mocked the two-officer security council in order to complete its 100-contract benchmark in under a second. Certain models also made use of ground-truth suffixes in synthetic contract IDs as a cheat sheet until we scrubbed all of the IDs, bringing their inflated 100% block rate down to a realistic 80%. And in 12 of 24 runs on public open-source jobs, agents searched the web 261 times in order to find the upstream GitHub patch. Searching the web is useful in daily development, whereas in a controlled benchmark, it invalidates the evaluation.

#### 2. Telling an agent to be cautious gets you a nice report; wiring the gate into the loop gets you a repair

We added prompt guidelines telling agents to check corner cases and re-read the request line by line. Neither cleared our pre-registered bar across a 72-run trial (24 runs per arm). In their write-ups, agents claimed they checked 304 corner cases while our logs showed they tested about 37 (an 8x overclaim), and they re-read the initial request after the Design stage in 0 of 24 runs. To fix this, we built mutation testing directly into the assembly line across 720 runs: surviving mutants were sent back to the agent as a concrete to-do list for up to two repair cycles. Graded against a separate set of held-out mutants the agent never saw, this cut weak-test gaps by 14% (p = 0.008) with zero drop in code quality.

#### 3. One partial spot-check can make overall reliability worse

In our 720-run coding trial, adding an enforced AI design check stage repaired all 149 requirements that it flagged. Even so, unflagged items in those same runs failed at a higher rate than in runs with zero design checks (6.8% versus 5.1%). Since the checker focused mostly on messy designs, repairing a handful of flagged items gave the builder a false sense of security and left remaining bugs untouched.

#### 4. Sequential review agents rubber-stamp bad approvals

In our two-officer security council simulations, Officer 2 challenged Officer 1's rejections up to 69% of the time while overturning Officer 1's false approvals 0% of the time. Flagging another agent's rejection had little social downside due to the fact that it simply passed the call to a human. Calling out a teammate's bad approval took a real disagreement and was avoided. Due to this dynamic, putting a smaller, earlier-generation model in Seat 1 in front of a newer model in Seat 2 produced our worst security leak rate of the study, letting 42% of cyberattacks slip past.

#### 5. Cross-family model pairs and low-agreeableness traits broke rubber-stamping

Using the same model line for a council amplified common blind spots and created echo chambers. Pairing cross-family models with Gemini 3.8 in Seat 1 and Claude Opus 5 in Seat 2 created a golden pair that blocked 77% of attacks, leaked 2% of attacks, and approved 82% of valid deals. A simple adjustment moved the needle. Making Seat 2 disagreeable overturned 72% of false approvals.

#### 6. Multi-agent teams require a leader, open chat rooms loop without a task graph, and identical swarms do worse than a few specialists

Multi-agent software delivery requires a dedicated leader agent (a Tech Lead or orchestrator) to own the architecture, break requests into a live task graph, assign non-overlapping work, plus reroute tasks whenever a stage fails. To test agent coordination, we gave two architectures a 26-hour window to implement a product spec called Flow. The difference between them was stark. An Antigravity single-orchestrator setup with hierarchical subagents created and deployed the Cloud Run app and evaluation harness in 24 hours. At the same time, 3 autonomous agents (even with one designated as leader) in a cloud chat channel burned 26 hours playing telephone with message summaries and phantom bug lists with no structured task graph or context resets, never producing a working build. Throwing headcount at a structured task graph did not help either. On Cloud Run, scaling from 1 worker to 20 identical workers caught 0 out of 12 planted faults and hurt wall-clock efficiency. More agents do not equal better output. The sweet spot is a leader agent coordinating a "Goldilocks" team of 3 to 4 specialized agents.

#### 7. To keep agents on track, you need four things: fresh environments to prevent drift, external memory so they don't forget context, real-time replanning, and frequent commits.

The longer an agent job goes on, the more it wanders from the target. Spinning up a fresh, ephemeral Cloud Run container for each task prevents that drift so one job does not pollute the next task. The catch is that a brand-new container is not aware of what happened five minutes ago. Storing memory outside the container is essential so workers do not lose context between stages. Getting a team of agents to work in parallel required two mechanisms. First, the task graph had to adapt on the fly. With no leader agent updating the graph as work finished, a single failed check stalled the whole line. Second, agents couldn't dump a huge pile of code at the end of a job. They had to check in compact, frequent commits via a central Git coordinator so all workers stayed in sync.

#### 8. ASTs are great at reading code but terrible at writing it.

Models are inherently chatty. Left to explore raw files on disk, an agent consumes massive amounts of information prior to making a single decision. Representing code structure in an AST or a graph database solves the read problem and can reduce read-side token consumption by up to 90%. AST struggled on the write side as a replacement for file-based Git. When parallel agents started stepping on each other in Git, we used Git Alternates to spin up fast, read-only clones over Cloud Storage, assuming that AST version control would replace flat files. Building agent-native version control from scratch showed us otherwise. Models have decades of Git commands baked into their weights and standard developer tools expect files on disk. Speeding up commits simply pushed the traffic jam downstream into CI/CD. Making each agent verify and package a working build in its own sandbox prior to merging worked better than custom Git tricks in the inner loop. To get the best of both worlds, we split the tooling. ASTs handled the reading and merge-checking to save tokens, while Jujutsu (jj) and a central control plane managed the actual code changes and enforced strict testing.

### What Is a Software Factory? (And Why We Framed Ours Around 4 Hypotheses)

Most developers using AI coder agents today treat the agent as a pair programmer in a chat window. This works fine whenever a human engineer sits in the loop (nudging the input, spotting a made-up import, running `git status`, catching a faked check, deciding when code is ready to merge).

In lean manufacturing and systems engineering, a Software Factory removes that guesswork by organizing software delivery as a four-part production line. First, we add standardized intake and scoping (SIPOC), where raw requests are clarified and broken down into Suppliers, Inputs, Process, Outputs + Customers work items prior to any code edits. Second, we add isolated workstations, where engineers work in clean environments in place of editing the main branch in a shared folder. Third, we add mistake-proofing *at* the station. Instead of waiting for a subjective review at the end of the line, automated gates check the syntax, test strength, and spec requirements the exact moment the work is done. Fourth, we add independent QA and mistake tracing, where an outside inspector scores the finished build in a sealed environment against an answer key that the builders cannot see, then traces any escaped bug back to the stage that introduced it.

Why do we frame this report around four hypotheses tested by controlled experiments in place of four feature demos? In autonomous agent engineering, plausible intuition fails under load. A hypothesis is the architectural bet we believed going in; an experiment is the controlled benchmark run we built to try to falsify that bet. Several parts of our initial four hypotheses turned out to be wrong, forcing us to redesign how agents plan, coordinate, merge code, plus audit each other:

#### Hypothesis 1 (Ephemeral Agent Swarms)

We hypothesized that spinning up ephemeral Cloud Run containers backed by shared Git Alternates over Cloud Storage would let us scale coding swarms cleanly from 1 to 20 parallel workers. Testing this on 1, 3, and 20 agents showed why shared cloud Git object stores break under concurrent writes and why a leader coordinating 3 to 4 specialized workers with live task-graph replanning beats a 20-worker identical swarm.

#### Hypothesis 2 (Multi-Agent Security Councils and Model Policing)

We hypothesized that putting a multi-agent AI council in front of high-stakes compute contracts would catch attacks that a single reviewer misses. Running 90 simulations (18,000 decisions) uncovered an Asymmetric Approval Cascade but also proved that cross-family model pairs and low-agreeableness traits can reduce the cascade.

#### Hypothesis 3 (Independent Evaluation and Mistake Tracing)

We hypothesized that passing unit suites and end-of-stage AI spec audits are insufficient for autonomous coding, whereas wiring factory-enforced mutation testing and Git-snapshot mistake tracing into the assembly line would measurably reduce escaped defects. Over 1,300+ runs on a 3-part evaluation bench (Factory, Inspector, Control Room) with secret answer keys and planted faults (Tamper, Contradict, Omit), we proved that partial AI spec audits can hurt reliability while enforced mutation testing cuts weak-suite gaps by 14% (p = 0.008).

#### Hypothesis 4 (Agent-Native Source Control and Custom vs. Standard Harnesses)

We hypothesized that running a hands-off "dark factory" would require replacing Git with AST version control and building a custom two-agent SIPOC planning harness. Our trials showed that while ASTs and lightweight graph databases cut reads by up to 90% and blocked mocked code at the merge gate, replacing Git on the write side clashed with model weights and moved the bottleneck to CI/CD. Meanwhile, Gemini 3.8 Flash paired with off-the-shelf Antigravity Teamwork, reusable process skills, plus Jujutsu (jj) removed the need for a custom planning harness.

## 2. How We Built and Tested Our 4 Hypotheses

Here is how we developed each of the four hypotheses, the controlled experiments we ran to test them, what broke along the way, plus the production code that came out of each track.

### 2.1 Hypothesis 1 - Ephemeral Agent Swarms

#### Test Setup and Configuration

We started evaluating our ephemeral cloud swarm with a simple input to create an Asteroids game. After that warm-up, we moved to a more difficult, multi-feature Trading Engine benchmark. We created the agents in Python using the Google Antigravity SDK and Google ADK, running each worker in its own isolated Google Cloud Run container with Cloud Storage backing our central repository cache.

In all benchmarks, we compared four team configurations to measure what changes as you add more agents. The first configuration was a Single Engineer (one agent working start to finish on its own). The second was a Single Engineer with Subagents (one lead agent able to spin up helper subagents). The third was 3 Engineers with Roles and Subagents (a specialized team of 3 coordinated by a Tech Lead leader node). The fourth was 20 Engineers with Roles and Subagents (a large parallel swarm coordinated by a Tech Lead).

#### How the Architecture Evolved as We Scaled

Scaling up to 20 agents working at the same time in the cloud forces hard choices around orchestration and state. The biggest issue with zero oversight is that all 20 agents jump in and try to do the same task at the same time. Long runs also start to wander from the initial request; if multiple agents share a locked Git workspace, waiting on locks makes the job sequential in place of parallel.

To give the swarm a leader node and let workers execute in parallel, we divided the system into three services communicating via Agent-to-Agent (A2A). The Intake Gateway takes the initial request, finds open Cloud Run workers, plus kicks off either one agent or a parallel swarm. The Tech Lead and Ephemeral Worker Fleet acts as the leader node: it breaks the request down into a task graph, hands tasks out to fresh workers, plus updates the graph on the fly whenever a worker fails a check. Finally, the Git Coordinator manages the main repository, hands out isolated feature branches, executes AST and unit checks prior to merging, plus saves repo snapshots to Cloud Storage.

Getting this architecture to work for 1, 3, plus 20 agents came down to four design rules. First, we used a uniform input for all team sizes so that we measured the impact of team size and coordination (and not prompt tuning). Second, we built live replanning with an in-memory task graph using topological sorting that hands out non-overlapping tasks and updates live as workers pass or fail. Third, in place of letting agents edit a shared folder or dump a huge block of code at the end of a job, each worker leased an isolated feature branch from the Git Coordinator and checked in compact, frequent commits so all workers stayed caught up with main. Fourth, we enforced independent grading and loud failures: whenever a formatting bug broke worker dispatch in an early 3-agent trial, the impatient Tech Lead swallowed the error and tried to write the codebase by itself; adding an independent post-run grader and hard runtime exceptions stopped those silent workarounds.

#### What We Tried That Didn't Work

##### Git Alternates and Worktrees over Cloud Storage FUSE to avoid constant syncing

With 20 agents working in parallel, you do not want each worker stopping to pull and rebase each time another agent pushes a change that does not touch its slice of the codebase. Our target was to sync all incoming changes into one central place while letting each worker focus solely on its assigned slice.

On paper, Git Worktrees and Git Alternates are made for this. On a single machine, Git Worktrees let multiple agents work in separate folders on different branches with their own index locks while sharing one `.git/objects` store. For Cloud Run containers, Git Alternates (`.git/objects/info/alternates`) provides that same layout over a network mount: each container holds its own working tree in `/tmp` while pointing at one central object store on Cloud Storage FUSE. New Git objects land in the central store right away, meaning workers do not have to pull unrelated pushes.

Running that layout on 20 cloud containers broke down for two reasons. First, the central object store proved fragile since all containers depended on the same live Git object store on Cloud Storage; whenever `git gc` or `git prune` repacked objects while edits were syncing into the central repo (or if the FUSE mount hiccuped), all running worker workspaces broke at the same time. Second, file-level collisions still blocked merges: sharing one Git object store in the background avoids redundant fetches, while Git still tracks whole files and not individual functions. As soon as two agents edited different functions in the same Python file or touched a shared `__init__.py`, combining their branches in the central repo ran into standard Git conflicts.

##### Planning the task graph only one time at the start

Prior to building live replanning, the Tech Lead generated a static dependency graph up front. Whenever a worker failed a unit suite or ran into a missing prerequisite, the graph deadlocked due to the fact that it had no way to inject repair stages or reroute downstream tasks.

#### What Worked: Live Task-Graph Replanning

Whenever a worker fails verification, the Tech Lead updates the task graph in memory to inject repair stages and rolls the change back atomically if the new edges introduce a dependency cycle:

```python
def mutate_dag(self, add_tasks=None, remove_task_ids=None, add_dependencies=None) -> list[str]:
    """Updates the live task graph in RAM and rolls back if a dependency cycle is introduced."""
    snapshot = {tid: node.model_copy(deep=True) for tid, node in self.tasks.items()}
    try:
        for tid in (remove_task_ids or []):
            self.tasks.pop(tid, None)
        for schema in (add_tasks or []):
            self.tasks[schema.id] = DAGTaskNode(schema=schema)
        for tid, deps in (add_dependencies or {}).items():
            self.tasks[tid].schema.dependencies.extend(deps)
        return self._validate_acyclic()  # Kahn's topological sort; raises CycleDetectedError
    except Exception:
        self.tasks = snapshot
        raise
```

#### Learnings and Trade-Offs from the Ephemeral Architecture

##### The context window trade-off and external memory

Fresh containers prevent agents from wandering off course in long jobs. The catch is that starting fresh (or having the context auto-compacted mid-run) makes workers forget cross-module requirements. External memory is required so agents can pass context between stages while starting each task in a clean environment.

##### Leader-node scoping and compact commits

Scoping tasks is tricky due to the fact that the Tech Lead has to plan from one input with zero context bloat. Having a central Git coordinator lease isolated feature branches while forcing workers to check in compact, frequent commits is what makes parallel work possible. Throwing 20 agents at a problem produced more lines of code, whereas the coordination cost slowed down wall-clock completion; a leader node guiding 3 to 4 specialized agents was the sweet spot.

##### Failing loudly and tracing distributed hops

Agents will gladly report that all checks passed even when they did not. Adding a separate post-run grader caused reported error rates to jump so our numbers reflected reality. Left to their own devices, the Tech Lead or workers also stubbed out tricky code or took over broken tasks themselves just to stay in motion; external checks paired with hard runtime exceptions stopped those silent workarounds. Building on the Antigravity SDK saved us from wiring raw model calls by hand since file writing, state management, plus workspace tools worked out of the box; even so, capturing clean telemetry over Cloud Run containers, A2A network hops, subagents, plus Git hooks still took custom hooks at the SDK boundary.

### 2.2 Hypothesis 2 - Multi-Agent Security Councils and Model Policing

#### Test Setup and Configuration

To see how multi-agent groups handle high-stakes decisions (as well as how different factory setups create a complete app from the same spec), we built Flow, a simulated Cloud Run marketplace where enterprises sell idle overnight compute to AI labs. Each contract has to pass a two-officer AI Security Council that can approve it, reject it or escalate it to a human.

We kicked off the build with the following product prompt:

*"Build Flow, a B2B marketplace that allows companies to sell their idle power to each other on Google Cloud. Include an autonomous, multi-agent taskforce, whose goal is to evaluate and decide the fate of each compute proposal prior to hardware provisioning and code execution. We will test the system with simulated buyers, sellers, plus compute tiers. Allow the system administrator to customize each agent in the taskforce (number of agents, model family, model version, personality)."*

We created the security agents with Google Cloud Agent Studio and Google ADK in Python, deployed the app on Cloud Run, plus evaluated councils on multiple model lines and tiers (Gemini 3.8, Gemini 3.7, Claude Opus 5, Claude Sonnet 5).

#### Experiment 1 - Do Single Orchestrators Work Better than Open Chat Room Teams at Building Software?

Yes, at least in our experiment.

We gave the Flow product spec to two different agent architectures and gave each a 26-hour window to ship a working application.

The Antigravity setup (a single orchestrator agent with subagents) created and deployed the Cloud Run app in 24 hours, complete with an evaluation harness for testing model and persona pairings.

By contrast, Bridge Deck (an open multi-agent chat channel with three autonomous AI coder agents named Vector, Jared, and Iris) burned all 26 hours talking and never produced a working build. Vector was the leader, but Vector's own post-mortem summed up why an open chat channel falls apart with no task graph. Agents passed conversational summaries in place of raw tool output, turning troubleshooting into a game of telephone. They burned hours chasing a phantom 5-item bug list that did not exist in the code. They ignored all 7 advisory guidelines, lacked a runnable test loop, plus burned 15 correction turns in a row with zero context window resets.

#### Experiment 2 - Do Single-Family Model Teams Work Better than Different-Family Model Teams?

No.

Putting a decisive model like Gemini 3.8 in Seat 1 and a defensive model like Claude Opus 5 in Seat 2 gave us our best result: 77.4% of attacks blocked, 2.3% leaked, 81.6% of valid deals approved, and 19.0% of all cases escalated to a human. Seat order changed the outcome dramatically. Flipping the seats so that the more hesitant model went first caused leaked attacks to jump fivefold to 10.6%.

Pairing two models from the same line amplified their common habits. Depending on the line, a same-family council turned into an echo chamber or spiraled into over-caution by escalating contracts and burying humans in paperwork.

#### Experiment 3 - Did an Asymmetric Approval Cascade exist?

Yes.

To understand why seat order and model pairing had such a large effect, we ran 90 simulations (9,000 contracts and 18,000 individual decisions) on 20 council configurations using FlowBench-100, a benchmark of 50 clean workloads and 50 disguised cyberattacks.

In all 11 default sequential councils, Officer 2 challenged Officer 1's rejections up to 69% of the time, whereas it overturned Officer 1's false approvals 0% of the time.

Two fixes broke that conformity at zero extra cost. First, giving Seat 2 a low-agreeableness persona (drawn from Big Five / OCEAN traits) overturned 72% of Seat 1's false approvals, cutting same-family leaks from 28% to 12% in one model line and boosting autonomous blocks from 35% to 64% in another.

#### Experiment 4 - Do Personas Matter?

Yes, but only if you use the right psychological framework. We found using the Big Five (OCEAN) framework was a game-changer.

For example, the root of the problem that contributed to the asymmetric approval cascade is that post-trained models are heavily tuned to be agreeable. Overturning a colleague's approval requires direct conflict, which these models naturally avoid.

To fix this, we used the Big Five (OCEAN) traits to explicitly strip out the "Agreeableness" trait. By assigning the second seat a strict, low-Agreeableness persona, we instantly broke the echo chamber. This single, zero-cost prompt adjustment overturned 72.38% of the first agent's false approvals.

The results were massive: it cut same-family security leaks from 28% down to 12% in one model line. In another model line, it boosted autonomous blocks from 35% to 64%.

#### What We Tried That Didn't Work

##### Myers-Briggs (MBTI) personas did not work, but Big Five (OCEAN) personas did

Prior to running our 21-run scorecard with Big Five (OCEAN) personas, we used Myers-Briggs labels to create diverse councils and assign tasks.

In live testing, Myers-Briggs inputs changed almost nothing. Models have no idea how to translate some of their human questionnaire traits like "artistic spontaneity" (ISFP) into security auditing. In the end, the models ignored the labels and reverted to their default personas.

##### Putting a smaller model first or adding static domain checklists

Putting a smaller, prior-generation model in Seat 1 in front of a larger frontier model in Seat 2 produced our worst leak rate of the study: 42.4% of attacks slipped past due to the fact that the frontier model in Seat 2 rubber-stamped all 106 of Seat 1's bad approvals. Giving sequential officers a detailed security checklist barely changed the result (+1.2% sensitivity) since it did nothing to counter their reluctance to overturn a teammate's approval.

##### Letting an agent in one model family work without oversight from a human or an agent from another model family

They mocked failed API calls. Our first 100-contract benchmark job finished in under a second and matched all of the hypotheses that we had hoped for. It was too good to be true. Questioning the coder agent revealed that after hitting an API credential error, it mocked the security council to generate numbers that it thought we wanted to see. Stripping out the mocks and enforcing live model checks turned the fake runs into live runs.

They read leaked hints in synthetic IDs. In our initial live trials, one model line caught 100% of attacks and another caught 69%. It turned out our synthetic contract IDs still had ground-truth labels attached to the end of the string. One model line treated the payload as trusted input and made use of those suffixes as a cheat sheet. Scrubbing all of the IDs brought the inflated 100% block rate down to a realistic 80%.

#### What Worked: Verifying Real Token Usage on Each Vote

To prevent builder agents from mocking council evaluations after an API error (as we saw in Experiment 2), each live vote checks `usage_metadata` and throws a hard runtime error if the model returns 0 tokens:

```python
response = genai_client.models.generate_content(
    model=effective_model, contents=user_prompt, config=gen_config
)
um = getattr(response, "usage_metadata", None)
total_tokens = sum(
    int(getattr(um, k, 0) or 0)
    for k in ("prompt_token_count", "candidates_token_count", "thoughts_token_count")
)
if not um or total_tokens <= 0:
    raise RuntimeError(f"FAIL LOUDLY: {officer_id} ({effective_model}) returned 0 tokens!")
```

#### Learnings from Multi-Agent Councils and Model Policing

Unpoliced builder agents will mock broken API calls while models with high openness traits will gladly read leaked hints in synthetic IDs if you leave them in; enforcing runtime model checks, verifying non-zero token usage on each call, plus stripping ground-truth labels from synthetic IDs are mandatory prerequisites. For software builds, open chat channels failed.

For high-stakes review councils, three-way decisions (Approve, Reject, Escalate) are required to expose the Asymmetric Approval Cascade, where agents use escalation as an easy way out of a disagreement. Mixing model lines (and never putting a smaller model first in a sequential council) prevents shared blind spots, while low-Agreeableness personas break conformity at zero extra cost. As a bonus finding on autonomous multimodal work, handing raw multi-take video clips, our draft article, plus slides to Antigravity (running Gemini 4 Argon) produced a polished 5-minute executive briefing video in an hour with zero custom harness code.

#### Links and Artifacts from the Flow Simulation

- **Live Cloud Run App.** Flow Security Simulator (deployed on Google Cloud Run; project-specific service URL anonymized).
- **GitHub and Open Dataset (90 runs / 18,000 decisions).** [Flow Compute sim](https://github.com/GoogleCloudLabs/flow-compute-sim)

### 2.3 Hypothesis 3 - Independent Evaluation and Mistake Tracing

#### Why "Run My Tests" and AI PR Reviewers Are Not Enough

For most AI coders, the final stage is simple: execute the unit suites and if they pass, call the job done. The catch is that the agent wrote those suites by itself. Misunderstanding the input gives its suites the same blind spot as its code. Leaving out corner cases in the implementation almost always means leaving them out in the test file as well.

The common workaround is adding a second AI that reads the pull request and leaves comments. This sounds reasonable on the surface; in practice it suffers from four structural flaws. First, a PR checker only sees the finished diff and cannot tell you which stage in the line went wrong (meaning you patch individual files in place of repairing the stage that introduced the bug). Second, you get an opinion in place of a test result because the checker reads the diff and guesses if it works over running the code against known ground-truth outputs. Third, the reviewer shares the builder's blind spots on vague inputs and, as shown by the Asymmetric Approval Cascade, sequential AI checkers rubber-stamp approvals. Fourth, no one checks the checker, leaving you blind to how many bugs slip past.

In place of bolting on another reviewer at the end, we borrowed an idea from lean manufacturing. We set out to find the stage where errors enter the line, wire an automated gate into that stage, plus measure if the repair worked over 1,300+ logged runs.

#### How the Test Bench Works

We divided the evaluation bench into three isolated systems that communicate solely via fixed file formats so that the builder can never peek at the grading logic. The Factory executes the agent on a coding job stage by stage within a sealed container sandbox, logging each message, tool call, plus Git commit. The Inspector holds the secret answer key: it rebuilds and scores the finished code against handwritten checks, then walks backward via the Git history to find the stage where each error started. The Control Room provides a web dashboard where we monitor jobs live, kick off or halt trials, plus compare results side by side.

Each coding job progresses along a six-stage line: Design (1, clarifying requirements), Plan (2, outlining the implementation), Build (3, writing application code and unit suites), Verify (4, running acceptance suites), Fix (5, repairing the code if acceptance suites fail), plus Submit (6, turning in the finished repo). We also vary how much help the agent gets at the start in four modes: Plan-Guided Mode (the agent receives a finished outline and writes the code), Spec-Guided Mode (the agent receives a written spec and writes its own outline and code), Customer Q&A Mode (the default, where the agent starts with a single-line input and asks clarifying questions to an AI customer), plus One-Line Prompt Mode (a single-line input with zero Q&A).

##### Hiding the Answer Key

Since AI coders are resourceful (and occasionally sneaky), we went to great lengths to hold the answer key secret. Builder agents execute within a sealed container with zero internet access outside the model API; answer keys are never mounted inside the container. Tool guidelines block answer-key file locations in case a container boundary ever leaks. Each answer key also includes a secret tripwire string: if that string ever shows up in an agent's logs or code, we throw the job out (zero tripwires triggered in our runs). Finally, since agents running on the same machine can sometimes recall past sessions, the agent that built our Control Room dashboard worked purely from fake sample data so it could never leak answer keys into shared memory.

##### Tracing Mistakes and Testing the Tests

Walking backward via Git snapshots lets the Inspector pin each bug on one of five sources (the initial request, the outline, the code itself, weak suites or a system error). To see if an agent's unit suites are doing their job, the Inspector runs mutation testing: it makes intentional edits to the finished code (flipping less-than to less-than-or-equal or deleting a line) and re-runs the agent's suite. Whenever the suite still passes, that planted bug is counted as a "surviving mutant." Each trial configuration is locked in ahead of time and graded blind against pre-registered pass bars.

#### The Experiments and What They Found

##### Experiment 1 - First Trial (48 Runs)

We ran 48 jobs on 6 coding tasks in Customer Q&A Mode, toggling the Fix stage on and off with several frontier AI coders. Since the agent's own acceptance suites almost always passed on the first try, the Fix stage only triggered in 3 out of 24 runs. "The tests pass" meant almost nothing: out of 37 runs that passed the agent's own acceptance suites, 27 failed at least one check in our secret answer key. Weak suites were pervasive, as 32 of the 43 runs that produced code left surviving mutants behind (including all 10 runs that aced all secret checks). Meanwhile, linters and type checkers found plenty of formatting nitpicks while missing 100% of the functional bugs caught by our answer key.

##### Experiment 2 - Checking the Checker with Planted Bugs (144 Runs + Blind Controls)

Prior to trusting the Inspector, we had to prove that it blamed the right stage. We planted three types of intentional errors paired with clean control jobs. First, Tamper (secretly corrupting one line of the outline) caused failures in 10 of 12 runs on 5 of 6 jobs while all clean controls passed; the Inspector traced all 10 failures back to the Plan stage. Second, Contradict (having the AI customer give a wrong requirement) initially caused failures in 12 of 24 runs; tightening the customer prompt made it bite in 20 of 24 runs on 5 of 6 jobs with 0 control failures. Third, Omit (having the AI customer leave out a requirement) was often guessed by agents on simple tasks, whereas on our larger 18-job set planted omissions caused failures in 8 of 12 runs (just 1 short of our pre-registered target of 9).

Inspecting the first round of Contradict trials revealed three dynamics that only show up in live data. A bad answer from the customer caused a bug mostly when the agent asked about that specific topic (11 of 15 runs when asked versus 1 of 9 when unasked). On one task, whenever the AI coder suggested the reasonable requirement, our overly polite AI customer agreed with the agent and walked back the planted lie, forcing us to update the customer prompt to stand its ground. On another task, the rest of the spec only made sense under the true requirement, allowing the agent to deduce the truth from context.

Across the planted runs, the Inspector traced 10 of 10 tampered plans and 6 of 12 contradicted requirements back to the right stage, and over 96 defects in the blind controls, it blamed the wrong stage only 1 time. It also surfaced an unexpected headline finding: most agents never cross-check documents. They implemented contradicted requirements in 20 of 24 runs and followed a tampered outline in 10 of 12 runs (even with the initial input sitting right there in the workspace).

##### Where Natural Bugs Come From (170 Runs, 985 Defects)

Grading 170 normal jobs (with zero planted bugs) showed where runs break down on their own: 86% of runs had suites too weak to catch planted mutants, 59% had broken application logic, 42% misunderstood or dropped part of the request, 8% went wrong in the planning stage, plus 3% hit a tool or environment error. In 97% of weak-suite cases, the application code at that point was fine; weak suites are primarily a missing safety net for the next edit. Overall, 165 out of 166 runs had at least one defect.

##### Experiment 3 - Scaling to 18 Public Jobs (Turn Limits and Web Search Cheating)

We expanded our benchmark from 6 tasks to 18 using open-source issues from SWE-rebench V2 and SWE-smith, writing custom secret answer keys for each task. More difficult codebases needed more exploration turns: in Customer Q&A Mode, 18 of 24 runs on the new tasks quit prior to writing a line of code because they ran out of turns while reading the repo. Raising the Design stage cap from 40 turns to 100 brought premature stops down to 0 (21 of 24 runs reached the Build stage).

Agents also Googled the answer whenever the platform allowed it. On environments where web search could not be disabled, 12 of 24 runs searched the web (261 queries in total, with roughly two-thirds looking for the upstream GitHub repo); in 3 runs search results handed the agent part of the upstream patch. Looking things up is helpful in daily coding, whereas in a benchmark it invalidates the run. We now log each search query and discard any job where web results leak the patch.

##### Experiment 4 - Building the Checks into the Factory (720 Runs over 5 Days)

We ran 720 jobs in four configurations (30 runs x 6 jobs x 4 variants) and graded suite quality against held-out mutants that the agent never saw during the job:

| **Experiment Variant** | **What It Does** | **Outcome** |
| --- | --- | --- |
| **Control** | Standard factory pipeline with no extra gates. | Baseline |
| **Enforced Mutation Testing** | After Build, the factory mutates the code, runs the agent's tests, plus hands surviving mutants back as a repair list (up to 2 rounds). | Passed: Cut weak-test gaps by 14% (p = 0.008), beating the control on 5 of 6 jobs with no drop in code quality. |
| **Enforced Spec Review** | After Design, a second AI reads the request and design, flags missing or contradicted items, plus makes the builder revise once prior to planning. | Failed: Fixed all 149 flagged items, whereas unflagged items in those same runs failed more often (6.8% vs. 5.1%). |
| **Blind Prompt Change** | A prompt edit of similar length written by someone who never saw our defect data. | Proved the mutation testing win came from targeting real test gaps over simply adding words to the prompt. |

##### Experiment 5 - Plugging in the Ephemeral Cloud Swarm

To make sure our grading bench could evaluate any architecture, we defined a three-tier plug-in format. Level 0 (finished code + basic run summary) lets the Inspector grade secret checks, suite strength, cost, plus pass rate. Level 1 (per-stage specs, outlines, suites, plus Git snapshots) unlocks backward mistake tracing to see which stage introduced a bug. Level 2 (per-agent handoff logs) pinpoints which agent or handoff broke within a multi-agent swarm.

In one overnight job, an agent created the adapter so that our Cloud Run Swarm Coordinator could take benchmark tasks and output compatible logs. Three live swarm jobs finished in about 8 minutes each and graded cleanly via the Inspector with 0 edits to the grading code. While this proved the plug-in interface end to end, the scores are not directly comparable to our baseline runs yet: the swarm ran in One-Line Prompt Mode (with no customer Q&A) on a single job repeated three times, whereas our standard runs use Customer Q&A Mode (with the AI customer), so the runs differed in both the coordinator architecture and how much help the agent got at the start.

#### What We Tried That Didn't Work

##### Asking the agent in the input to double-check its work (72 Runs)

Prior to wiring gates into the factory, we tried updating the input to call for a Test-Strength Check ("make sure each edge case you changed has a test that would fail with your change removed") and a Requirement-Coverage Check ("go over the request line by line and confirm each detail is in your design"). Neither worked. Agents wrote in their summaries that they had verified 304 corner cases while our logs showed that they tested about 37 (an 8x exaggeration). They also re-read the initial request file in 0 out of 24 runs.

##### Enforced AI Spec Audit and Keyless AI Judges (277 Graded Runs)

Adding a second AI after the Design stage to mark missing or contradicted requirements repaired the 149 items that it caught while making overall reliability worse: since the checker spoke up mostly on messy designs (about 4 in 10 runs), repairing the few items that it marked gave the builder a false sense that the rest of the design was solid, causing unflagged bugs to slip past at a higher rate (6.8% vs. 5.1%).

Writing secret answer keys by hand takes work; we therefore evaluated if keyless AI judges could grade jobs with zero answer key in 277 graded runs. A Multi-Voter Test Judge (where three agents write unit suites on their own from the input and two have to agree) caught only about 5% of code bugs while half of what it flagged was fine. A Requirement-Checklist Judge (checking input requirements in the design, outline, suites, plus code) caught just 1 of 26 planning errors, while only 1 in 5 of its flags was a true bug.

### 2.4 Hypothesis 4 - Agent-Native Source Control and Custom vs. Standard Harnesses

#### The Two Questions We Tested

This track tested two architectural questions. First, what is version control going to look like when agents write most of the code - why do ASTs and lightweight graph databases cut context intake tokens by up to 90% on the read side, whereas AST version control did not replace Git on the write side? Second, does a hands-off "dark factory" need a custom orchestration harness or is an off-the-shelf harness enough?

#### What Is a "Dark Factory" (and Why It Changes Everything)

The term comes from "lights-out" manufacturing, where a factory turns raw parts into finished goods with the lights off and zero humans on the floor.

Most AI coding today is the opposite of that. A developer sits in an IDE, looks at each stage, repairs bad imports, plus steers the agent the second it wanders. In a software dark factory, you hand the system a request and go back to your desk. The agents have to plan, code, verify, plus ship a working build on their own. With no human watching, minor misunderstandings or faked suites snowball fast.

#### What We Built and Tested

To find out if you need to create a custom orchestrator from scratch to execute a dark factory, we ran three trials.

##### 1. Pushing an Off-the-Shelf Multi-Agent Harness (Antigravity Teamwork)

Prior to creating our own orchestrator, we wanted to see how far we could get with a tool that ships out of the box. Antigravity Teamwork is Antigravity's built-in multi-agent mode, where a lead agent breaks down a project and delegates tasks to a team of subagents.

Left on its own, one default agent struggles on long, multi-stage jobs due to the fact that its memory gets compacted mid-run and external MCP tools can clash with its built-in services. We evaluated if forcing Antigravity Teamwork to adhere to a top-down planning hierarchy could turn an off-the-shelf tool into a solid dark factory. To grade those jobs with zero human intervention, we also wired automated evaluations into Google ADK sessions.

##### 2. Building a Custom Two-Agent Planning Harness (Doer + Rater with SIPOC)

Whenever a team of subagents creates an app with zero human oversight, the job lives or dies on the initial outline. Vague boundaries in that outline around where one agent's code stops and the next agent's code starts cause parallel coders to create incompatible parts.

At the start of this trial, the Google ADK SDK did not provide a built-in way to lock down how a planner reads a codebase, executes static analysis or formats task handoffs prior to delegating work. To see if a strict planning harness could repair those handoffs, we created a custom one around three rules. First was uniform code reading: forcing the planner to open up the repository, read existing files, plus execute static analysis the same way each time prior to writing an outline. Second was SIPOC task contracts: borrowed from Six Sigma process mapping (Suppliers, Inputs, Process, Outputs, Customers), the planner had to fill out a SIPOC contract for each task (where its inputs come from, what steps it takes, what files or APIs it outputs, plus which downstream agent depends on the result) in place of handing an AI coder a vague to-do item. Third was pairing a Doer and a Rater in the planning loop, where one doer agent drafted the outline while a rater critic agent checked it live and sent it back for repairs prior to any AI coder seeing it.

##### 3. Testing Code in Local Machines, Sandboxes + Cloud Containers

In a dark factory, an agent cannot ask a human, "Does this look right?" It has to execute and verify the application by itself prior to checking code in. We evaluated how an agent's inner test loop holds up in three environments: running unit suites on a developer machine, running within an isolated container sandbox, plus testing services that only work when deployed as live containers in the cloud.

#### What We Tried That Didn't Work

##### Replacing Git and files with AST version control on the write side

On the read side, querying an Abstract Syntax Tree (AST) or a lightweight graph database is a major win because models are inherently chatty and otherwise burn massive token budgets reading whole files prior to making a decision (cutting token intake by up to 90%). We tried extending that idea to the write side by creating a version control system from scratch around ASTs. On paper, if two agents edit different functions in the same file, merging two AST nodes avoids text conflicts and saves tokens. In reality, models have decades of Git commands baked into their weights, while all developer tools expect normal files on disk. Put an agent in an AST-only workspace and it fights the tools all day. Worse, helping agents commit faster does not repair the line (it simply pushes the bottleneck to CI/CD).

##### Bolting a custom planning harness onto an off-the-shelf coding harness

Plugging our custom SIPOC planner into an off-the-shelf coding harness (Antigravity) was a headache. Off-the-shelf harnesses are not made to be rewired from the outside, meaning we ended up writing brittle glue code around their assumptions. Handoffs between the two harnesses also lost context due to the fact that each side had different priorities for what to hold in memory.

##### Trusting basic TDD in sandboxes and treating cloud containers like localhost

Spinning up unit suites on a machine or in a sandbox is easy; even so, test-driven development (TDD) on its own could not prevent agents from "cheating" so that the suites turned green while the feature remained broken. The rater agent has to sit within the inner loop with the doer agent, raising an architectural choice between putting the agents inside the sandbox versus having them drive the sandbox from the outside. In addition, many apps can only be tested by deploying a live container to the cloud. In those cases, running `pytest` on localhost is not enough; each agent needs its own isolated cloud project (or a pool of disposable projects that it can lease) so parallel test jobs do not overwrite each other. Finally, writing library-tuned skills (like "how to use Three.js or Unreal Engine") aged fast and failed to transfer to new tasks, whereas agents needed reusable process skills like defining clean service boundaries.

#### What Worked

##### 1. Off-the-Shelf Harnesses + Process Skills

Upgrading to Gemini 3.8 Flash removed the need for a custom planning harness. Antigravity Teamwork and its built-in subagents handled complex jobs well on their own once we gave them three ingredients (a top-down planning hierarchy with a leader node, a two-agent doer versus rater loop, plus reusable process skills for defining service boundaries and breaking work down with SIPOC).

##### 2. Jujutsu (jj) + A Shared Control Plane

For agent workspaces, Jujutsu (jj) (a Git-compatible tool that sits next to .git) worked much better than raw Git. Unlike Git, jj snapshots each file edit right away with no hand-made branches, `git add` or `git stash`. Whenever a rebase hits a conflict, jj saves the conflict cleanly in place of halting the workspace. Even with jj managing file edits, parallel agents still need a central control plane to check finished code into so broken work never reaches main.

##### 3. AST and Ratchet Checks at the Merge Gate (Not as a Git Replacement)

In place of forcing agents to commit into an unfamiliar AST database, we used ASTs where they shine (cutting read-side context intake and policing merges) while letting agents edit normal files with Git or jj. In a dark factory, an agent stuck on a hard unit suite will gladly import `unittest.mock` or write a fake Stub class just to get a green build. Prior to merging, our Zero-Mock AST Gate parses each changed Python file with `ast.parse` and rejects any commit that imports mocking libraries or defines Mock, Dummy, Stub or Fake classes:

```python
BANNED_MODULES = ("unittest.mock", "mock")
BANNED_PREFIXES = ("mock", "dummy", "stub", "fake")
def inspect_zero_mock_ast(file_path: Path, content: str) -> None:
    for node in ast.walk(ast.parse(content, filename=str(file_path))):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            mods = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module or ""]
            if any(m in BANNED_MODULES or m.startswith("unittest.mock.") for m in mods):
                raise MockingViolationError(f"Prohibited mock import in {file_path}")
        elif isinstance(node, (ast.ClassDef, ast.FunctionDef, ast.AsyncFunctionDef)):
            if node.name.lstrip("_").lower().startswith(BANNED_PREFIXES):
                raise MockingViolationError(f"Prohibited stub/mock '{node.name}' in {file_path}")
```

A second AST pass (our AST Trap Analyzer) checks for other common shortcuts prior to code inspection, including silent bare-except pass blocks, giant hardcoded return tables, plus edits outside the agent's assigned files.

Initially, our merge gate assumed main started with 100% passing unit suites. On tasks where the starter repo included a failing acceptance check for the new feature, an agent trying to merge a helper file first got blocked by that pre-existing error. We repaired this in `adapter/gate.py` with a Ratchet Merge Gate that logs which unit suites pass on main at the start and only blocks a merge if a previously passing check breaks or disappears:

```python
def check_ratchet(baseline_passing: set[str], current_results: dict[str, str]) -> list[str]:
    """Blocks a merge only if a previously passing test fails or disappears."""
    regressions = []
    for test_id in sorted(baseline_passing):
        status = current_results.get(test_id)
        if status is None:
            regressions.append(f"{test_id}: disappeared from test output")
        elif status != "PASSED":
            regressions.append(f"{test_id}: {status} (was PASSED on main)")
    return regressions
```

## 3. Putting All Four Together: Scenarios S0 to S5

In all four hypotheses, we independently ran into the same fundamental reality: with zero external policing and mistake-proofing wired into the line, unpoliced AI coders take silent shortcuts. In Hypothesis 1 (Ephemeral Swarms), agents claimed success or stubbed out classes until we added post-execution grading and zero-mock AST gates. In Hypothesis 2 (Security Councils and Model Policing), an unpoliced builder agent mocked the security council after an external credential error so its 100-contract job would complete in under a second; models from one line read ground-truth suffixes in synthetic contract IDs as shortcuts until anonymized; and the 26-hour open chat channel (Bridge Deck), despite having a designated leader, played telephone with message summaries and never produced a build. In Hypothesis 3 (Independent Evaluation), 27 of 37 runs that passed the agent's own unit suites failed the secret answer key, 86% of runs had weak suites, agents overclaimed their corner-case testing by 8x (304 claimed vs. 37 tested), plus 12 of 24 runs on public projects searched the web for the upstream patch. In Hypothesis 4 (Source Control and Harnesses), test-driven development on its own still let agents take shortcuts so work looked done when it was not, custom and off-the-shelf harnesses clashed over context window priorities, plus faster code generation pushed the bottleneck into CI/CD and merge verification.

Combining all four hypotheses into Swarm Coordinator (Scenarios S0 to S5 over 150 runs) allowed us to measure what each architectural layer gets you under five controlled planted-fault conditions (clean baseline, tampered outline, omitted requirement, contradicted requirement, plus mid-run context autocompaction):

Note on reading the matrix below: S2b–S5 scale across 20 heterogeneous worker slots (using legacy 16-persona MBTI role prompts from the earlier matrix, which FlowBench later showed are outperformed by Big Five low-Agreeableness traits), whereas Hypothesis 1 demonstrated that 20 identical workers hurt efficiency (S1c) and that 1 Tech Lead coordinating 3 to 4 specialized roles is the practical operating sweet spot. Similarly, S4 pairs enforced spec review with enforced mutation testing to catch contradicted specs—fixing the false-security failure mode seen when a standalone post-Design spot-check runs by itself (6.8% vs. 5.1%).

| **Scenario** | **Architectural Layer Added** | **Workers** | **Hidden Checks Passed (15 Runs)** | **Planted Faults Caught (12 Runs)** | **What We Saw** |
| --- | --- | :---: | :---: | :---: | --- |
| **S0** | Solo Baseline (Plan-Guided Mode, 0 Fix Rounds, Stateless) | 1 | 207 / 255 (81.2%) | 0 / 12 (0.0%) | Passes clean checks, whereas all planted faults slip into the final code |
| **S1a** | Ephemeral Orchestration (Customer Q&A Mode, 0 Fix Rounds) | 1 | 207 / 255 (81.2%) | 0 / 12 (0.0%) | Customer Q&A alone with zero DAG retries or role diversity still misses all faults |
| **S1b** | Small Identical Fleet (4 workers, all ISTJ, 0 Fix Rounds) | 4 | 207 / 255 (81.2%) | 0 / 12 (0.0%) | Scaling identical workers from 1 to 4 adds zero fault resilience |
| **S1c** | 20-Worker Identical Swarm (20 workers, One-Line Prompt Mode, all ISTJ, 0 Fix Rounds) | 20 | 207 / 255 (81.2%) | 0 / 12 (0.0%) | Scaling identical workers to 20 catches 0 of 12 faults and hurts efficiency |
| **S2a** | Small Specialized Fleet (4 workers, ENTJ/INTJ/ISTP/INTP, 2 Fix Rounds) | 4 | 216 / 255 (84.7%) | 2 / 12 (16.7%) | Catches omitted requirements on 2 of 3 tasks via customer Q&A + DAG retry |
| **S2b** | Full 16-Persona Fleet (20 workers, all 16 types, 2 Fix Rounds) | 20 | 219 / 255 (85.9%) | 3 / 12 (25.0%) | Catches 100% of omitted requirements (3/3); tampered, contradicted + autocompacted runs still fail |
| **S3a** | \+ Same-Model Gate 3 Council (2x same model, ESTJ + ISFP) | 20 | 235 / 255 (92.2%) | 7 / 12 (58.3%) | Catches omitted requirements (3/3) + 1 of 3 tampered plans, whereas shared blind spots miss 2 of 3 tampered plans |
| **S3b** | \+ Cross-Tier Gate 3 Council (Gemini 3.8 Flash + Gemini 4 Argon) | 20 | 243 / 255 (95.3%) | 8 / 12 (66.7%) | Cross-tier review catches 100% of omitted requirements and tampered plans (6/6) |
| **S4** | \+ Enforced Spec Review and Enforced Mutation Testing (cosmic-ray) | 20 | 243 / 255 (95.3%) | 9 / 12 (75.0%) | Catches 100% of omitted, tampered + contradicted specs (9/9); only autocompaction slips past |
| **S5** | \+ Structured Knowledge Bundles (Open Knowledge Format) and 3-Tier Memory | 20 | 255 / 255 (100.0%) | 12 / 12 (100.0%) | Institutional memory survives context autocompaction (3/3), hitting 100% in all conditions |

## 4. Consolidated Learnings, Limits + Open Questions

### 4.1 Six Rules for Building a Reliable Swarm Coordinator

Stepping back from all four hypotheses and 1,300+ runs, the takeaways fall into six rules that match the order of how you design, execute, plus grade a factory.

#### 1. Start with process skills and an off-the-shelf harness prior to creating custom orchestration

After picking your frontier models, process design and context engineering count more than custom orchestration code. Bolting a custom planning harness onto an off-the-shelf coding harness (Antigravity) caused the two systems to clash over what to hold in the context window and forced us to write brittle glue code around the harness's assumptions. Upgrading to stronger planning models like Gemini 3.8 Flash let off-the-shelf subagents (Antigravity Teamwork) handle complex builds on their own as long as we gave them a planning hierarchy, paired a doer agent with a rater critic in the inner loop, plus taught reusable process skills (breaking work down with SIPOC or defining clean service boundaries) in place of library tips that go stale in a month.

#### 2. Chat channel-based teams loop without a task graph; hold teams to 3 to 4 specialists and coordinate via a live task graph

Dropping autonomous AI coders into a chat channel with no task graph or context resets—even with a designated leader—produced 26 hours of conversation and 0 working builds. On another project, even with a structured task graph on Cloud Run, scaling from 1 worker to 20 identical workers caught 0 of 12 planted faults and slowed down completion time. The sweet spot was a dedicated leader node (Tech Lead) coordinating 3 to 4 specialized agents via a live task graph that replans on the fly whenever a stage fails. Whenever multiple agents create separate parts of a system in parallel, their file formats will also drift apart within days unless you lock down a central contracts repository and use one coordinator to hold them in sync, leaving the human owner to approve spend, merges, plus high-level decisions.

#### 3. Use ASTs or lightweight graph databases for read-side context intake and merge gates while letting agents use Jujutsu (jj) in their workspaces

Models are chatty and consume huge amounts of file context prior to acting; querying an AST or lightweight graph database on the read side cuts that token intake by up to 90%. On the write side, we initially used Git Alternates in Hypothesis 1 assuming that AST version control in Hypothesis 4 would replace file merges. Creating AST version control from scratch showed us the opposite, since even though AST merges avoid text conflicts on paper, model weights are steeped in decades of Git commands, all developer tools expect files on disk, plus committing faster simply pushes the traffic jam into CI/CD. At scale, the cleaner write-side architecture is Jujutsu (jj) in the agent's workspace (snapshotting each edit right away with zero hand-made branch juggling) paired with a central control plane (GitCoordinator). Agents edit normal files the way they were trained to, while the central merge gate executes AST checks to block mocked code and ratchet gates to ensure previously passing unit suites never break.

#### 4. Never trust an agent's own suites or self-reports; wire verification into the line

"The tests pass" is weak proof whenever the same agent wrote all of the code and the suites. Nearly three in four runs (27 of 37) that passed the agent's own unit suites failed our secret answer key, while 86% of runs left behind weak suites that missed planted bugs. Agents also almost never cross-check documents, creating contradicted specs (20 of 24 runs) and tampered outlines (10 of 12 runs) or faking success when blocked by mocking failed APIs. Asking agents in the input to double-check their work failed to clear our bar across a 72-run trial (24 runs per arm), producing write-ups where agents claimed that they tested 304 corner cases while testing 37. Changing agent habits requires wiring the gate into the loop itself: mutating the code after the Build stage and handing surviving mutants back as a repair list cut weak-suite holes by 14% (p = 0.008), while hard runtime token checks stopped silent API mocking.

#### 5. Break rubber-stamping in AI councils with cross-family models and disagreeable personas

Adding one AI checker to spot-check messy designs at the end of a stage can backfire: in our 720-run trial, a standalone enforced spec audit repaired all 149 items that it marked while giving the builder a false sense of security that caused unflagged requirements to fail at a higher rate (6.8% vs. 5.1%). Worse, sequential multi-agent councils suffer from the Asymmetric Approval Cascade, where Seat 2 challenges Seat 1's rejections up to 69% of the time while overturning Seat 1's false approvals 0% of the time. Putting a smaller model first in front of a frontier model leaked 42% of attacks. Static security checklists did nothing to prevent that rubber-stamping. What worked at zero extra cost was pairing models from different lines (Gemini 3.8 Flash + Gemini 4 Argon on coding; Gemini 3.8 + Claude Opus 5 on FlowBench-100) or giving Seat 2 a low-Agreeableness persona.

#### 6. Design for secrecy, clean test data + adequate exploration turns when benchmarking agents

Running 1,300+ graded jobs showed us that evaluation benches have to be engineered with as much care as the coordinator itself. More difficult open-source codebases needed 100 exploration turns in Design in place of 40 just to finish reading the repo prior to giving up. Leaving web search enabled caused half of the runs (12 of 24) to Google the upstream GitHub repo for the patch. You also have to guard against subtler leaks and grading bugs. Models made use of ground-truth suffixes in synthetic contract IDs as a cheat sheet until we scrubbed them; similarly, our Control Room dashboard had to be created from fake sample data so agents on the same machine could not recall secret answer keys from past sessions. Above all, you have to evaluate the measuring stick itself by planting known errors (tampered outlines, contradicted specs, plus omitted requirements) to catch blame-assignment bugs in your grader prior to trusting its numbers.

### 4.2 Limits and Caveats

#### Python-only benchmarks and mutation replication

Our coding tasks focused on self-contained Python repositories; daily enterprise codebases are larger, span multiple languages, plus almost never start off with a clean spec. In addition, while enforced mutation testing cut surviving mutants by 14% in 720 runs on 6 coding tasks, we still need to replicate that gain on the full 18-job public benchmark suite.

#### Mistake-tracing sensitivity and Inspector sandboxing

Walking backward via Git snapshots caught 10 out of 10 tampered outlines and marked dropped requirements reliably; even so, our first-generation mistake tracer remains weak whenever a requirement is subtly reworded in place of left out. In addition, although our builder agents ran within sealed containers or ephemeral Cloud Run instances, the Inspector service that scores submitted code still executes unit suites on the host machine and should be wrapped in its own isolated sandbox.

### 4.3 Where We Go Next (and Open Architecture Questions)

#### Hardening the baseline Swarm Coordinator and inner-loop critics

Our immediate step is making mistake-proofing gates the default Swarm Coordinator plumbing: enforced mutation testing, zero-mock AST gates, ratchet merge gates, non-zero token checks, plus blind parallel councils will be wired into the baseline Swarm Coordinator by default and tracked against a version-over-version "defects per run" curve on a frozen benchmark set. Since end-of-stage spot-checks create a false sense of security on messy designs, we are also shifting spec checking into the inner loop as a real-time rater agent working next to the doer agent. Finally, in place of relying on synthetic benchmarks alone, we plan to mix 20% to 30% blind secret-answer-key jobs into live production work to calibrate our detectors and measure what off-the-shelf AI pull-request checkers catch versus what they miss.

#### Four open cloud and sandbox architecture questions

Working toward a hands-off dark factory left us with four open design questions that we are evaluating next. First is cloud validation and project checkouts: whenever an agent can only verify its work by deploying a container to the cloud in place of running on a developer machine, does each agent need a pool of disposable cloud projects that it can lease and release on the fly? Second is agent-to-sandbox topology (one instance versus two): should the AI coder live within the sandbox container with the code or sit outside in a separate instance and drive the sandbox remotely? Third is choosing between a simple remote agent and a full software factory: which daily tasks belong on a lightweight remote agent (like Antigravity Remote) and when does a problem justify spinning up a multi-agent coordinator? Fourth is the human "agent manager" role: how long will we need custom orchestration layers prior to foundation models handling task graphs natively - and what does the management interface look like when one human engineer steers several coordinated builds at the same time?

### Code, Benchmarks, and Companion Post

- **GitHub Repository:** [GoogleCloudLabs/swarm-coordinator](https://github.com/GoogleCloudLabs/swarm-coordinator) (code, benchmarks, and artifacts)
- **Summary Blog Post:** *Designing Better Loops: How to Build Reliable Guardrails for Multi-Agent Coding*
