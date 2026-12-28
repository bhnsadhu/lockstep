# Lockstep

**Keeps the skills you installed from GitHub in step with their authors, while you work in Claude Code or Codex.**

**[Try it → lockstep.bhanusadhu.com](https://lockstep.bhanusadhu.com)** · free and open source, no account

See how far behind your skills are. This touches none of them:

```bash
npx github:bhnsadhu/lockstep
```

Keep them updated from now on:

```bash
npx github:bhnsadhu/lockstep on
```

![A dark terminal. The first command shows that 8 of 9 skills are behind. Turning Lockstep on updates six of them and keeps two waiting. A line is added to one skill by hand. The next morning Claude Code opens with a note that four skills were updated and the added line was kept.](docs/screenshots/demo.gif)

Real output with real skills, recorded in a clean test folder with the night cut out. Needs git and Node 20 or newer, on macOS, Linux or Windows.

## The problem

People who code with Claude Code or Codex collect skills: folders of instructions, copied from someone's repo into `~/.claude/skills`. Each copy is a snapshot. Its author keeps fixing the original, and nothing tells you.

Of 94 popular skills, **64 changed within 90 days**. On the laptop Lockstep was built on, **18 of 24** were behind, and one still told the agent to call a function its library does not have.

`npx skills update` and `gh skill update` help when you remember to run them. They only know the skills they installed, and they write over your edits. Running one from a startup hook solves the remembering and opens a new hole: a skill that was harmless on the day you installed it [can turn on its next update](https://orca.security/resources/blog/ai-agent-skill-supply-chain-security/), and its new script lands unread.

**The goal: install a skill once, always have its author's version with your edits still in it, and let nothing new run until you have seen it.**

## How it works

1. **Look.** One command finds every skill you have from git, works out which version it is, and counts the updates since. Your skills are only read.
2. **Turn it on.** This adds a small hook to Claude Code and Codex, whichever you have. It checks in the background when a session starts, and about once an hour while you work. Codex asks about new hooks the next time it starts, so trust the two from Lockstep there.
3. **Words go in.** An update that only changes text applies itself. If you edited the skill, the author's changes go in around your lines.
4. **New powers wait.** An update stops if it adds or changes code, asks for a new package or permission, contacts a new address or hides characters. `lockstep review` shows why, and every line.
5. **You hear once.** The next prompt or session opens with a short note about what changed. If the agent had already read that skill, it is told to read it again.
6. **Anything goes back.** The last 200 updates keep what they replaced, and `lockstep undo` restores it.

<p align="center"><img src="docs/screenshots/review.png" width="640" alt="lockstep review in a dark terminal. An update to the impeccable skill waits because it changes three code files. They are listed first and marked as code, above the text files, with the choices diff, apply, trust, skip and later."></p>

| Command | What it does |
| --- | --- |
| `lockstep` | Show how far behind each skill is |
| `lockstep update [skill]` | Update now instead of at the next session |
| `lockstep review` | Go through the updates that wait |
| `lockstep log` · `undo [skill]` | See what changed, put a skill back |
| `lockstep pin` · `unpin <skill>` | Leave a skill alone, follow it again |
| `lockstep trust` · `untrust <owner/repo>` | Let one repo's code through, or stop doing so |
| `lockstep follow <skill> <owner/repo>` | Say where a skill came from when it could not tell |
| `lockstep off` | Stop. Your skills stay exactly as they are |

Turning it on also installs the short `lockstep` command if `~/.local/bin` is on your PATH. If not, put `npx github:bhnsadhu/` in front.

## Product decisions

| Decision | Trade-off |
| --- | --- |
| **Words apply themselves, anything that can run waits** | It asks a lot when a skill ships code: 888 of 1,624 real updates would have waited. One very busy repo caused 452 of those, and one key press trusts a repo. Half of the skills that changed never had an update wait. |
| **The files decide where a skill came from, not a record** | The first look needs each repo's history, so it takes 5.9 s for 27 skills. In return it follows skills that were copied by hand, and a wrong record does not get to replace your skill with someone else's of the same name. |
| **Merge, and stop at a real clash** | If you and the author changed the same line, nothing is written until you pick a side. That is slower than guessing, but your edits never vanish quietly. |
| **Check behind the session, not before it** | A session that starts right after a push can begin with the old text and get the new one a prompt later. In return no session ever waits for the network. |
| **No server, no account, no tracking** | There is no way to know how many people use it or how often they undo. In return your setup stays on your machine. The only traffic is git, to the repos your skills came from and to this one. |
| **Its own updates wait too** | Lockstep is code, so by its own rule it only tells you about a new version. Fixes reach people more slowly. |

## Architecture

```mermaid
flowchart TD
  subgraph session["Your session"]
    direction LR
    a["Session starts or prompt sent"] --> b["Hook reads a few small files"] --> c["Tells the news, starts a check"]
  end
  subgraph check["Background check"]
    direction LR
    d["Ask each repo for its newest commit"] --> e["Fetch history, no file contents"] --> f["Match your files to a version"]
  end
  subgraph decide["Decide"]
    direction LR
    g["Compare original, yours, theirs"] --> h["Merge in your edits"] --> i(["Only words?"])
  end
  subgraph act["Act"]
    direction LR
    j["Yes: back up, write, leave news"] ~~~ k["No: wait for lockstep review"]
  end
  session --> check --> decide --> act
  classDef step fill:#57606a,stroke:#57606a,color:#ffffff
  classDef go fill:#0f7d45,stroke:#0f7d45,color:#ffffff
  classDef hold fill:#e6bd77,stroke:#e6bd77,color:#1f1b18
  class a,b,c,d,e,f,g,h,i step
  class j go
  class k hold
  style session fill:none,stroke:#8b949e
  style check fill:none,stroke:#8b949e
  style decide fill:none,stroke:#8b949e
  style act fill:none,stroke:#8b949e
```

Everything runs on your machine, as plain Node and the git you already have. Lockstep keeps its own files in `~/.lockstep`, about 20 MB for 8 repos: their histories, the versions it replaced and the news it has not told you yet.

Every repo it reads belongs to a stranger. Git runs with hooks off and over https or ssh only. Nothing is written through a link or outside the skill's own folder. Commit messages are shown to you, and never handed to your agent.

## Hard problems

**Which version is this folder?** Skills copied by hand carry no record, so the files have to say. Git names a file by a hash of its bytes, so hashing yours the same way turns "is this theirs?" into comparing two strings.

Asking git to search history by hash downloaded files one at a time, and was **still running after 40 s** on a repo with 2,223 commits. Reading the whole listing once and searching it here takes **0.31 s**. From there [src/trace.mjs](src/trace.mjs) steps back one commit at a time until the files fit. An edited copy fits nothing exactly, so the closest version wins, and a tie goes to the one that needs the fewest changed lines.

**New text in a conversation that already read the old one.** Every test passed, and the first live run still failed. The file on disk was new, the agent loaded the skill again, and it repeated the old answer, because Claude Code keeps skills in memory and only looks at the files every two seconds.

Waiting 1.5 s before telling the agent seemed to fix it, with 3 of 3 live runs right. A real model spends a few seconds thinking, though, and that hid the rest of the delay. A stand-in model that answers at once got the old text every time. Measured that way, a change takes **about 4 s** to show, so news now waits 5 ([src/background.mjs](src/background.mjs)), and [test/live.mjs](test/live.mjs) repeats that conversation whenever the code changes.

**What counts as a new power?** Too strict and people stop reading, too loose and it is decoration. Replaying real updates through [src/gate.mjs](src/gate.mjs) found the false alarms: a drawing that names `www.w3.org` looked like a new address, and swapping `npx` for `bunx` looked like a new package. Both are fixed. **864 of the 888** updates that would have waited really do add or change code.

**Files another installer rewrites.** `gh skill` adds its own record to the top of every skill, so a plain merge sees an edit in each one. [src/plan.mjs](src/plan.mjs) takes the author's new header, carries the record over and merges only the body. The new version is then written down where the other tools look. Run against the real thing, `gh skill` listed **one update before and none after**, and `npx skills` agreed.

## Results

- [**78 tests**](https://github.com/bhnsadhu/lockstep/actions/workflows/test.yml) take about 12 s, offline, and pass on macOS, Linux and Windows. They build real git repos that serve partial downloads the way GitHub does. They check that an update equals the author's folder byte for byte, that a failure halfway puts every file back, and that an approval covers only the version you were shown.
- [**6 of 6 live runs**](https://github.com/bhnsadhu/lockstep/actions/workflows/live.yml) pass: the real Claude Code and the real Codex, each on macOS, Linux and Windows, with a stand-in for the model. The author pushes a change in the middle of the conversation. It has to reach the disk, the model has to be told, and in Claude Code loading the skill again has to give the new text.
- **25 of 25** folders updated from GitHub matched a plain `git clone` exactly, and the other **29** were not touched. That was a copy of a real setup, with 54 skill folders from 8 repos.
- **5 of 24** skills in that setup had no install record. Lockstep found their repos through links in their own files and confirmed them by content.
- **0.7 s** for a look when nothing has moved. The hook takes **under 30 ms**, about 5 of them its own and the rest Node starting.
- The website scores **100** in every Lighthouse category, on mobile and desktop.

Replaying 90 days of history, with one skill from each of the 100 most installed repos, 94 of which could be read ([study/results.json](study/results.json)):

| | All 64 that changed | Without the busiest one |
| --- | --- | --- |
| Updates | 1,624 | 1,105 |
| Went straight in | 736 (45%) | 669 (61%) |
| Would have waited | 888 (55%) | 436 (39%) |

**Not measured yet:** how Codex behaves with a real model, since only the stand-in has answered it so far. Nobody else has used Lockstep yet either, so whether the waiting feels right is still an open question.

## How it was built

1. **Find the version.** Matching a folder to a point in its author's history came first, because everything else depends on it.
2. **Update without breaking anything.** Merge, gate, backup, undo and the two hooks, with the tests running on three systems from that version on.
3. **Try it for real.** The live session above failed where the tests had passed, which changed when and how news is told. Running both tools on all three systems then showed that the wait was still too short, and that the Windows hook did not work in PowerShell.
4. **Ask once.** The same skill in Claude Code and Codex asked the same question twice. One answer now covers every copy.
5. **Replay other people's updates.** Ninety days of real history showed what the gate would do before anyone had to live with it.
6. **Film it.** Recording the demo exposed what no test had: lines cut in the middle of a word, a start notice that read like a log, and a review that hid the code files under "20 more files". All three were fixed before the recording was kept.

## Tech stack

| Layer | Technology |
| --- | --- |
| Tool | Node 20 or newer, no dependencies, about 2,750 lines |
| Git | Your own `git`: partial clones, `log --raw`, `merge-file` |
| Integration | `SessionStart` and `UserPromptSubmit` hooks in Claude Code and Codex |
| Testing | `node:test` against real git repos, GitHub Actions on three systems |
| Website | Plain HTML, CSS and JavaScript with no build step |
| Hosting | Vercel Hobby, $0 |

## Run it locally

```bash
git clone https://github.com/bhnsadhu/lockstep.git
cd lockstep
npm test                          # 78 tests, offline
npm run live                      # needs claude and codex, uses no account
node src/cli.mjs                  # look at your own skills
node study/replay.mjs             # replay 90 days of updates
python3 -m http.server -d site    # the website
```

There is nothing to install and there are no keys to set. Every push to `main` runs the tests and deploys `site/`.

## Project structure

```
src/cli.mjs         the commands
src/hook.mjs        runs at session start and with each prompt
src/background.mjs  the check that runs behind the session
src/run.mjs         one pass over every skill
src/trace.mjs       which repo, folder and version it is
src/git.mjs         repo history without the file contents
src/plan.mjs        the three-way merge
src/gate.mjs        what counts as a new power
src/apply.mjs       backup, write, undo
test/               real git repos served like GitHub does, and the live run
study/              the 90-day replay and its results
site/               lockstep.bhanusadhu.com
```

## What's next

Known limits:

- **It does not judge words.** A bad instruction is only text, so it goes in. You are told, and one command takes it back.
- **It follows personal skills only.** Skills committed to a project should change by pull request, and Claude Code has its own updater for plugins.
- **Claude Code or Codex starts the checks.** Skills for Cursor, Gemini CLI, Copilot, OpenCode and Windsurf are updated along with them, or by `lockstep update`.
- **Some skills never mention their repo.** Those are left alone until `lockstep follow` says where they came from.

Next:

- A live run in Codex with a real model.
- An npm package, for a shorter command.
- A count of undos and skips in `lockstep log`, kept on your machine, to show whether the gate asks too much.

Related tools: [skills-check-updates](https://github.com/irekrog/skills-check-updates) reports updates and merges your edits when you run it, and [skill-quarantine](https://github.com/lujstn/skill-quarantine) holds every update back for a week.

[Website](https://lockstep.bhanusadhu.com) · [Replay results](study/results.json) · [Report a problem](https://github.com/bhnsadhu/lockstep/issues) · [MIT license](LICENSE)
